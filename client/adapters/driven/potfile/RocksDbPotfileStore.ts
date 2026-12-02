// client/adapters/driven/potfile/RocksDbPotfileStore.ts
//
// Локальный potfile воркера — «капитал владельца». Это встроенное persistent
// key-value хранилище, реализующее порт `PotfileStore`: записи находок (hash,
// пароль, hash_mode, кем найден, подпись Ed25519, роялти) лежат на локальном
// диске воркера. Центральной БД нет, дедупликация — по hash+hash_mode.
//
// ПОЧЕМУ JSON, А НЕ ROCKSDB
// -------------------------
// Воркер собирается как самодостаточный однобинарный cross-platform бандл
// (`bun build --compile`, ноль внешних зависимостей — см. BUILD.md). Нативные
// C++-привязки RocksDB сломали бы такую сборку и переносимость (Linux/Windows,
// разные ABI/архитектуры). Поэтому здесь — минимальное встроенное KV поверх
// одного JSON-файла: ключ, get/put/has/delete, итерация, атомарная запись.
// Семантика RocksDB сохранена, а адаптер изолирован за портом `PotfileStore`:
// нативный биндинг позже подменяется без изменения вызывающего кода.
// Историческое имя файла `potfile.rocksdb.json` СОХРАНЕНО намеренно — иначе
// обновление воркера «потеряло» бы уже накопленный капитал владельца.
//
// НАДЁЖНОСТЬ И ПРОИЗВОДИТЕЛЬНОСТЬ
// -------------------------------
// • Запись батчевая: изменения копятся в памяти и сбрасываются на диск не чаще
//   раза в POTFILE_FLUSH_INTERVAL_MS (по умолчанию 2 с) либо сразу по
//   POTFILE_FLUSH_THRESHOLD изменений (по умолчанию 200). Это убирает O(n²)
//   по I/O при росте потфайла (раньше каждый put переписывал весь JSON).
// • Гарантированный сброс: `close()` (в т.ч. SIGINT/SIGTERM в client/index.ts)
//   и `flush()` перед пересборкой hashcat-потфайла (`--potfile-path`).
// • Атомарность: tmp-файл + fsync + rename; недописанный файл не «побеждает».
// • Битый/частично записанный JSON не роняет воркер: файл переименовывается в
//   `<name>.corrupt-<ts>`, работа продолжается с пустого потфайла + warn-лог.
// • Лимит POTFILE_MAX_ENTRIES (по умолчанию без лимита): при превышении — warn,
//   новые записи не принимаются, процесс продолжает работать.

import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from "fs"
import { dirname, resolve } from "path"
import { workerLogger } from "../../../../shared/logger"
import {
    hashcatPotfileLine,
    potfileKey,
    PotfileEntry,
} from "../../../../shared/potfile"
import {
    PotfileCompactResult,
    PotfileStore,
} from "../../../ports/PotfileStore"
import { resolvePotfileDbPath, resolvePotfileExportPath } from "./paths"
import { fsyncDirBestEffort, writeFileOrThrow } from "./writeFile"

/** Интервал автосброса батча на диск по умолчанию, мс. */
export const DEFAULT_POTFILE_FLUSH_INTERVAL_MS = 2_000

/** Порог изменений, после которого сброс выполняется немедленно. */
export const DEFAULT_POTFILE_FLUSH_THRESHOLD = 200

/** Структура файла хранилища на диске. */
interface PotfileDbFile {
    version: 1
    /** key(hash_mode:hash) → запись. Словарь — порядок вставки (для экспорта). */
    entries: Record<string, PotfileEntry>
}

/** Опции хранилища (для тестов; в бою берутся из ENV). */
export interface LocalPotfileStoreOptions {
    /** Интервал автосброса, мс. ENV: POTFILE_FLUSH_INTERVAL_MS. */
    flushIntervalMs?: number
    /** Порог изменений для немедленного сброса. ENV: POTFILE_FLUSH_THRESHOLD. */
    flushThreshold?: number
    /** Лимит записей; null — без лимита. ENV: POTFILE_MAX_ENTRIES. */
    maxEntries?: number | null
    /** Путь выгрузки hashcat-текста; null — выгрузка выключена. ENV: POTFILE_EXPORT_PATH. */
    exportPath?: string | null
}


