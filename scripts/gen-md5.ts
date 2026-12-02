#!/usr/bin/env bun
// scripts/gen-md5.ts
//
// ── ГЕНЕРАТОР ТЕСТОВЫХ MD5-ХЕШЕЙ ДЛЯ BATCH-ЗАГРУЗКИ ──
// Готовит текстовый файл со списком MD5-хешей ровно в том виде, который
// принимает `POST /api/v1/tasks/batch` (hashType=0): одна строка = 32 hex-символа
// нижнего регистра + LF. Никаких комментариев/BOM/CRLF — 33 байта на строку.
// Каждая строка проходит `validateHashValue(0, line)` (строгий hex-режим MD5).
//
// ── ПАМЯТЬ И ДЕТЕРМИНИЗМ ──
// По умолчанию хеши ДЕТЕРМИНИРОВАННЫЕ и ГАРАНТИРОВАННО УНИКАЛЬНЫЕ:
//   md5hex("i:<index>") для index = 0..N-1.
// Уникальность следует из однозначности строки-прообраза (разные index →
// разные "i:<index>"), поэтому Set/массив всех хешей НЕ нужен: в памяти живёт
// только текущая пачка строк (≈2 МБ). 30 млн строк не съедят RAM, а повторный
// запуск с тем же --count даёт байт-в-байт идентичный файл (детерминизм).
// `--random` заменяет прообраз на 16 случайных байт (`crypto.getRandomValues`):
// файл каждый раз новый; коллизия 128-битного MD5 практически исключена, но
// формально уникальность не гарантируется (в отличие от детерминированного
// режима) — для нагрузочных прогонов это не важно, а для воспроизводимых —
// используйте режим по умолчанию.
//
// ── ВЫВОД ──
// В конце печатается сводка: число строк, размер в байтах / МиБ (1024²) /
// МБ (10⁶), время и скорость (шт/с), RSS. Дополнительно — справка по лимитам
// batch-загрузки: `BATCH_MAX_BYTES` (default 1 ГиБ) и сколько строк в него
// влезает (floor(BATCH_MAX_BYTES / 33)). При `--out=-` (stdout) сводка и
// прогресс идут в stderr, чтобы не засорять поток хешей.
// Прогресс для больших N (`--count >= 100000`) — не чаще, чем каждые N/100
// строк или раз в 500 мс, всегда в stderr.
//
// ── ЗАПУСК ──
//   bun run scripts/gen-md5.ts --count 1000000 --out /tmp/g1m.txt
//   bun run scripts/gen-md5.ts --count 10
//   bun run scripts/gen-md5.ts --count 1000 --random --out -
//   bun run scripts/gen-md5.ts --help
//
// Файл, который уже существует, не перезаписывается без `--force`.

import { closeSync, openSync, unlinkSync, writeSync } from "node:fs"
import { dirname, resolve } from "node:path"
import {
    BATCH_MAX_BYTES_DEFAULT,
    resolveBatchMaxBytes,
    resolveBatchMaxHashes,
} from "../server/domain/batchConfig"

// ── Константы формата ────────────────────────────────────────────────────────

/** Минимальное/максимальное число строк (верхняя граница — из ТЗ). */
const MIN_COUNT = 1
const MAX_COUNT = 100_000_000

/** 32 hex + "\n" = 33 байта на строку. */
const HEX_CHARS = 32
const LINE_BYTES = HEX_CHARS + 1

/** Сколько строк накапливаем перед одним write (≈2.1 МБ текста). */
const FLUSH_LINES = 65_536

/** Web Crypto (`crypto.getRandomValues`) принимает максимум 65536 байт за вызов. */
const RANDOM_CALL_BYTES = 65_536

/** Прогресс показываем только для больших N (иначе он шумит на каждой строке). */
const PROGRESS_MIN_COUNT = 100_000
/** Период обновления прогресса (мс), даже если N/100 ещё не набралось. */
const PROGRESS_INTERVAL_MS = 500

