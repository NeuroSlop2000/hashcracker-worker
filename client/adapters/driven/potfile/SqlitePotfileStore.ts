// client/adapters/driven/potfile/SqlitePotfileStore.ts
//
// Локальный potfile воркера на встроенном `bun:sqlite` (Bun 1.3+). Это
// «капитал владельца»: находки (hash, пароль, hash_mode, автор, подпись
// Ed25519, роялти) лежат в локальной SQLite-БД на диске воркера. Центральной
// БД нет, дедупликация — по первичному ключу (hash_mode, hash).
//
// ПОЧЕМУ bun:sqlite
// ----------------
// `bun:sqlite` встроен в Bun: нет внешних зависимостей и нативных C++-привязок,
// поэтому воркер по-прежнему собирается как `bun build --compile` single-binary
// (Linux/Windows). SQLite даёт транзакции, WAL, prepared statements и быстрый
// точечный `get` без загрузки всего потфайла в память (на 6 ГБ JSON это было
// недопустимо). Адаптер изолирован за портом `PotfileStore` — подмена хранилища
// не меняет вызывающий код.
//
// СХЕМА
// -----
//   entries(hash_mode INTEGER, hash TEXT, password TEXT, found_by TEXT,
//           signature TEXT, royalty INTEGER DEFAULT 10, created_at INTEGER,
//           PRIMARY KEY(hash_mode, hash)) WITHOUT ROWID
// WAL + synchronous=NORMAL + busy_timeout=5000. Запись батчевая: `put()` копит
// вставки в памяти, сброс — не чаще POTFILE_FLUSH_INTERVAL_MS или сразу по
// POTFILE_FLUSH_THRESHOLD; на пачку — ОДНА транзакция и prepared statement.
//
// ЦЕЛОСТНОСТЬ
// -----------
// При открытии выполняется `PRAGMA integrity_check`. Если БД повреждена —
// файл (вместе с -wal/-shm) переименовывается в `.corrupt-<ts>`, воркер
// стартует с пустой БД и пишет warn (не падает). Legacy JSON
// `potfile.rocksdb.json` рядом импортируется в одной транзакции и
// переименовывается в `<name>.migrated-<ts>` (не удаляется).
//
// НАТИВНОЕ .pot-ЗЕРКАЛО (append-only)
// -----------------------------------
// `hashcat.potfile` (`hash:password`) — НЕ пересобирается перед каждой атакой.
// Новые строки дописываются при `put()`, полная перестройка — только если файла
// нет или он меньше БД по числу строк (однократно при старте, стримингом через
// курсор; никакой единой строки на 6 ГБ). `exportHashcatText()` оставлен для
// совместимости с лимитом объёма, `exportToFile(path)` — стриминговый экспорт.

import { Database } from "bun:sqlite"
import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "fs"
import { dirname, join } from "path"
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
import {
    POTFILE_DB_FILENAME,
    resolvePotfileExportPath,
    resolvePotfileSqlitePath,
} from "./paths"
import {
    resolveFlushIntervalMs,
    resolveFlushThreshold,
    resolveMaxEntries,
} from "./RocksDbPotfileStore"
import { fsyncDirBestEffort } from "./writeFile"

/** Лимит объёма `exportHashcatText()` по умолчанию (64 МБ). */
export const DEFAULT_POTFILE_EXPORT_TEXT_MAX_BYTES = 64 * 1024 * 1024

/** Строка таблицы `entries` (как её возвращает bun:sqlite). */
interface EntryRow {
    hash_mode: number
    hash: string
    password: string
    found_by: string
    signature: string
    royalty: number
}

/** Опции SQLite-хранилища (в бою берутся из ENV). */
export interface SqlitePotfileStoreOptions {
    /** Путь к SQLite-БД. ENV: POTFILE_DB_PATH. */
    dbPath?: string
    /** Путь к hashcat .pot-зеркалу (по умолчанию `hashcat.potfile` рядом с БД). */
    mirrorPath?: string
    /** Путь к legacy JSON (источник миграции). По умолчанию рядом с БД. */
    legacyJsonPath?: string
    /** Интервал автосброса, мс. ENV: POTFILE_FLUSH_INTERVAL_MS. */
    flushIntervalMs?: number
    /** Порог изменений для немедленного сброса. ENV: POTFILE_FLUSH_THRESHOLD. */
    flushThreshold?: number
    /** Лимит записей; null — без лимита. ENV: POTFILE_MAX_ENTRIES. */
    maxEntries?: number | null
    /** Путь выгрузки hashcat-текста; null — выключено. ENV: POTFILE_EXPORT_PATH. */
    exportPath?: string | null
    /** Лимит `exportHashcatText()`, байт. ENV: POTFILE_EXPORT_TEXT_MAX_BYTES. */
    exportTextMaxBytes?: number
}