/** Положительное целое из env или fallback (некорректное значение → fallback). */
function positiveInt(raw: string | undefined, fallback: number): number {
    const text = (raw ?? "").trim()
    if (!text) return fallback
    const value = Number(text)
    if (!Number.isFinite(value) || value <= 0) return fallback
    return Math.floor(value)
}

/** Интервал автосброса: `POTFILE_FLUSH_INTERVAL_MS` (мс), по умолчанию 2000. */
export function resolveFlushIntervalMs(
    raw: string | undefined = process.env.POTFILE_FLUSH_INTERVAL_MS,
): number {
    return positiveInt(raw, DEFAULT_POTFILE_FLUSH_INTERVAL_MS)
}

/** Порог изменений: `POTFILE_FLUSH_THRESHOLD`, по умолчанию 200. */
export function resolveFlushThreshold(
    raw: string | undefined = process.env.POTFILE_FLUSH_THRESHOLD,
): number {
    return positiveInt(raw, DEFAULT_POTFILE_FLUSH_THRESHOLD)
}

/**
 * Лимит записей: `POTFILE_MAX_ENTRIES`. Пусто/0/некорректное значение —
 * без лимита (потфайл — капитал, «неожиданно маленький» лимит не ставим).
 */
export function resolveMaxEntries(
    raw: string | undefined = process.env.POTFILE_MAX_ENTRIES,
): number | null {
    const text = (raw ?? "").trim()
    if (!text) return null
    const value = Number(text)
    if (!Number.isFinite(value) || value <= 0) {
        workerLogger.warn(
            `[POTFILE] Некорректный POTFILE_MAX_ENTRIES="${text}" — лимит отключён`,
        )
        return null
    }
    return Math.floor(value)
}

/** Нормализовать запись; null — запись невалидна (нет хеша/пароля/режима). */
function sanitizeEntry(raw: unknown): PotfileEntry | null {
    if (!raw || typeof raw !== "object") return null
    const entry = raw as Partial<PotfileEntry>
    if (typeof entry.hash !== "string" || !entry.hash) return null
    if (typeof entry.password !== "string") return null
    const hashMode = Number(entry.hash_mode)
    if (!Number.isFinite(hashMode)) return null
    const royalty = Number(entry.royalty_percent)
    return {
        hash: entry.hash,
        password: entry.password,
        hash_mode: hashMode,
        found_by: typeof entry.found_by === "string" ? entry.found_by : "",
        signature: typeof entry.signature === "string" ? entry.signature : "",
        royalty_percent: Number.isFinite(royalty) ? royalty : 0,
    }
}

/** Разобрать файл хранилища; битая структура — исключение (уйдёт в .corrupt). */
function parseEntries(raw: unknown): Map<string, PotfileEntry> {
    const file = raw as Partial<PotfileDbFile> | null
    if (
        !file ||
        typeof file !== "object" ||
        !file.entries ||
        typeof file.entries !== "object" ||
        Array.isArray(file.entries)
    ) {
        throw new Error("некорректная структура файла (нет объекта entries)")
    }
    const entries = new Map<string, PotfileEntry>()
    for (const [key, value] of Object.entries(file.entries)) {
        const entry = sanitizeEntry(value)
        if (entry) entries.set(key, entry)
    }
    return entries
}

/** Безопасная для файловой системы метка времени для `.corrupt-<ts>`. */
function corruptTimestamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-")
}

/**
 * Локальный potfile воркера (JSON-KV, исторически `RocksDbPotfileStore`).
 *
 * Все чтения идут из памяти; запись на диск — батчевая (см. шапку файла).
 * Экземпляр потокобезопасен в рамках одного процесса: Node/Bun выполняют
 * синхронный код атомарно, поэтому конкурентные `put()` не перемешиваются.
 */