// ── CLI ──────────────────────────────────────────────────────────────────────

interface Options {
    count: number | null
    out: string | null
    random: boolean
    force: boolean
    help: boolean
    /**
     * `--passwords "00,01,42"` — явный список паролей: на выходе md5-хеши
     * ровно этих паролей, поэтому тест ЗНАЕТ ожидаемые пары `hash:password`.
     */
    passwords: string[] | null
    /** `--from-mask "?d?d"` — все кандидаты маски как пароли. */
    fromMask: string | null
    /** Путь к sidecar `expected.txt` (`hash:password`); null — не писать. */
    expected: string | null
}

function usageError(message: string): never {
    console.error(`gen-md5: ${message}`)
    console.error("Подсказка: bun run scripts/gen-md5.ts --help")
    process.exit(1)
}

/**
 * Разобрать аргументы. Поддерживаются обе формы значения: `--count 10` и
 * `--count=10` (`--out=...` — чтобы путь мог содержать «=»).
 */
function parseArgs(argv: string[]): Options {
    const options: Options = {
        count: null,
        out: null,
        random: false,
        force: false,
        help: false,
        passwords: null,
        fromMask: null,
        expected: null,
    }

    const takeValue = (arg: string, index: number): { value: string; next: number } => {
        const equals = arg.indexOf("=")
        if (equals >= 0) return { value: arg.slice(equals + 1), next: index }
        const value = argv[index + 1]
        if (value === undefined || (value.startsWith("-") && value !== "-")) {
            usageError(`для ${arg} требуется значение`)
        }
        return { value, next: index + 1 }
    }

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === "-h" || arg === "--help") {
            options.help = true
            continue
        }
        if (arg === "--random") {
            options.random = true
            continue
        }
        if (arg === "--force") {
            options.force = true
            continue
        }
        if (arg === "--count" || arg.startsWith("--count=")) {
            const { value, next } = takeValue(arg, i)
            i = next
            if (!/^\d+$/.test(value.trim())) {
                usageError(`--count: ожидается целое число 1..${MAX_COUNT}, получено "${value}"`)
            }
            const count = Number(value.trim())
            if (count < MIN_COUNT || count > MAX_COUNT) {
                usageError(`--count: допустимый диапазон ${MIN_COUNT}..${MAX_COUNT}, получено ${count}`)
            }
            options.count = count
            continue
        }
        if (arg === "--out" || arg.startsWith("--out=")) {
            const { value, next } = takeValue(arg, i)
            i = next
            if (value === "") usageError("--out: путь не может быть пустым")
            options.out = value
            continue
        }
        if (arg === "--passwords" || arg.startsWith("--passwords=")) {
            const { value, next } = takeValue(arg, i)
            i = next
            const list = value.split(",")
            if (list.length === 0 || list.some((p) => p.length === 0)) {
                usageError(
                    "--passwords: ожидается список через запятую без пустых элементов (например \"00,01,42\")",
                )
            }
            for (const password of list) {
                if (/[\r\n]/.test(password)) {
                    usageError("--passwords: пароль не может содержать перевод строки")
                }
            }
            options.passwords = list
            continue
        }
        if (arg === "--from-mask" || arg.startsWith("--from-mask=")) {
            const { value, next } = takeValue(arg, i)
            i = next
            if (value.trim() === "") usageError("--from-mask: маска не может быть пустой")
            options.fromMask = value
            continue
        }
        if (arg === "--expected" || arg.startsWith("--expected=")) {
            const { value, next } = takeValue(arg, i)
            i = next
            if (value === "") usageError("--expected: путь не может быть пустым")
            options.expected = value
            continue
        }
        usageError(`неизвестный аргумент: ${arg}`)
    }

    return options
}