/** Положительное целое из env или fallback. */
function positiveInt(raw: string | undefined, fallback: number): number {
    const text = (raw ?? "").trim()
    if (!text) return fallback
    const value = Number(text)
    if (!Number.isFinite(value) || value <= 0) return fallback
    return Math.floor(value)
}

/** Лимит `exportHashcatText()`: `POTFILE_EXPORT_TEXT_MAX_BYTES`. */
export function resolveExportTextMaxBytes(
    raw: string | undefined = process.env.POTFILE_EXPORT_TEXT_MAX_BYTES,
): number {
    return positiveInt(raw, DEFAULT_POTFILE_EXPORT_TEXT_MAX_BYTES)
}

/** Нормализовать запись; null — невалидна (нет хеша/пароля/режима). */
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
        hash_mode: Math.trunc(hashMode),
        found_by: typeof entry.found_by === "string" ? entry.found_by : "",
        signature: typeof entry.signature === "string" ? entry.signature : "",
        royalty_percent: Number.isFinite(royalty) ? Math.trunc(royalty) : 0,
    }
}

/** Строка БД → доменная запись. */
function rowToEntry(row: EntryRow): PotfileEntry {
    return {
        hash: row.hash,
        password: row.password,
        hash_mode: Number(row.hash_mode),
        found_by: row.found_by,
        signature: row.signature,
        royalty_percent: Number(row.royalty),
    }
}

/** Безопасная для ФС метка времени. */
function timestampLabel(): string {
    return new Date().toISOString().replace(/[:.]/g, "-")
}

/** Уникальный путь: `<path>.<suffix>-<ts>` (+ числовой суффикс при совпадении). */
function uniqueSidePath(path: string, suffix: string): string {
    const base = `${path}.${suffix}-${timestampLabel()}`
    if (!existsSync(base)) return base
    for (let index = 1; index < 1_000; index++) {
        const candidate = `${base}-${index}`
        if (!existsSync(candidate)) return candidate
    }
    return `${base}-${process.pid}`
}

/** Число строк в файле (потоково, без загрузки в память). */
function countLinesInFile(path: string): number {
    if (!existsSync(path)) return 0
    const fd = openSync(path, "r")
    try {
        const buffer = Buffer.allocUnsafe(1024 * 1024)
        let lines = 0
        let total = 0
        let lastByte = -1
        let read = 0
        while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
            for (let i = 0; i < read; i++) {
                if (buffer[i] === 0x0a) lines++
            }
            lastByte = buffer[read - 1]
            total += read
        }
        if (total > 0 && lastByte !== 0x0a) lines++
        return lines
    } finally {
        closeSync(fd)
    }
}


/**
 * SQLite-хранилище локального потфайла воркера.
 *
 * Все SQL-операции синхронные (bun:sqlite), вставки — батчевые, чтения —
 * подготовленными statements. Экземпляр рассчитан на один процесс (как и
 * прежний JSON-адаптер): конкурентные `put()` не перемешиваются.
 */
export class SqlitePotfileStore implements PotfileStore {
    private readonly dbPath: string
    private readonly mirrorPath: string
    private readonly legacyJsonPath: string
    private readonly flushIntervalMs: number
    private readonly flushThreshold: number
    private readonly maxEntries: number | null
    private readonly exportPath: string | null
    private readonly exportTextMaxBytes: number

    private db!: Database
    private selectStmt!: ReturnType<Database["prepare"]>
    private insertStmt!: ReturnType<Database["prepare"]>
    private deleteStmt!: ReturnType<Database["prepare"]>
    private countStmt!: ReturnType<Database["prepare"]>
    private iterateStmt!: ReturnType<Database["prepare"]>