export class LocalPotfileStore implements PotfileStore {
    private readonly path: string
    private readonly flushIntervalMs: number
    private readonly flushThreshold: number
    private readonly maxEntries: number | null
    private readonly exportPath: string | null
    private entries = new Map<string, PotfileEntry>()
    /** Есть несохранённые изменения. */
    private dirty = false
    /** Сколько изменений накопилось с последнего успешного сброса. */
    private pendingChanges = 0
    /** Таймер отложенного сброса (unref — не держит процесс живым). */
    private flushTimer: ReturnType<typeof setTimeout> | null = null
    /** Сколько раз состояние реально записано на диск (для тестов/диагностики). */
    private flushes = 0
    /** Когда последний раз предупреждали о лимите (rate-limit warn). */
    private limitWarnedAt = 0
    private closed = false

    constructor(path?: string, options: LocalPotfileStoreOptions = {}) {
        this.path = path ?? resolvePotfileDbPath()
        this.flushIntervalMs = options.flushIntervalMs ?? resolveFlushIntervalMs()
        this.flushThreshold = options.flushThreshold ?? resolveFlushThreshold()
        this.maxEntries =
            options.maxEntries !== undefined ? options.maxEntries : resolveMaxEntries()
        this.exportPath =
            options.exportPath !== undefined
                ? options.exportPath
                : resolvePotfileExportPath()
        const loadedExisting = this.load()
        // Стартовая выгрузка-бэкап: если POTFILE_EXPORT_PATH задан и файл уже
        // существовал, владелец сразу получает актуальный hashcat-текст.
        // Для нового/повреждённого файла выгрузку уже сделал writeToDisk().
        if (loadedExisting) this.maybeExport()
    }

    /** Полный путь к файлу хранилища. */
    get filePath(): string {
        return this.path
    }

    /** Число физических записей на диск (для тестов debounce). */
    get flushCount(): number {
        return this.flushes
    }

    /** Сколько изменений ещё не сброшено на диск. */
    get pendingChangeCount(): number {
        return this.pendingChanges
    }

    /** Действующий лимит записей (null — без лимита). */
    get maxEntriesLimit(): number | null {
        return this.maxEntries
    }

    /**
     * Загрузить состояние с диска. Битый/частично записанный файл НЕ роняет
     * воркер: переименовываем в `<name>.corrupt-<ts>` и стартуем с пустого.
     */
    private load(): boolean {
        if (!existsSync(this.path)) {
            workerLogger.debug(`[POTFILE] Создан пустой potfile-файл: ${this.path}`)
            this.writeToDisk()
            return false
        }
        try {
            const raw = readFileSync(this.path, "utf8")
            this.entries = parseEntries(JSON.parse(raw) as unknown)
            workerLogger.info(
                `[POTFILE] Загружено записей: ${this.entries.size} (${this.path})`,
            )
            return true
        } catch (err) {
            const corruptPath = this.uniqueCorruptPath()
            try {
                renameSync(this.path, corruptPath)
            } catch (renameErr) {
                workerLogger.error(
                    `[POTFILE] Не удалось переименовать повреждённый potfile ${this.path}:`,
                    renameErr,
                )
            }
            workerLogger.warn(
                `[POTFILE] Файл potfile повреждён (${err instanceof Error ? err.message : String(err)}). ` +
                    `Сохранён как ${corruptPath}; стартую с пустого потфайла.`,
            )
            this.entries = new Map()
            this.writeToDisk()
            return false
        }
    }

    /**
     * Уникальное имя для повреждённого файла: `<name>.corrupt-<ts>`.
     * При совпадении метки времени (несколько порч за одну мс) добавляем
     * числовой суффикс, чтобы не затереть предыдущую копию.
     */
    private uniqueCorruptPath(): string {
        const base = `${this.path}.corrupt-${corruptTimestamp()}`
        if (!existsSync(base)) return base
        for (let index = 1; index < 1_000; index++) {
            const candidate = `${base}-${index}`
            if (!existsSync(candidate)) return candidate
        }
        return `${base}-${process.pid}`
    }


