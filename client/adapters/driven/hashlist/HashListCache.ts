// client/adapters/driven/hashlist/HashListCache.ts
//
// ── КЭШ СПИСКА ХЕШЕЙ ЗАДАЧИ (hashfile-режим воркера) ──
//
// Сервер НЕ присылает хеши в WebSocket (`assign_chunk` содержит только
// `taskId`, `hashCount` и `hasHashList=true`): batch-задача может состоять из
// сотен тысяч строк. Воркер скачивает список один раз:
//
//   GET /api/v1/tasks/<taskId>/hashes   (worker X-API-Key, text/plain, стриминг)
//
// и кладёт его в `<WORKER_DATA_DIR>/hashes/<taskId>.txt` АТОМАРНО
// (tmp + rename): hashcat никогда не увидит недописанный файл.
//
// Свойства (продовые, не «MVP»):
//  • повторное назначение чанка по той же задаче — файл берётся из кэша,
//    повторного скачивания нет (кэш переиспользуется ВСЕМИ чанками задачи);
//  • число НЕПУСТЫХ строк проверяется и должно совпасть с `hashCount` из
//    `assign_chunk` (защита от обрезанного/чужого ответа);
//  • ошибки КЛАССИФИЦИРУЮТСЯ (transient/permanent):
//      transient — 403/404/408/429/5xx, сетевые сбои, ENOENT/EACCES/ошибки
//                  файловой системы → ретраятся с экспоненциальным backoff и
//                  jitter (HASHLIST_MAX_ATTEMPTS, default 6);
//      permanent — только явные ошибки конфигурации (несовпадение hashCount,
//                  нет HTTP-адреса оркестратора) → повтор бесполезен;
//    после исчерпания — понятная ошибка (её видит сервер в `chunk_error`);
//  • файл удаляется при abort_task и по TTL (`HASHLIST_TTL_MS`, default 1 час),
//    чтобы диск воркера не рос бесконечно. Каталог кэша НИКОГДА не удаляется,
//    tmp-файлы чистятся только старше HASHLIST_TMP_MIN_AGE_MS и только если по
//    ним НЕ идёт скачивание (inflight).
//
// GPU/hashcat здесь не участвуют — только файлы и HTTP.

import {
    existsSync,
    mkdirSync,
    readdirSync,
    renameSync,
    statSync,
    unlinkSync,
    utimesSync,
} from "fs"
import type { Dirent } from "fs"
import { open } from "fs/promises"
import { join } from "path"
import { workerLogger } from "../../../../shared/logger"

/** Env-имя TTL кэша списков хешей. */
export const HASHLIST_TTL_MS_ENV = "HASHLIST_TTL_MS"

/** TTL по умолчанию — 1 час (список нужен только на время задачи). */
export const DEFAULT_HASHLIST_TTL_MS = 60 * 60 * 1000

/** Разумный минимум TTL: не даём случайно удалять файл сразу после записи. */
const MIN_HASHLIST_TTL_MS = 1000

/** Env-имя предела ПОПЫТОК скачивания списка хешей. */
export const HASHLIST_MAX_ATTEMPTS_ENV = "HASHLIST_MAX_ATTEMPTS"

/** Предел попыток по умолчанию: 6 (первая + 5 ретраев). */
export const DEFAULT_HASHLIST_MAX_ATTEMPTS = 6

/** Env-имя минимального возраста tmp-файла перед TTL-очисткой (мс). */
export const HASHLIST_TMP_MIN_AGE_MS_ENV = "HASHLIST_TMP_MIN_AGE_MS"

/**
 * Минимальный возраст tmp-файла по умолчанию — 60 с. Свежий tmp принадлежит
 * ЖИВОЙ загрузке (фоновая чистка идёт каждые 1–60 с) и удалять его нельзя.
 */
export const DEFAULT_HASHLIST_TMP_MIN_AGE_MS = 60_000