function printHelp(): void {
    console.log(`Генератор тестовых MD5-хешей для batch-загрузки (POST /api/v1/tasks/batch).

Использование:
  bun run scripts/gen-md5.ts --count <N> [опции]
  bun run scripts/gen-md5.ts --passwords "00,01,42" [опции]
  bun run scripts/gen-md5.ts --from-mask "?d?d" [опции]

Опции:
  --count <N>        число строк (режим по умолчанию), ${MIN_COUNT}..${MAX_COUNT.toLocaleString("ru-RU")}
  --passwords <list> md5 от ПЕРЕЧИСЛЕННЫХ паролей через запятую ("00,01,42")
  --from-mask <mask> md5 от ВСЕХ кандидатов маски (?d?d, ?l?l?d, литералы, ??)
  --expected <path>  sidecar expected.txt: строки hash:password для проверки пары
                     (по умолчанию для --passwords/--from-mask — expected.txt
                     рядом с файлом хешей; для --out=- sidecar только явно)
  --out <path>       файл результата (default ./hashes-<N>.txt); «-» — stdout
  --random           случайные хеши (crypto.getRandomValues) вместо детерминированных
  --force            перезаписать существующие файлы (по умолчанию — ошибка)
  -h, --help         эта справка

Режимы --passwords/--from-mask нужны для сквозных тестов найдённого пароля:
каждый хеш соответствует ИЗВЕСТНОМУ паролю, поэтому sidecar expected.txt
позволяет сверить ответ API посимвольно. С --passwords/--from-mask --count и
--random не используются.

Формат файла: ${HEX_CHARS} hex-символов нижнего регистра + «\\n» (${LINE_BYTES} байта
на строку, LF, без BOM, без комментариев). Каждая строка валидна для
validateHashValue(hashType=0).

По умолчанию хеши детерминированные и гарантированно уникальные:
md5hex("i:<index>"), index = 0..N-1 — повторный запуск даёт идентичный файл,
а все строки не держатся в памяти (потоковая запись пачками).

Примеры:
  bun run scripts/gen-md5.ts --count 10
  bun run scripts/gen-md5.ts --count 1000000 --out /tmp/g1m.txt
  bun run scripts/gen-md5.ts --count 1000 --random --out -

Размер: N строк = N × ${LINE_BYTES} байт (1 млн ≈ 33 000 000 байт ≈ 31.47 МиБ ≈ 33.0 МБ).
Лимит batch-загрузки BATCH_MAX_BYTES (default ${BATCH_MAX_BYTES_DEFAULT} = 1 ГиБ)
вмещает floor(BATCH_MAX_BYTES / ${LINE_BYTES}) строк.
`)
}

// ── Форматирование ───────────────────────────────────────────────────────────

const int = (value: number): string => Math.round(value).toLocaleString("ru-RU")
const mib = (bytes: number): string => (bytes / 1024 / 1024).toFixed(2)
const mb = (bytes: number): string => (bytes / 1_000_000).toFixed(1)