    /** Записи, ожидающие транзакционной вставки. */
    private pendingInserts: PotfileEntry[] = []
    /** Ключи pending-вставок (дедуп внутри батча). */
    private pendingKeys = new Set<string>()
    /** Сколько записей реально в БД (без pending). */
    private entryCount = 0
    /** Есть несохранённые изменения. */
    private dirty = false
    /** Открыта транзакция пачки (INSERT'ы копятся до flush/порога). */
    private transactionOpen = false
    private flushTimer: ReturnType<typeof setTimeout> | null = null
    private flushes = 0
    private limitWarnedAt = 0
    private closed = false
    /** Сколько строк сейчас в .pot-зеркале (наш счётчик append-only). */
    private mirrorLines = 0
    /** Зеркало требует пересборки (ошибка append / файл исчез). */
    private mirrorStale = false

    constructor(options: SqlitePotfileStoreOptions = {}) {
        this.dbPath = options.dbPath ?? resolvePotfileSqlitePath()
        this.mirrorPath =
            options.mirrorPath ?? join(dirname(this.dbPath), "hashcat.potfile")
        this.legacyJsonPath =
            options.legacyJsonPath ?? join(dirname(this.dbPath), POTFILE_DB_FILENAME)
        this.flushIntervalMs = options.flushIntervalMs ?? resolveFlushIntervalMs()
        this.flushThreshold = options.flushThreshold ?? resolveFlushThreshold()
        this.maxEntries =
            options.maxEntries !== undefined ? options.maxEntries : resolveMaxEntries()
        this.exportPath =
            options.exportPath !== undefined
                ? options.exportPath
                : resolvePotfileExportPath()
        this.exportTextMaxBytes =
            options.exportTextMaxBytes ?? resolveExportTextMaxBytes()

        this.openDatabase()
        this.prepareStatements()
        this.entryCount = this.readCount()
        workerLogger.info(
            `[POTFILE] SQLite открыта: ${this.dbPath} (записей: ${this.entryCount})`,
        )
        this.migrateLegacyJson()
        this.entryCount = this.readCount()
        this.initMirror()
        if (this.exportPath && this.entryCount > 0) this.maybeExport()
    }

    /** Полный путь к SQLite-БД. */
    get filePath(): string {
        return this.dbPath
    }

    /** Полный путь к hashcat .pot-зеркалу. */
    get potfilePath(): string {
        return this.mirrorPath
    }

    /** Число физических сбросов (для тестов/диагностики). */
    get flushCount(): number {
        return this.flushes
    }

    /** Действующий лимит записей (null — без лимита). */
    get maxEntriesLimit(): number | null {
        return this.maxEntries
    }


    /**
     * Открыть БД: pragmas + integrity_check. Повреждённая БД откладывается в
     * `.corrupt-<ts>` (вместе с -wal/-shm), после чего открывается пустая.
     */
    private openDatabase(): void {
        mkdirSync(dirname(this.dbPath), { recursive: true })
        for (let attempt = 0; attempt < 2; attempt++) {
            let db: Database | null = null
            try {
                db = new Database(this.dbPath, { create: true })
                this.configurePragmas(db)
                if (!this.checkIntegrity(db)) {
                    throw new Error('PRAGMA integrity_check вернул не "ok"')
                }
                // CREATE IF NOT EXISTS идемпотентен (нужен и после восстановления).
                this.createSchema(db)
                this.db = db
                return
            } catch (err) {
                try {
                    db?.close()
                } catch {
                    // закрытие повреждённой БД может бросить — игнорируем
                }
                if (attempt === 0) {
                    this.quarantineCorrupt(err)
                    continue
                }
                throw err
            }
        }
    }

    private configurePragmas(db: Database): void {
        db.exec("PRAGMA busy_timeout = 5000")
        db.exec("PRAGMA journal_mode = WAL")
        db.exec("PRAGMA synchronous = NORMAL")
    }

    private checkIntegrity(db: Database): boolean {
        const rows = db.query("PRAGMA integrity_check").values() as unknown[]
        if (rows.length !== 1) return false
        const first = rows[0] as unknown[]
        return String(first?.[0] ?? "").toLowerCase() === "ok"
    }