/**
 * Разобрать `HASHLIST_TTL_MS`. Некорректное/пустое значение → 1 час,
 * слишком маленькое (меньше 1 с) → 1 с.
 */
export function resolveHashListTtlMs(
    raw: string | undefined = process.env[HASHLIST_TTL_MS_ENV],
): number {
    const value = Number((raw ?? "").trim())
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_HASHLIST_TTL_MS
    return Math.max(MIN_HASHLIST_TTL_MS, Math.floor(value))
}

/**
 * Разобрать `HASHLIST_MAX_ATTEMPTS`. Некорректное/пустое/меньше 1 → 6.
 * Это ОБЩЕЕ число попыток (не «ретраев после первой»).
 */
export function resolveHashListMaxAttempts(
    raw: string | undefined = process.env[HASHLIST_MAX_ATTEMPTS_ENV],
): number {
    const value = Number.parseInt((raw ?? "").trim(), 10)
    if (!Number.isFinite(value) || value < 1) return DEFAULT_HASHLIST_MAX_ATTEMPTS
    return value
}

/**
 * Разобрать `HASHLIST_TMP_MIN_AGE_MS`. Некорректное/пустое/отрицательное → 60 с;
 * явный 0 разрешён (тесты/отладка: чистить любой tmp).
 */
export function resolveHashListTmpMinAgeMs(
    raw: string | undefined = process.env[HASHLIST_TMP_MIN_AGE_MS_ENV],
): number {
    const value = Number.parseInt((raw ?? "").trim(), 10)
    if (!Number.isFinite(value) || value < 0) {
        return DEFAULT_HASHLIST_TMP_MIN_AGE_MS
    }
    return value
}

/** Класс ошибки скачивания списка: временная (повтор) или постоянная. */
export type HashListErrorClass = "transient" | "permanent"

/** Ошибка скачивания/валидации списка хешей (понятное сообщение для логов/UI). */
export class HashListError extends Error {
    /** transient → имеет смысл повторить; permanent → повтор бесполезен. */
    readonly errorClass: HashListErrorClass
    /**
     * @param message понятное человеку сообщение (уходит в `chunk_error`)
     * @param options.cause исходная ошибка — ОБЯЗАТЕЛЬНО сохраняем: без неё
     *   `undefined is not a function` не даёт найти виновную строку (стек
     *   терялся при оборачивании). Стек/cause видны в логах и в `err.stack`.
     * @param options.errorClass класс ошибки (по умолчанию transient: сеть/ФС
     *   почти всегда временные; permanent задаётся только явно).
     */
    constructor(
        message: string,
        options?: { cause?: unknown; errorClass?: HashListErrorClass },
    ) {
        super(message, { cause: options?.cause })
        this.name = "HashListError"
        this.errorClass = options?.errorClass ?? "transient"
    }
}

/** Короткий стек исходной ошибки для лога (полный — в `cause`). */
function describeError(err: unknown): string {
    if (!(err instanceof Error)) return String(err)
    // Первые строки стека: имя/сообщение + виновный кадр.
    const stack = err.stack ?? `${err.name}: ${err.message}`
    return stack.split("\n").slice(0, 6).join("\n")
}

/**
 * Класс HTTP-ответа при скачивании списка.
 *
 * transient: 403/404 (гонка назначения: чанк переназначен/ещё не записан,
 * задача только что создана), 408/425/429 (таймаут/rate limit), 5xx (сервер
 * «моргнул»). permanent: прочие 4xx (400/401/422 — конфигурация/ключ).
 * 401 намеренно transient: ключ мог быть только что ротирован.
 */
export function classifyHashListHttpStatus(status: number): HashListErrorClass {
    if (status === 401 || status === 403 || status === 404) return "transient"
    if (status === 408 || status === 425 || status === 429) return "transient"
    if (status >= 500) return "transient"
    return "permanent"
}