/** Человекочитаемый размер для справки по лимиту (КиБ/МиБ/ГиБ). */
function sizeHuman(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} ГиБ`
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} МиБ`
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} КиБ`
    return `${int(bytes)} байт`
}

// ── Генерация хешей ──────────────────────────────────────────────────────────

/** Детерминированный MD5 от строки-прообраза (встроенный crypto Bun). */
export function md5Hex(value: string): string {
    return new Bun.CryptoHasher("md5").update(value).digest("hex")
}

/** 16 случайных байт → 32 hex-символа нижнего регистра. */
function randomMd5Hex(bytes: Uint8Array, offset: number): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset + offset, 16).toString("hex")
}

// ── Раскрытие маски в пароли (--from-mask) ──────────────────────────────────

/** Печатные ASCII 0x20..0x7e (набор `?a`). */
const PRINTABLE_ASCII = Array.from({ length: 95 }, (_, i) =>
    String.fromCharCode(32 + i),
).join("")

/** Спецсимволы hashcat `?s`: печатные ASCII без букв и цифр (33 символа). */
const SPECIAL_CHARS = Array.from(PRINTABLE_ASCII)
    .filter((ch) => !/[A-Za-z0-9]/.test(ch))
    .join("")

/** Все 256 байт (набор `?b`). */
const BINARY_CHARS = Array.from({ length: 256 }, (_, i) =>
    String.fromCharCode(i),
).join("")

/** Встроенные чарсеты hashcat (порядок не влияет на множество кандидатов). */
const MASK_CHARSETS: Readonly<Record<string, string>> = Object.freeze({
    "?d": "0123456789",
    "?l": "abcdefghijklmnopqrstuvwxyz",
    "?u": "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "?s": SPECIAL_CHARS,
    "?a": PRINTABLE_ASCII,
    "?b": BINARY_CHARS,
    "?h": "0123456789abcdef",
    "?H": "0123456789ABCDEF",
})

interface ParsedMask {
    charsets: string[]
    count: number
}

/**
 * Разобрать маску hashcat в список чарсетов позиций и число кандидатов.
 * Поддержаны встроенные наборы, литералы и `??`; кастомные `?1..?4` и
 * незакрытый `?` → null (генератор не угадывает их определения).
 */
export function parseMaskCharsets(mask: string): ParsedMask | null {
    const charsets: string[] = []
    for (let i = 0; i < mask.length; ) {
        if (mask[i] !== "?") {
            charsets.push(mask[i])
            i += 1
            continue
        }
        if (i + 1 >= mask.length) return null // висячий '?'
        const token = mask.slice(i, i + 2)
        if (token === "??") {
            charsets.push("?")
            i += 2
            continue
        }
        const charset = MASK_CHARSETS[token]
        if (!charset) return null // ?1..?4 или неизвестный плейсхолдер
        charsets.push(charset)
        i += 2
    }
    if (charsets.length === 0) return null

    let count = 1
    for (const charset of charsets) {
        if (count > MAX_COUNT / charset.length) return null // переполнение/лимит
        count *= charset.length
    }
    return { charsets, count: Number.isSafeInteger(count) ? count : null }
}

/**
 * Потоково перебрать все кандидаты маски (лексикографически: последняя
 * позиция меняется быстрее всех). Память — O(длина маски), не O(кандидатов).
 */
export function* iterateMaskCandidates(charsets: readonly string[]): Generator<string> {
    const indices = new Array<number>(charsets.length).fill(0)
    for (;;) {
        let candidate = ""
        for (let position = 0; position < charsets.length; position++) {
            candidate += charsets[position][indices[position]]
        }
        yield candidate

        let position = charsets.length - 1
        while (position >= 0) {
            indices[position] += 1
            if (indices[position] < charsets[position].length) break
            indices[position] = 0
            position -= 1
        }
        if (position < 0) return
    }
}

// ── main ─────────────────────────────────────────────────────────────────────

function main(): void {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
        printHelp()
        return
    }
    const passwordMode = options.passwords !== null || options.fromMask !== null
    if (passwordMode) {
        if (options.random) usageError("--random нельзя сочетать с --passwords/--from-mask")
        if (options.count !== null) {
            usageError("--count нельзя сочетать с --passwords/--from-mask (число строк задаёт режим)")
        }
        if (options.passwords !== null && options.fromMask !== null) {
            usageError("--passwords и --from-mask взаимоисключающие")
        }
    } else {
        if (options.count === null) {
            usageError("обязательный аргумент --count не задан")
        }
        if (options.expected !== null) {
            usageError("--expected имеет смысл только с --passwords или --from-mask")
        }
    }

    let count: number
    let modeLabel: string
    let maskCharsets: string[] | null = null

    if (options.passwords !== null) {
        count = options.passwords.length
        modeLabel = `пароли из --passwords (${count})`
    } else if (options.fromMask !== null) {
        const parsed = parseMaskCharsets(options.fromMask)
        if (!parsed || parsed.count === null) {
            usageError(
                `--from-mask: маска "${options.fromMask}" не поддерживается или даёт больше ${MAX_COUNT} кандидатов`,
            )
        }
        maskCharsets = parsed.charsets
        count = parsed.count
        modeLabel = `все кандидаты маски "${options.fromMask}" (${int(count)})`
    } else {
        count = options.count!
        modeLabel = options.random
            ? "случайные (--random)"
            : "детерминированные md5(\"i:<index>\")"
    }

    const toStdout = options.out === "-"
    const label = toStdout ? "<stdout>" : resolve(options.out ?? `./hashes-${count}.txt`)

    // Sidecar expected.txt: явный путь или (для файлового вывода) expected.txt
    // рядом с файлом хешей. Для stdout без --expected sidecar не пишем.
    const expectedLabel =
        options.expected !== null
            ? resolve(options.expected)
            : passwordMode && !toStdout
              ? resolve(dirname(label), "expected.txt")
              : null
    if (expectedLabel !== null && !toStdout && expectedLabel === resolve(label)) {
        usageError("--expected: путь sidecar совпадает с файлом хешей")
    }
    // Sidecar line-based: переводы строк в паролях сделали бы expected.txt
    // неоднозначным. Для ?b (0..255) такие байты есть — заранее сообщаем.
    if (expectedLabel !== null && maskCharsets?.some((set) => /[\r\n]/.test(set))) {
        usageError(
            "--from-mask: маска содержит \\r/\\n; sidecar expected.txt не поддерживается (используйте --out=- без --expected)",
        )
    }

    // Открываем файлы без гонки: "wx" атомарно падает на существующем файле.
    let fd = 1
    let createdOutput = false
    if (!toStdout) {
        try {
            fd = openSync(label, options.force ? "w" : "wx")
            createdOutput = !options.force
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code === "EEXIST") {
                usageError(`файл уже существует: ${label} (перезаписать: --force)`)
            }
            usageError(`не удалось открыть "${label}": ${(error as Error).message}`)
        }
    }

    let expectedFd: number | null = null
    if (expectedLabel !== null) {
        try {
            expectedFd = openSync(expectedLabel, options.force ? "w" : "wx")
        } catch (error) {
            if (createdOutput) {
                try {
                    closeSync(fd)
                    unlinkSync(label)
                } catch {
                    /* очистка best-effort */
                }
            }
            const code = (error as NodeJS.ErrnoException).code
            if (code === "EEXIST") {
                usageError(
                    `sidecar уже существует: ${expectedLabel} (перезаписать: --force)`,
                )
            }
            usageError(
                `не удалось открыть sidecar "${expectedLabel}": ${(error as Error).message}`,
            )
        }
    }

    /** Отчёт идёт в stdout только когда stdout не занят хешами. */
    const report = (line: string): void => {
        if (toStdout) process.stderr.write(line + "\n")
        else process.stdout.write(line + "\n")
    }

    const progressEnabled = count >= PROGRESS_MIN_COUNT
    const progressStep = Math.max(1, Math.floor(count / 100))
    let nextProgressAt = progressStep
    const progressToTty = process.stderr.isTTY === true
    let progressShown = false
    let lastProgressLines = 0
    let lastProgressAt = 0

    const printProgress = (done: number, now: number, final = false): void => {
        if (!progressEnabled) return
        if (!final) {
            const byLines = done - lastProgressLines >= progressStep
            const byTime = now - lastProgressAt >= PROGRESS_INTERVAL_MS
            if (!byLines && !byTime) return
        }
        // Финал печатаем только если прогресс уже показывался (не дублируем сводку).
        if (final && !progressShown) return
        lastProgressLines = done
        lastProgressAt = now

        const total = count * LINE_BYTES
        const writtenBytes = done * LINE_BYTES
        const pct = ((done / count) * 100).toFixed(1)
        const elapsed = now - startedAt
        const rate = elapsed > 0 ? done / (elapsed / 1000) : 0
        const text =
            `[gen-md5] ${int(done)}/${int(count)} (${pct}%) ` +
            `${int(rate)} шт/с, ${mib(writtenBytes)}/${mib(total)} МиБ`
        if (progressToTty) {
            process.stderr.write(`\r${text}\x1b[K`)
            progressShown = true
            if (final) process.stderr.write("\n")
        } else {
            process.stderr.write(text + "\n")
            progressShown = true
        }
    }

    const startedAt = performance.now()
    let stopped = false

    /** Записать строку целиком; при закрытом пайпе (EPIPE) — остановиться. */
    const writeAll = (target: number, text: string): number => {
        const buffer = Buffer.from(text, "utf8")
        let offset = 0
        while (offset < buffer.length) {
            try {
                offset += writeSync(target, buffer, offset, buffer.length - offset)
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EPIPE") {
                    stopped = true
                    return offset
                }
                throw error
            }
        }
        return buffer.length
    }

    let writtenBytes = 0
    let lines = 0
    const pending: string[] = []
    const pendingExpected: string[] = []

    const flush = (): void => {
        if (pending.length > 0) {
            writtenBytes += writeAll(fd, pending.join(""))
            pending.length = 0
        }
        if (expectedFd !== null && pendingExpected.length > 0) {
            writeAll(expectedFd, pendingExpected.join(""))
            pendingExpected.length = 0
        }
    }

    /** Добавить пару hash:password (sidecar — только если он запрошен). */
    const emitPair = (hash: string, password: string): void => {
        pending.push(hash + "\n")
        if (expectedFd !== null) pendingExpected.push(`${hash}:${password}\n`)
        lines++
        if (lines >= nextProgressAt) {
            printProgress(lines, performance.now())
            nextProgressAt = lines + progressStep
        }
        if (
            pending.length >= FLUSH_LINES ||
            pendingExpected.length >= FLUSH_LINES
        ) {
            flush()
        }
    }

    if (options.passwords !== null) {
        // Явные пароли: тест знает ожидаемые пары hash:password.
        for (const password of options.passwords) {
            if (stopped) break
            emitPair(md5Hex(password), password)
        }
    } else if (maskCharsets !== null) {
        // Все кандидаты маски — пароли, которые заведомо попадают в маску.
        for (const password of iterateMaskCandidates(maskCharsets)) {
            if (stopped) break
            emitPair(md5Hex(password), password)
        }
    } else if (!options.random) {
        // Детерминированный режим: md5hex("i:<index>").
        for (let index = 0; index < count; index++) {
            if (stopped) break
            pending.push(md5Hex(`i:${index}`) + "\n")
            lines++
            if (lines >= nextProgressAt) {
                printProgress(lines, performance.now())
                nextProgressAt = lines + progressStep
            }
            if (pending.length >= FLUSH_LINES) flush()
        }
    } else {
        // Случайный режим: заполняем буфер байт пачками (getRandomValues ≤ 64 КиБ).
        const randomBytes = new Uint8Array(16 * FLUSH_LINES)
        let index = 0
        while (index < count && !stopped) {
            const inFlush = Math.min(FLUSH_LINES, count - index)
            let filled = 0
            while (filled < inFlush * 16) {
                const take = Math.min(RANDOM_CALL_BYTES, inFlush * 16 - filled)
                crypto.getRandomValues(randomBytes.subarray(filled, filled + take))
                filled += take
            }
            for (let line = 0; line < inFlush; line++) {
                pending.push(randomMd5Hex(randomBytes, line * 16) + "\n")
                lines++
                if (lines >= nextProgressAt) {
                    printProgress(lines, performance.now())
                    nextProgressAt = lines + progressStep
                }
            }
            index += inFlush
            flush()
            if (stopped) break
            printProgress(lines, performance.now())
        }
    }

    if (!stopped) flush()

    // Завершаем прогресс-строку до сводки (в TTY — с переводом строки).
    if (progressShown && !toStdout) {
        printProgress(lines, performance.now(), true)
    }
    try {
        if (!toStdout) closeSync(fd)
    } catch {
        /* закрытие не критично для отчёта */
    }
    try {
        if (expectedFd !== null) closeSync(expectedFd)
    } catch {
        /* закрытие не критично для отчёта */
    }

    const elapsedMs = performance.now() - startedAt
    const elapsedSec = elapsedMs / 1000
    const rss = process.memoryUsage().rss

    if (stopped) {
        // При EPIPE успело записаться только часть пачки: показываем реально
        // записанные строки, а не сгенерированные до обрыва.
        lines = Math.floor(writtenBytes / LINE_BYTES)
        process.stderr.write(
            `[gen-md5] запись остановлена: приёмник закрыт после ${int(lines)} строк\n`,
        )
    }
    const rate = elapsedSec > 0 ? lines / elapsedSec : 0

    // ── Сводка ──
    report("")
    report("Готово.")
    report(`  Строк:     ${int(lines)}`)
    report(`  Файл:      ${label}`)
    report(`  Режим:     ${modeLabel}`)
    if (expectedLabel !== null) {
        report(`  Ожидаемо:  ${expectedLabel} (hash:password, посимвольно)`)
    }
    report(
        `  Размер:    ${int(writtenBytes)} байт = ${mib(writtenBytes)} МиБ = ${mb(writtenBytes)} МБ ` +
            `(${LINE_BYTES} байта/строка)`,
    )
    report(`  Время:     ${elapsedSec.toFixed(3)} с`)
    report(`  Скорость:  ${int(rate)} шт/с`)
    report(`  RSS:       ${mib(rss)} МиБ`)

    // ── Лимиты batch-загрузки ──
    const maxBytes = resolveBatchMaxBytes()
    const maxHashes = resolveBatchMaxHashes()
    const rawMaxBytes = process.env.BATCH_MAX_BYTES
    const fromEnv = rawMaxBytes !== undefined && rawMaxBytes.trim() !== ""
    const bytesCap = Math.floor(maxBytes / LINE_BYTES)
    const effectiveCap = maxHashes > 0 ? Math.min(bytesCap, maxHashes) : bytesCap

    report("")
    report(`Лимиты batch-загрузки (1 строка = ${LINE_BYTES} байта):`)
    report(
        `  BATCH_MAX_BYTES = ${int(maxBytes)} байт (${sizeHuman(maxBytes)}, ` +
            `${fromEnv ? "из env" : "по умолчанию"})`,
    )
    report(`  максимум строк по размеру ≈ ${int(bytesCap)} (floor(${int(maxBytes)} / ${LINE_BYTES}))`)
    if (maxHashes > 0) {
        report(`  BATCH_MAX_HASHES = ${int(maxHashes)} (из env)`)
        report(`  эффективный максимум строк = ${int(effectiveCap)}`)
    }
    const fits = writtenBytes <= maxBytes && (maxHashes === 0 || lines <= maxHashes)
    if (fits) {
        const pct = maxBytes > 0 ? ((writtenBytes / maxBytes) * 100).toFixed(1) : "0.0"
        report(`  этот файл влезает: ${int(writtenBytes)} из ${int(maxBytes)} байт (${pct}% лимита)`)
    } else {
        report(
            `  ВНИМАНИЕ: этот файл НЕ влезает — ${int(writtenBytes)} байт при лимите ` +
                `${int(maxBytes)}; уменьшите --count до ≤ ${int(effectiveCap)}`,
        )
    }
}

// Запуск как CLI; при импорте (тесты/переиспользование) main() не зовётся.
if (import.meta.main) main()