    private createSchema(db: Database): void {
        db.exec(`
            CREATE TABLE IF NOT EXISTS entries (
                hash_mode INTEGER NOT NULL,
                hash TEXT NOT NULL,
                password TEXT NOT NULL,
                found_by TEXT NOT NULL,
                signature TEXT NOT NULL,
                royalty INTEGER NOT NULL DEFAULT 10,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (hash_mode, hash)
            ) WITHOUT ROWID
        `)
    }

    /** Отложить повреждённые файлы БД в `.corrupt-<ts>` и продолжить с пустой. */
    private quarantineCorrupt(error: unknown): void {
        const moved: string[] = []
        for (const path of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
            if (!existsSync(path)) continue
            const target = uniqueSidePath(path, "corrupt")
            try {
                renameSync(path, target)
                moved.push(target)
            } catch (renameErr) {
                workerLogger.error(
                    `[POTFILE] Не удалось отложить повреждённый файл ${path}:`,
                    renameErr,
                )
                try {
                    unlinkSync(path)
                } catch {
                    // если и удалить не удалось — открытие новой БД покажет ошибку
                }
            }
        }
        workerLogger.warn(
            `[POTFILE] SQLite-потфайл повреждён (${error instanceof Error ? error.message : String(error)}). ` +
                `Сохранён как ${moved.join(", ") || "<не удалось переименовать>"}; ` +
                `стартую с пустой БД.`,
        )
    }

    private prepareStatements(): void {
        this.selectStmt = this.db.prepare(
            "SELECT hash, password, hash_mode, found_by, signature, royalty " +
                "FROM entries WHERE hash_mode = ? AND hash = ? LIMIT 1",
        )
        this.insertStmt = this.db.prepare(
            "INSERT OR IGNORE INTO entries " +
                "(hash_mode, hash, password, found_by, signature, royalty, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        this.deleteStmt = this.db.prepare(
            "DELETE FROM entries WHERE hash_mode = ? AND hash = ?",
        )
        this.countStmt = this.db.prepare("SELECT COUNT(*) AS n FROM entries")
        this.iterateStmt = this.db.prepare(
            "SELECT hash, password, hash_mode, found_by, signature, royalty FROM entries",
        )
    }

    private readCount(): number {
        const row = this.countStmt.get() as { n: number } | null
        return Number(row?.n ?? 0)
    }


    // ── Миграция с legacy JSON ───────────────────────────────────────────────

    /**
     * Если БД пуста и рядом лежит `potfile.rocksdb.json`, импортировать все
     * валидные записи в одной транзакции и переименовать JSON в
     * `<name>.migrated-<ts>` (НЕ удалять). Повторный запуск ничего не ломает
     * (файл уже переименован; при непустой БД миграция пропускается).
     */
    private migrateLegacyJson(): void {
        if (this.entryCount > 0) {
            if (existsSync(this.legacyJsonPath)) {
                workerLogger.info(
                    `[POTFILE] Legacy JSON найден (${this.legacyJsonPath}), но SQLite не пуста ` +
                        `(${this.entryCount} записей) — миграция пропущена, файл не тронут.`,
                )
            }
            return
        }
        if (!existsSync(this.legacyJsonPath)) return

        let entries: PotfileEntry[]
        try {
            const raw = JSON.parse(readFileSync(this.legacyJsonPath, "utf8")) as {
                entries?: Record<string, unknown>
            }
            if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object") {
                throw new Error("некорректная структура файла (нет объекта entries)")
            }
            entries = []
            for (const value of Object.values(raw.entries)) {
                const entry = sanitizeEntry(value)
                if (entry) entries.push(entry)
            }
        } catch (err) {
            const corrupt = uniqueSidePath(this.legacyJsonPath, "corrupt")
            try {
                renameSync(this.legacyJsonPath, corrupt)
            } catch (renameErr) {
                workerLogger.error(
                    `[POTFILE] Не удалось переименовать повреждённый legacy JSON ${this.legacyJsonPath}:`,
                    renameErr,
                )
            }
            workerLogger.warn(
                `[POTFILE] Legacy JSON повреждён (${err instanceof Error ? err.message : String(err)}). ` +
                    `Сохранён как ${corrupt}; миграция не выполнена, стартую с пустой SQLite.`,
            )
            return
        }