    async put(entry: PotfileEntry): Promise<boolean> {
        const normalized = sanitizeEntry(entry)
        if (!normalized) return false
        const key = potfileKey(normalized)
        if (this.entries.has(key)) return false // дедупликация hash+hash_mode

        if (this.maxEntries !== null && this.entries.size >= this.maxEntries) {
            this.warnLimitOnce()
            return false
        }

        this.entries.set(key, normalized)
        this.markDirty()
        workerLogger.debug(
            `[POTFILE] Добавлена находка ${key} (теперь всего ${this.entries.size})`,
        )
        return true
    }

    async has(hash: string, hashMode: number): Promise<boolean> {
        return this.entries.has(potfileKey({ hash, hash_mode: hashMode }))
    }

    async get(
        hash: string,
        hashMode: number,
    ): Promise<PotfileEntry | undefined> {
        return this.entries.get(potfileKey({ hash, hash_mode: hashMode }))
    }

    async all(): Promise<PotfileEntry[]> {
        return [...this.entries.values()]
    }

    async size(): Promise<number> {
        return this.entries.size
    }

    /**
     * Экспорт в текстовый hashcat-потфайл: строки `hash:password` построчно.
     * Формат и `--potfile-path` — ВНЕШНИЙ КОНТРАКТ, не меняется.
     */
    async exportHashcatText(): Promise<string> {
        return this.renderHashcatText()
    }

    /**
     * Выгрузить hashcat-текст в файл (бэкап). Без аргумента — путь из
     * `POTFILE_EXPORT_PATH` (если он не задан, выгрузка не выполняется).
     * Перед выгрузкой гарантированно сбрасывает накопленный батч на диск.
     * @returns путь выгрузки или null, если выгрузка отключена.
     */
    async exportToFile(path?: string): Promise<string | null> {
        const target = path ?? this.exportPath
        if (!target) return null
        if (this.isStorePath(target)) {
            workerLogger.warn(
                `[POTFILE] Выгрузка в ${target} отклонена: это файл самого хранилища (данные были бы затёрты текстом)`,
            )
            return null
        }
        await this.flushNow()
        writeFileOrThrow(target, this.renderHashcatText())
        return target
    }

    /** Совпадает ли путь с файлом JSON-хранилища (защита от затирания данных). */
    private isStorePath(target: string): boolean {
        return resolve(target) === resolve(this.path)
    }

    private renderHashcatText(): string {
        const lines: string[] = []
        for (const entry of this.entries.values()) {
            lines.push(hashcatPotfileLine(entry))
        }
        return lines.length > 0 ? `${lines.join("\n")}\n` : ""
    }


    /**
     * Принудительно сбросить накопленные изменения на диск.
     * Используется перед пересборкой hashcat-потфайла и при shutdown.
     */
    async flushNow(): Promise<void> {
        this.flushSync()
    }

    /** Алиас `flushNow()` для порта `PotfileStore.flush?()`. */
    async flush(): Promise<void> {
        this.flushNow()
    }

    /**
     * Уплотнить потфайл: нормализовать записи, пересчитать канонические ключи
     * (hash_mode:hash) и убрать дубли/невалидные записи. Полезно после ручного
     * восстановления из бэкапа или старого формата. Идемпотентно.
     */
    async compact(): Promise<PotfileCompactResult> {
        const beforeKeys = [...this.entries.keys()]
        const before = beforeKeys.length
        const compacted = new Map<string, PotfileEntry>()
        for (const value of this.entries.values()) {
            const entry = sanitizeEntry(value)
            if (!entry) continue
            const key = potfileKey(entry)
            if (!compacted.has(key)) compacted.set(key, entry)
        }
        const afterKeys = [...compacted.keys()]
        const changed =
            before !== afterKeys.length ||
            beforeKeys.some((key, index) => key !== afterKeys[index])
        this.entries = compacted
        if (changed) {
            this.dirty = true
            this.flushSync()
        }
        return {
            before,
            after: afterKeys.length,
            removed: before - afterKeys.length,
        }
    }

    /** Закрыть хранилище: гарантированно сбросить батч (и сделать бэкап). */
    async close(): Promise<void> {
        this.closed = true
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (this.dirty) this.flushSync()
        this.maybeExport()
    }