/** Минимальный контракт fetch (в тестах подменяется без preconnect и т.п.). */
export type HashListFetch = (
    input: string | URL | Request,
    init?: RequestInit,
) => Promise<Response>

export interface HashListCacheOptions {
    /** Корень локальных данных воркера (обычно `WORKER_DATA_DIR`). */
    dataDir: string
    /** URL оркестратора (http/https), например `http://localhost:9090`. */
    httpUrl?: string
    /** Worker API-ключ (заголовок `X-API-Key`). */
    apiKey?: string
    /** Динамические источники (конфигурация может меняться без рестарта). */
    getHttpUrl?: () => string
    getApiKey?: () => string
    /** TTL кэша (мс); default — `resolveHashListTtlMs()`. */
    ttlMs?: number
    /**
     * Сколько РЕТРАЕВ после первой попытки. Если не задано —
     * `resolveHashListMaxAttempts() - 1` (env HASHLIST_MAX_ATTEMPTS, default 6).
     */
    maxRetries?: number
    /** Базовая пауза backoff (мс, default 300; растёт ×2 с jitter). */
    retryBaseDelayMs?: number
    /**
     * Минимальный возраст tmp-файла для TTL-очистки (мс). Default —
     * `resolveHashListTmpMinAgeMs()` (env HASHLIST_TMP_MIN_AGE_MS, 60 000).
     */
    tmpMinAgeMs?: number
    /** Инъекция fetch для тестов. */
    fetchImpl?: HashListFetch
    /** Инъекция часов (TTL-тесты). */
    now?: () => number
}

/** Безопасное имя файла из taskId (id — uuid/число, но не доверяем слепо). */
function safeTaskFilePart(taskId: string): string {
    return taskId.replace(/[^A-Za-z0-9._-]/g, "_")
}

/**
 * Путь временного outfile hashcat для чанка (hashfile-режим).
 * Создаётся рядом с кэшем, в подкаталоге `outfiles`.
 */
export function resolveHashOutfilePath(dataDir: string, chunkId: string): string {
    return join(dataDir, "outfiles", `${safeTaskFilePart(chunkId)}.out`)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))


export class HashListCache {
    private readonly dir: string
    private readonly outfilesDir: string
    private readonly ttlMs: number
    private readonly maxRetries: number
    private readonly retryBaseDelayMs: number
    private readonly tmpMinAgeMs: number
    private readonly fetchImpl: HashListFetch
    private readonly now: () => number
    private readonly getHttpUrl: () => string
    private readonly getApiKey: () => string
    /** Один запрос на задачу: параллельные чанки не качают список дважды. */
    private readonly inflight = new Map<string, Promise<string>>()
    /** Удаление, отложенное до конца активного скачивания (remove во время get). */
    private readonly pendingRemoval = new Set<string>()
    private timer: ReturnType<typeof setInterval> | null = null
    private tmpCounter = 0

    constructor(options: HashListCacheOptions) {
        if (!options.dataDir) {
            throw new HashListError(
                "HashListCache: не задан dataDir (WORKER_DATA_DIR)",
            )
        }
        this.dir = join(options.dataDir, "hashes")
        this.outfilesDir = join(options.dataDir, "outfiles")
        this.ttlMs = options.ttlMs ?? resolveHashListTtlMs()
        this.maxRetries = Math.max(
            0,
            options.maxRetries ?? resolveHashListMaxAttempts() - 1,
        )
        this.retryBaseDelayMs = Math.max(1, options.retryBaseDelayMs ?? 300)
        this.tmpMinAgeMs = Math.max(
            0,
            options.tmpMinAgeMs ?? resolveHashListTmpMinAgeMs(),
        )
        this.fetchImpl =
            options.fetchImpl ??
            ((input, init) => globalThis.fetch(input, init))
        this.now = options.now ?? (() => Date.now())
        this.getHttpUrl = options.getHttpUrl ?? (() => options.httpUrl ?? "")
        this.getApiKey = options.getApiKey ?? (() => options.apiKey ?? "")
        this.ensureDir()
    }