        let imported = 0
        try {
            const tx = this.db.transaction((rows: PotfileEntry[]) => {
                for (const entry of rows) {
                    const result = this.insertStmt.run(
                        entry.hash_mode,
                        entry.hash,
                        entry.password,
                        entry.found_by,
                        entry.signature,
                        entry.royalty_percent,
                        Date.now(),
                    )
                    if (Number(result.changes) > 0) imported++
                }
            })
            tx(entries)
        } catch (err) {
            workerLogger.error(
                `[POTFILE] Ошибка миграции legacy JSON в SQLite (${this.legacyJsonPath}):`,
                err,
            )
            return
        }

        const migrated = uniqueSidePath(this.legacyJsonPath, "migrated")
        try {
            renameSync(this.legacyJsonPath, migrated)
            workerLogger.info(
                `[POTFILE] Миграция legacy JSON → SQLite: импортировано ${imported} записей; ` +
                    `JSON переименован в ${migrated}`,
            )
        } catch (err) {
            workerLogger.warn(
                `[POTFILE] Импортировано ${imported} записей, но переименовать legacy JSON ` +
                    `(${this.legacyJsonPath}) не удалось:`,
                err,
            )
        }
    }


    // ── Нативное .pot-зеркало (append-only) ──────────────────────────────────

    /**
     * Инициализировать зеркало: полная перестройка ТОЛЬКО если файла нет или в
     * нём меньше строк, чем записей в БД (однократно, стримингом через курсор).
     * Иначе файл уже содержит все записи — дальше только append.
     */
    private initMirror(): void {
        const exists = existsSync(this.mirrorPath)
        const lines = exists ? countLinesInFile(this.mirrorPath) : 0
        if (!exists || lines < this.entryCount) {
            this.rebuildMirror(
                !exists
                    ? "файл отсутствует"
                    : `строк ${lines} < записей ${this.entryCount}`,
            )
            return
        }
        this.mirrorLines = lines
        this.mirrorStale = false
        workerLogger.info(
            `[POTFILE] hashcat-зеркало: ${this.mirrorPath} (${lines} строк, append-only)`,
        )
    }

    /** Полная потоковая перестройка зеркала из БД. */
    private rebuildMirror(reason: string): void {
        mkdirSync(dirname(this.mirrorPath), { recursive: true })
        const tmpPath = `${this.mirrorPath}.tmp`
        const fd = openSync(tmpPath, "w")
        let chunk = ""
        let lines = 0
        try {
            for (const row of this.iterateStmt.iterate() as Iterable<EntryRow>) {
                const entry = rowToEntry(row)
                if (this.pendingKeys.has(potfileKey(entry))) continue
                chunk += `${hashcatPotfileLine(entry)}\n`
                lines++
                if (chunk.length >= 1024 * 1024) {
                    writeFileSync(fd, chunk, "utf8")
                    chunk = ""
                }
            }
            if (chunk) writeFileSync(fd, chunk, "utf8")
            fsyncSync(fd)
        } finally {
            closeSync(fd)
        }
        renameSync(tmpPath, this.mirrorPath)
        fsyncDirBestEffort(dirname(this.mirrorPath))
        this.mirrorLines = lines
        this.mirrorStale = false
        workerLogger.info(
            `[POTFILE] hashcat-зеркало пересобрано (${reason}): ${this.mirrorPath} (${lines} строк)`,
        )
    }

    /** Дописать новые строки в зеркало (append-only, без пересборки). */
    private appendMirrorLines(entries: PotfileEntry[]): void {
        if (entries.length === 0) return
        if (!existsSync(this.mirrorPath)) {
            this.rebuildMirror("файл исчез")
            return
        }
        let payload = ""
        for (const entry of entries) payload += `${hashcatPotfileLine(entry)}\n`
        try {
            const fd = openSync(this.mirrorPath, "a")
            try {
                writeFileSync(fd, payload, "utf8")
                fsyncSync(fd)
            } finally {
                closeSync(fd)
            }
            this.mirrorLines += entries.length
            this.mirrorStale = false
        } catch (err) {
            // БД — источник истины; зеркало пересоберём при следующем refresh.
            this.mirrorStale = true
            workerLogger.warn(
                `[POTFILE] Не удалось дописать hashcat-зеркало ${this.mirrorPath}:`,
                err,
            )
        }
    }

    /**
     * Привести hashcat .pot-зеркало в актуальное состояние: сбросить батч,
     * при необходимости (файл отсутствует/ошибка append) пересобрать потоково.
     * Полной пересборки на каждую атаку НЕТ.
     */
    async refreshHashcatMirror(): Promise<void> {
        await this.flush()
        if (this.mirrorStale || !existsSync(this.mirrorPath)) {
            this.rebuildMirror(
                this.mirrorStale ? "ошибка append" : "файл отсутствует",
            )
        }
    }


    // ── Порт PotfileStore ────────────────────────────────────────────────────

    async put(entry: PotfileEntry): Promise<boolean> {
        const normalized = sanitizeEntry(entry)
        if (!normalized) return false
        const key = potfileKey(normalized)
        if (this.pendingKeys.has(key)) return false
        if (this.maxEntries !== null && this.sizeSync() >= this.maxEntries) {
            this.warnLimitOnce()
            return false
        }
        // Дедупликация — PRIMARY KEY: INSERT OR IGNORE внутри транзакции пачки,
        // без отдельного SELECT на каждый put (точечный get остаётся быстрым).
        try {
            if (!this.transactionOpen) {
                this.db.exec("BEGIN")
                this.transactionOpen = true
            }
            const result = this.insertStmt.run(
                normalized.hash_mode,
                normalized.hash,
                normalized.password,
                normalized.found_by,
                normalized.signature,
                normalized.royalty_percent,
                Date.now(),
            )
            if (Number(result.changes) === 0) return false // дедупликация
        } catch (err) {
            workerLogger.error(`[POTFILE] Ошибка вставки в SQLite ${this.dbPath}:`, err)
            this.rollbackTransaction()
            return false
        }

        this.pendingInserts.push(normalized)
        this.pendingKeys.add(key)
        this.markDirty()
        workerLogger.debug(
            `[POTFILE] Добавлена находка ${key} (теперь всего ${this.sizeSync()})`,
        )
        return true
    }

    async has(hash: string, hashMode: number): Promise<boolean> {
        return (await this.get(hash, hashMode)) !== undefined
    }

    async get(hash: string, hashMode: number): Promise<PotfileEntry | undefined> {
        const pending = this.pendingInserts.find(
            (entry) => entry.hash_mode === hashMode && entry.hash === hash,
        )
        if (pending) return pending
        const row = this.selectStmt.get(hashMode, hash) as EntryRow | null
        return row ? rowToEntry(row) : undefined
    }

    async all(): Promise<PotfileEntry[]> {
        const result: PotfileEntry[] = []
        for (const row of this.iterateStmt.iterate() as Iterable<EntryRow>) {
            const entry = rowToEntry(row)
            // Открытая транзакция уже видит свои INSERT'ы — не дублируем pending.
            if (this.pendingKeys.has(potfileKey(entry))) continue
            result.push(entry)
        }
        result.push(...this.pendingInserts)
        return result
    }

    async size(): Promise<number> {
        return this.sizeSync()
    }

    /** Синхронный размер (БД + ещё не сброшенный батч). */
    private sizeSync(): number {
        return this.entryCount + this.pendingInserts.length
    }

    /** Удалить запись (зеркало append-only — строка в .pot останется). */
    async delete(hash: string, hashMode: number): Promise<boolean> {
        const before = this.pendingInserts.length
        this.pendingInserts = this.pendingInserts.filter(
            (entry) => !(entry.hash_mode === hashMode && entry.hash === hash),
        )
        const removedPending = this.pendingInserts.length !== before
        const key = potfileKey({ hash, hash_mode: hashMode })
        if (removedPending) {
            this.pendingKeys.delete(key)
            try {
                this.deleteStmt.run(hashMode, hash)
            } catch {
                // best-effort: строка не попадёт в commit ниже
            }
            return true
        }
        const result = this.deleteStmt.run(hashMode, hash)
        if (Number(result.changes) > 0) {
            this.entryCount = Math.max(0, this.entryCount - 1)
            return true
        }
        return false
    }

    /** Итерация по записям без загрузки всех в память. */
    async *iterate(): AsyncIterable<PotfileEntry> {
        for (const row of this.iterateStmt.iterate() as Iterable<EntryRow>) {
            const entry = rowToEntry(row)
            if (this.pendingKeys.has(potfileKey(entry))) continue
            yield entry
        }
        for (const entry of this.pendingInserts) yield entry
    }

    /**
     * Экспорт в текст `hash:password` (СОВМЕСТИМОСТЬ). Ограничен объёмом
     * `POTFILE_EXPORT_TEXT_MAX_BYTES` (по умолчанию 64 МБ): на большом
     * потфайле бросает понятную ошибку — используйте `exportToFile(path)`,
     * который пишет потоково и не держит всё в памяти.
     */
    async exportHashcatText(): Promise<string> {
        const parts: string[] = []
        let bytes = 0
        const push = (line: string): void => {
            bytes += Buffer.byteLength(line, "utf8") + 1
            if (bytes > this.exportTextMaxBytes) {
                throw new Error(
                    `[POTFILE] exportHashcatText: объём превышает лимит ${this.exportTextMaxBytes} байт ` +
                        `(потфайл слишком большой для строки в памяти). Используйте exportToFile(path) — ` +
                        `стриминговый экспорт без загрузки всего потфайла.`,
                )
            }
            parts.push(line)
        }
        for (const row of this.iterateStmt.iterate() as Iterable<EntryRow>) {
            const entry = rowToEntry(row)
            if (this.pendingKeys.has(potfileKey(entry))) continue
            push(hashcatPotfileLine(entry))
        }
        for (const entry of this.pendingInserts) push(hashcatPotfileLine(entry))
        return parts.length > 0 ? `${parts.join("\n")}\n` : ""
    }

    /**
     * Стриминговый экспорт в файл. Без аргумента — `POTFILE_EXPORT_PATH`.
     * @returns путь или null, если выгрузка не включена.
     */
    async exportToFile(path?: string): Promise<string | null> {
        const target = path ?? this.exportPath
        if (!target) return null
        if (this.isDatabasePath(target)) {
            workerLogger.warn(
                `[POTFILE] Выгрузка в ${target} отклонена: это файл SQLite-БД`,
            )
            return null
        }
        await this.flush()
        this.exportStreaming(target)
        return target
    }

    private isDatabasePath(target: string): boolean {
        const candidate = target.trim()
        return (
            candidate === this.dbPath ||
            candidate === `${this.dbPath}-wal` ||
            candidate === `${this.dbPath}-shm`
        )
    }


    // ── Сброс батча, экспорт, закрытие ───────────────────────────────────────

    /** Принудительный сброс накопленного батча (перед атакой/на shutdown). */
    async flush(): Promise<void> {
        this.flushSync()
    }

    /** Закрыть: сбросить батч, выгрузить бэкап, checkpoint WAL, закрыть БД. */
    async close(): Promise<void> {
        this.closed = true
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (this.dirty) this.flushSync()
        if (this.exportPath && this.sizeSync() > 0) this.maybeExport()
        // Освобождаем prepared statements: иначе checkpoint видит «table is locked».
        for (const stmt of [
            this.selectStmt,
            this.insertStmt,
            this.deleteStmt,
            this.countStmt,
            this.iterateStmt,
        ]) {
            try {
                ;(stmt as { finalize?: () => void }).finalize?.()
            } catch {
                // statement уже финализирован
            }
        }
        try {
            this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        } catch (err) {
            workerLogger.debug(`[POTFILE] wal_checkpoint при close не выполнен: ${String(err)}`)
        }
        try {
            this.db.close()
        } catch (err) {
            workerLogger.warn(`[POTFILE] Ошибка закрытия SQLite: ${String(err)}`)
        }
    }

    /** Уплотнение: для SQLite дубли исключены PRIMARY KEY, операция идемпотентна. */
    async compact(): Promise<PotfileCompactResult> {
        const before = this.sizeSync()
        const unique = new Map<string, PotfileEntry>()
        for (const entry of this.pendingInserts) {
            const key = potfileKey(entry)
            if (!unique.has(key)) unique.set(key, entry)
        }
        this.pendingInserts = [...unique.values()]
        this.pendingKeys = new Set(unique.keys())
        return { before, after: this.sizeSync(), removed: before - this.sizeSync() }
    }

    /** Пометить «грязным» и запланировать/выполнить сброс батча. */
    private markDirty(): void {
        this.dirty = true
        if (this.flushThreshold > 0 && this.pendingInserts.length >= this.flushThreshold) {
            this.flushSync()
            return
        }
        this.scheduleFlush()
    }

    private scheduleFlush(): void {
        if (this.flushTimer || this.closed) return
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            this.flushSync()
        }, this.flushIntervalMs)
        if (typeof (this.flushTimer as { unref?: () => void }).unref === "function") {
            (this.flushTimer as { unref: () => void }).unref()
        }
    }


    /** Откатить открытую транзакцию и потерять непринятый батч. */
    private rollbackTransaction(): void {
        if (this.transactionOpen) {
            try {
                this.db.exec("ROLLBACK")
            } catch {
                // соединение уже могло закрыть транзакцию само
            }
            this.transactionOpen = false
        }
        this.pendingInserts = []
        this.pendingKeys.clear()
        this.dirty = false
    }

    /** Одна транзакция на пачку + append новых строк в .pot-зеркало. */
    private flushSync(): void {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (!this.dirty) {
            if (this.mirrorStale) this.rebuildMirror("ошибка append")
            return
        }
        if (!this.transactionOpen) {
            this.dirty = false
            return
        }
        const inserted = this.pendingInserts
        try {
            // ОДНА транзакция на пачку: все INSERT'ы выше копились в ней.
            this.db.exec("COMMIT")
            this.transactionOpen = false
        } catch (err) {
            workerLogger.error(`[POTFILE] Ошибка COMMIT SQLite-потфайла ${this.dbPath}:`, err)
            this.rollbackTransaction()
            return
        }
        // База — источник истины: pending очищаем только после успешного commit.
        this.pendingInserts = []
        this.pendingKeys.clear()
        this.dirty = false
        this.flushes++
        this.entryCount += inserted.length
        this.appendMirrorLines(inserted)
        this.maybeExport()
    }

    /** Потоковая запись hashcat-текста в файл (tmp + fsync + rename). */
    private exportStreaming(target: string): void {
        mkdirSync(dirname(target), { recursive: true })
        const tmpPath = `${target}.tmp`
        const fd = openSync(tmpPath, "w")
        let chunk = ""
        try {
            for (const row of this.iterateStmt.iterate() as Iterable<EntryRow>) {
                const entry = rowToEntry(row)
                if (this.pendingKeys.has(potfileKey(entry))) continue
                chunk += `${hashcatPotfileLine(entry)}\n`
                if (chunk.length >= 1024 * 1024) {
                    writeFileSync(fd, chunk, "utf8")
                    chunk = ""
                }
            }
            for (const entry of this.pendingInserts) {
                chunk += `${hashcatPotfileLine(entry)}\n`
            }
            if (chunk) writeFileSync(fd, chunk, "utf8")
            fsyncSync(fd)
        } finally {
            closeSync(fd)
        }
        renameSync(tmpPath, target)
        fsyncDirBestEffort(dirname(target))
    }

    /** Авто-выгрузка `POTFILE_EXPORT_PATH` (best-effort, только при наличии записей). */
    private maybeExport(): void {
        if (!this.exportPath) return
        if (this.isDatabasePath(this.exportPath)) {
            workerLogger.warn(
                `[POTFILE] POTFILE_EXPORT_PATH=${this.exportPath} указывает на файл БД — выгрузка отключена`,
            )
            return
        }
        if (this.sizeSync() === 0) return
        try {
            this.exportStreaming(this.exportPath)
            workerLogger.info(
                `[POTFILE] Выгрузка hashcat-текста: ${this.exportPath} (${this.sizeSync()} записей)`,
            )
        } catch (err) {
            workerLogger.warn(
                `[POTFILE] Не удалось выгрузить hashcat-текст в ${this.exportPath}:`,
                err,
            )
        }
    }

    /** Предупредить о лимите не чаще раза в минуту. */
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