    /** Пометить состояние «грязным» и запланировать/выполнить сброс. */
    private markDirty(): void {
        this.dirty = true
        this.pendingChanges++
        if (
            this.flushThreshold > 0 &&
            this.pendingChanges >= this.flushThreshold
        ) {
            this.flushSync()
            return
        }
        this.scheduleFlush()
    }

    /** Запланировать сброс «не чаще раза в flushIntervalMs» (throttle). */
    private scheduleFlush(): void {
        if (this.flushTimer) return
        if (this.closed) {
            this.flushSync()
            return
        }
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            this.flushSync()
        }, this.flushIntervalMs)
        if (typeof (this.flushTimer as { unref?: () => void }).unref === "function") {
            (this.flushTimer as { unref: () => void }).unref()
        }
    }

    /** Синхронный сброс (если есть изменения). */
    private flushSync(): void {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (!this.dirty) return
        this.writeToDisk()
        // Запись не удалась (диск/права) — состояние осталось dirty, повторим
        // позже по таймеру, а не потеряем изменения молча. При close() таймер
        // уже не нужен: повторная синхронная попытка дала бы рекурсию.
        if (this.dirty && !this.closed) this.scheduleFlush()
    }

    /**
     * Атомарная запись: tmp + fsync + rename (+ best-effort fsync каталога).
     * При ошибке состояние остаётся dirty — следующая попытка повторит запись.
     */
    private writeToDisk(): void {
        try {
            mkdirSync(dirname(this.path), { recursive: true })
            const file: PotfileDbFile = {
                version: 1,
                entries: Object.fromEntries(this.entries),
            }
            const payload = `${JSON.stringify(file, null, 2)}\n`
            const tmpPath = `${this.path}.tmp`
            const fd = openSync(tmpPath, "w")
            try {
                writeFileSync(fd, payload, "utf8")
                // fsync ДО rename: на диске оказывается полный файл, а не
                // «наполовину записанный» после внезапного отключения питания.
                fsyncSync(fd)
            } finally {
                closeSync(fd)
            }
            renameSync(tmpPath, this.path)
            fsyncDirBestEffort(dirname(this.path))
            this.flushes++
            this.dirty = false
            this.pendingChanges = 0
            // Выгрузка-бэкап после каждого успешного сброса (если включена).
            this.maybeExport()
        } catch (err) {
            workerLogger.error(`[POTFILE] Ошибка записи potfile ${this.path}:`, err)
        }
    }

    /** Выгрузка hashcat-текста по `POTFILE_EXPORT_PATH` (best-effort). */
    private maybeExport(): void {
        if (!this.exportPath) return
        if (this.isStorePath(this.exportPath)) {
            workerLogger.warn(
                `[POTFILE] POTFILE_EXPORT_PATH=${this.exportPath} указывает на файл хранилища — выгрузка отключена`,
            )
            return
        }
        // Пустым потфайлом НЕ затираем возможный бэкап (например, при старте
        // после потери/повреждения данных владельца). Явный exportToFile()
        // по-прежнему может записать пустой файл.
        if (this.entries.size === 0) return
        try {
            writeFileOrThrow(this.exportPath, this.renderHashcatText())
            workerLogger.info(
                `[POTFILE] Выгрузка hashcat-текста: ${this.exportPath} ` +
                    `(${this.entries.size} записей)`,
            )
        } catch (err) {
            workerLogger.warn(
                `[POTFILE] Не удалось выгрузить hashcat-текст в ${this.exportPath}:`,
                err,
            )
        }
    }

    /** Предупредить о лимите не чаще раза в минуту (не спамим лог). */
    private warnLimitOnce(): void {
        const now = Date.now()
        if (now - this.limitWarnedAt < 60_000) return
        this.limitWarnedAt = now
        workerLogger.warn(
            `[POTFILE] Достигнут лимит записей POTFILE_MAX_ENTRIES=${this.maxEntries}; ` +
                `новая находка НЕ сохранена. Процесс продолжает работу (потфайл не переполняем).`,
        )
    }
}