    /**
     * Гарантировать существование каталога кэша. Каталог мог быть удалён
     * извне (очистка диска, tmpfs) — `open(tmpPath)` тогда падал с ENOENT.
     * Каталог НЕ удаляется ни `remove()`, ни `cleanupExpired()`.
     */
    private ensureDir(): void {
        try {
            mkdirSync(this.dir, { recursive: true })
        } catch (err) {
            workerLogger.warn(
                `[HASHLIST] Не удалось создать каталог кэша ${this.dir}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            )
        }
    }

    /** Каталог кэша (`<WORKER_DATA_DIR>/hashes`). */
    get directory(): string {
        return this.dir
    }

    /** Путь файла списка для задачи. */
    filePath(taskId: string): string {
        return join(this.dir, `${safeTaskFilePart(taskId)}.txt`)
    }

    /**
     * Получить путь к файлу списка задачи. Из кэша — сразу (и продлить TTL
     * «касанием» mtime), иначе скачать, проверить число строк и атомарно
     * переименовать tmp → финальный файл.
     */
    async get(taskId: string, hashCount: number): Promise<string> {
        const expected =
            Number.isFinite(hashCount) && hashCount > 0
                ? Math.floor(hashCount)
                : 1
        const finalPath = this.filePath(taskId)
        // Каталог мог быть удалён извне между вызовами — пересоздаём ДО любых
        // проверок/открытия tmp (иначе open(tmpPath) → ENOENT).
        this.ensureDir()
        if (existsSync(finalPath)) {
            try {
                // Продлеваем жизнь файла при повторном использовании.
                const stamp = new Date(this.now())
                utimesSync(finalPath, stamp, stamp)
            } catch {
                // Касание mtime не критично.
            }
            workerLogger.debug(
                `[HASHLIST] Задача ${taskId}: использую кэш ${finalPath}`,
            )
            return finalPath
        }

        const existing = this.inflight.get(taskId)
        if (existing) return existing

        const promise = this.download(taskId, expected, finalPath).finally(() => {
            this.inflight.delete(taskId)
            // remove() во время скачивания откладывается до его конца и только
            // ПОСЛЕ этого удаляет готовый файл (tmp не трогаем — он уже снят).
            if (this.pendingRemoval.delete(taskId)) {
                workerLogger.info(
                    `[HASHLIST] Задача ${taskId}: отложенное удаление после скачивания`,
                )
                this.removeFile(taskId)
            }
        })
        this.inflight.set(taskId, promise)
        return promise
    }

    /**
     * Удалить файл списка задачи (завершение/отмена задачи, ошибка).
     *
     * ВАЖНО: если список СЕЙЧАС скачивается, удалять нельзя — open/write/rename
     * по tmp-пути сломается с ENOENT. Удаление откладывается до завершения
     * загрузки. tmp-файлы других процессов/загрузок не трогаются никогда.
     */
    remove(taskId: string): void {
        if (this.inflight.has(taskId)) {
            this.pendingRemoval.add(taskId)
            workerLogger.debug(
                `[HASHLIST] Задача ${taskId}: скачивание идёт — удаление отложено`,
            )
            return
        }
        this.removeFile(taskId)
    }

    /** Удалить ТОЛЬКО финальный файл задачи (tmp не трогаем). */
    private removeFile(taskId: string): void {
        const path = this.filePath(taskId)
        try {
            if (existsSync(path)) {
                unlinkSync(path)
                workerLogger.info(`[HASHLIST] Удалён кэш задачи ${taskId}`)
            }
        } catch (err) {
            workerLogger.warn(
                `[HASHLIST] Не удалось удалить ${path}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            )
        }
    }

    /** Идёт ли сейчас скачивание списка этой задачи (по имени файла в кэше). */
    private isTaskInflight(name: string): boolean {
        for (const taskId of this.inflight.keys()) {
            const base = `${safeTaskFilePart(taskId)}.txt`
            if (name === base || name.startsWith(`${base}.tmp-`)) return true
        }
        return false
    }

    /**
     * Удалить устаревшие файлы (старше TTL) и «осиротевшие» tmp-файлы.
     * Вызывается таймером (`startTtlTimer`) и вручную/в тестах.
     *
     * Защита от гонки с ЖИВОЙ загрузкой:
     *  • tmp моложе `tmpMinAgeMs` (env HASHLIST_TMP_MIN_AGE_MS, default 60 000)
     *    не удаляется — он принадлежит текущей загрузке;
     *  • tmp/финальные файлы задач, которые сейчас качаются (`inflight`),
     *    не удаляются вообще;
     *  • подкаталоги и сам каталог кэша не удаляются никогда.
     */
    cleanupExpired(
        now: number = this.now(),
        ttlMs: number = this.ttlMs,
    ): number {
        let removed = 0
        let entries: Dirent[] = []
        try {
            // withFileTypes: не пытаемся удалять каталоги (и не считаем их файлами).
            entries = readdirSync(this.dir, { withFileTypes: true })
        } catch {
            // Каталога нет — пересоздадим, чтобы следующие загрузки работали.
            this.ensureDir()
            return 0
        }
        for (const entry of entries) {
            const name = entry.name
            if (entry.isDirectory()) continue
            // tmp-файлы от прерванных скачиваний убираем, но только «старые»
            // и только если по ним не идёт активная загрузка.
            const isTmp = name.includes(".tmp-")
            if (this.isTaskInflight(name)) continue
            const path = join(this.dir, name)
            try {
                const stat = statSync(path)
                if (!stat.isFile()) continue
                const age = now - stat.mtimeMs
                if (isTmp) {
                    if (age < this.tmpMinAgeMs) continue
                    unlinkSync(path)
                    removed++
                } else if (age > ttlMs) {
                    unlinkSync(path)
                    removed++
                }
            } catch {
                // файл мог исчезнуть между readdir и stat — не ошибка.
            }
        }
        if (removed > 0) {
            workerLogger.info(
                `[HASHLIST] TTL-очистка: удалено файлов ${removed} (TTL ${ttlMs} мс, tmp-min-age ${this.tmpMinAgeMs} мс)`,
            )
        }
        return removed
    }


    /**
     * Запустить фоновую TTL-очистку. Период — не чаще раза в минуту и не реже
     * TTL (короткий TTL в тестах не крутит таймер каждую миллисекунду).
     * Таймер `unref`, чтобы не держать процесс воркера живым.
     */
    startTtlTimer(): void {
        if (this.timer) return
        const period = Math.max(1000, Math.min(this.ttlMs, 60_000))
        this.timer = setInterval(() => this.cleanupExpired(), period)
        if (typeof (this.timer as { unref?: () => void }).unref === "function") {
            (this.timer as { unref: () => void }).unref()
        }
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer)
            this.timer = null
        }
    }

    /** Каталог outfile-файлов hashcat (создаётся по требованию). */
    ensureOutfilesDir(): string {
        mkdirSync(this.outfilesDir, { recursive: true })
        return this.outfilesDir
    }

    /** Пауза перед следующей попыткой: экспонента ×2 + jitter (50–100 %). */
    private retryDelayMs(attempt: number): number {
        const base = this.retryBaseDelayMs * Math.pow(2, attempt)
        const jittered = base * (0.5 + Math.random() * 0.5)
        return Math.max(1, Math.round(jittered))
    }

    /**
     * Скачать список с классификацией ошибок:
     *  • transient — ретрай (до `maxRetries + 1` попыток), одна строка лога на
     *    попытку с причиной и классом (БЕЗ полного стека);
     *  • permanent — сразу финальная ошибка (повтор бесполезен);
     *  • после исчерпания попыток — финальная ошибка со стеком в логе.
     */
    private async download(
        taskId: string,
        hashCount: number,
        finalPath: string,
    ): Promise<string> {
        const maxAttempts = this.maxRetries + 1
        let lastError: unknown
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                await this.downloadOnce(taskId, hashCount, finalPath)
                return finalPath
            } catch (err) {
                lastError = err
                const errorClass: HashListErrorClass =
                    err instanceof HashListError ? err.errorClass : "transient"
                const reason =
                    err instanceof Error ? err.message : String(err)

                if (errorClass === "permanent") {
                    workerLogger.error(
                        `[HASHLIST] Задача ${taskId}: попытка ${attempt}/${maxAttempts} — permanent, повтор бесполезен: ${reason}`,
                    )
                    throw this.finalError(
                        taskId,
                        lastError,
                        errorClass,
                        attempt,
                        maxAttempts,
                    )
                }
                if (attempt >= maxAttempts) {
                    workerLogger.error(
                        `[HASHLIST] Задача ${taskId}: попытка ${attempt}/${maxAttempts} — transient, попытки исчерпаны: ${reason}\n${describeError(err)}`,
                    )
                    throw this.finalError(
                        taskId,
                        lastError,
                        errorClass,
                        attempt,
                        maxAttempts,
                    )
                }
                const delay = this.retryDelayMs(attempt - 1)
                // ОДНА строка на попытку: причина + класс + пауза. Стек — только
                // при финальном отказе (иначе логи тонут в повторах).
                workerLogger.warn(
                    `[HASHLIST] Задача ${taskId}: попытка ${attempt}/${maxAttempts} не удалась (transient): ${reason}; повтор через ${delay} мс`,
                )
                await sleep(delay)
            }
        }
        // Недостижимо (цикл всегда возвращает/бросает), но нужно для типов.
        throw this.finalError(
            taskId,
            lastError,
            "transient",
            maxAttempts,
            maxAttempts,
        )
    }

    /** Финальная ошибка скачивания (стек исходной причины — в `cause`). */
    private finalError(
        taskId: string,
        cause: unknown,
        errorClass: HashListErrorClass,
        attempt: number,
        maxAttempts: number,
    ): HashListError {
        const reason = cause instanceof Error ? cause.message : String(cause)
        return new HashListError(
            `Не удалось скачать список хешей задачи ${taskId} после ${attempt}/${maxAttempts} попыток (${errorClass}): ${reason}`,
            { cause, errorClass },
        )
    }

    private async downloadOnce(
        taskId: string,
        hashCount: number,
        finalPath: string,
    ): Promise<void> {
        const httpUrl = this.getHttpUrl().trim().replace(/\/+$/, "")
        const apiKey = this.getApiKey().trim()
        if (!httpUrl) {
            // Явная ошибка конфигурации: без URL повтор бесполезен.
            throw new HashListError(
                "Не задан HTTP-адрес оркестратора для скачивания списка хешей",
                { errorClass: "permanent" },
            )
        }
        const url = `${httpUrl}/api/v1/tasks/${encodeURIComponent(taskId)}/hashes`
        let response: Response
        try {
            response = await this.fetchImpl(url, {
                headers: {
                    ...(apiKey ? { "x-api-key": apiKey } : {}),
                    accept: "text/plain",
                },
            })
        } catch (err) {
            // Сетевой сбой (ECONNRESET/ENOTFOUND/EAI_AGAIN/timeout) — transient.
            throw new HashListError(
                `Список хешей задачи ${taskId}: сетевой сбой GET ${url}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
                { cause: err, errorClass: "transient" },
            )
        }
        if (!response.ok) {
            // 403/404 (гонка назначения), 429, 5xx — transient; прочие 4xx —
            // permanent (конфигурация/ключ). После исчерпания попыток сообщение
            // содержит код и тело ответа.
            let detail = ""
            try {
                detail = (await response.text()).slice(0, 200)
            } catch {}
            throw new HashListError(
                `Список хешей задачи ${taskId}: GET ${url} вернул HTTP ${response.status}${
                    detail ? `: ${detail}` : ""
                }`,
                { errorClass: classifyHashListHttpStatus(response.status) },
            )
        }
        if (!response.body) {
            throw new HashListError(
                `Список хешей задачи ${taskId}: GET ${url} — пустой ответ (нет тела)`,
                { errorClass: "transient" },
            )
        }

        const tmpPath = `${finalPath}.tmp-${process.pid}-${this.now()}-${this.tmpCounter++}`
        let handle: Awaited<ReturnType<typeof open>> | null = null
        let lines = 0
        try {
            // Каталог мог быть удалён извне (tmpfs/очистка) — пересоздаём
            // НЕПОСРЕДСТВЕННО перед open, иначе ENOENT на tmp-пути.
            this.ensureDir()
            handle = await open(tmpPath, "w")
            const decoder = new TextDecoder("utf-8")
            let remainder = ""

            const writeLine = async (raw: string): Promise<void> => {
                // BOM/CRLF/пробелы — та же нормализация, что у серверного batch.
                const line = raw.replace(/^\uFEFF/, "").replace(/\r$/, "").trim()
                if (!line) return
                lines++
                await handle!.write(`${line}\n`)
            }

            // ВАЖНО: читаем тело ЯВНО через getReader(), а НЕ `for await`.
            // В Bun 1.3.x `for await (const chunk of response.body)` идёт через
            // `ReadableStreamAsyncIterator` и ПЕРИОДИЧЕСКИ падает с
            // `TypeError: undefined is not a function` (баг рантайма,
            // воспроизведён на скомпилированном воркере против реального
            // оркестратора: попытки 1–2 падали, 3-я проходила). `getReader()` —
            // нижний уровень стрима, он работает стабильно и в dev, и в
            // `bun build --compile`.
            const reader = response.body.getReader()
            try {
                for (;;) {
                    const { done, value } = await reader.read()
                    if (done) break
                    if (!value || value.length === 0) continue
                    const text =
                        remainder + decoder.decode(value, { stream: true })
                    const parts = text.split("\n")
                    remainder = parts.pop() ?? ""
                    for (const raw of parts) await writeLine(raw)
                }
            } finally {
                // Освобождаем reader, чтобы поток можно было отменить/собрать.
                try {
                    reader.releaseLock()
                } catch {}
            }
            const tail = remainder + decoder.decode()
            if (tail.length > 0) await writeLine(tail)

            await handle.close()
            handle = null

            if (lines !== hashCount) {
                // Явная ошибка ВХОДНЫХ ДАННЫХ: список не тот, повтор бесполезен.
                throw new HashListError(
                    `Список хешей задачи ${taskId} содержит ${lines} строк, ` +
                        `а в assign_chunk hashCount=${hashCount} — файл не принят`,
                    { errorClass: "permanent" },
                )
            }

            // Атомарная публикация: никаких недописанных файлов для hashcat.
            renameSync(tmpPath, finalPath)
            workerLogger.info(
                `[HASHLIST] Задача ${taskId}: скачано ${lines} хешей → ${finalPath}`,
            )
        } catch (err) {
            try {
                if (handle) await handle.close()
            } catch {}
            try {
                if (existsSync(tmpPath)) unlinkSync(tmpPath)
            } catch {}
            // Файловые ошибки (ENOENT — каталог/файл исчез, EACCES, ENOSPC,
            // обрыв потока) — transient: повтор после пересоздания каталога.
            // Если это уже HashListError (HTTP/hashCount) — сохраняем его класс.
            if (err instanceof HashListError) throw err
            throw new HashListError(
                `Список хешей задачи ${taskId}: ошибка записи файла: ${
                    err instanceof Error ? err.message : String(err)
                }`,
                { cause: err, errorClass: "transient" },
            )
        }
    }
}

