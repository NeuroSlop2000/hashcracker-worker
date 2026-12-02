#!/usr/bin/env bun
// scripts/potfile-bench.ts
//
// ── НАГРУЗОЧНЫЙ БЕНЧМАРК ПОТФАЙЛА ──
// Замеряет связку «SQLite-потфайл воркера + релей на Postgres» после перехода
// локального хранилища воркера на `bun:sqlite`:
//
//   • Воркер (реальный `SqlitePotfileStore`, временный файл):
//       - вставка 100k / 1M записей (шт/с), с дефолтной батчевой записью;
//       - точечный get(hash, hash_mode) — p50/p95;
//       - размер `potfile.db` (+ -wal) на 1M записей;
//       - RSS процесса после вставки;
//       - полная потоковая перестройка hashcat .pot-зеркала на 1M записей;
//       - поведение POTFILE_FLUSH_THRESHOLD / POTFILE_FLUSH_INTERVAL_MS.
//
//   • Сервер (Postgres): прод-адаптер `PostgresPotfileRelay` (схема
//     `potfile.entries`, advisory-lock, publish 500) фильтрует дельту по шардам
//     в SQL (`shard = ANY(...)`) и поддерживает LIMIT. Скрипт его НЕ трогает и не
//     пишет в прод-схему: он моделирует ту же SQL-схему релея в отдельной схеме
//     `potfile_bench` (таблицы `*_bench`) и меряет операции адаптера:
//       - publish пачками (100k), accepted, времени;
//       - getDelta(since) для курсора в начале/середине/конце — p50/p95;
//       - getDelta с SQL-фильтром по 43 шардам (6 воркеров × 256 шардов) —
//         реальный путь SyncPotfileUseCase (фильтр в SQL, не в JS);
//       - размер таблицы+индексов (pg_total_relation_size);
//       - точечный SELECT по PK (hash_mode, hash).
//     Прод-данные не трогаются: всё живёт в схеме `potfile_bench`, которая
//     удаляется в начале и (по умолчанию) в конце прогона (`--keep` оставить).
//
//   • Сценарий «6 воркеров»: 6 параллельных публикаций по 10k записей с
//     намеренным пересечением 500 ключей; проверяются отсутствие дублей,
//     целостность sequence (нет дублей seq, дельта не теряет записи).
//
// ── ПАМЯТЬ ──
// Данные синтетические и детерминированные (seed-функции от индекса),
// генерируются потоком пачками; 1M объектов в RAM не держатся. Дельта
// читается курсором postgres.js (`cursor(1000)`) и сразу отбрасывается.
//
// ── ПОРОГИ ПРОВАЛА (exit code != 0) ──
//   1. вставка 1M записей в SQLite > 60 с;
//   2. getDelta на 1M в Postgres p95 > 200 мс для производственных сценариев:
//      SQL-фильтр по 43 шардам (начало/середина/конец) и steady-state курсор
//      (since = конец). Полная несфильтрованная выдача с начала/середины —
//      это bulk-перенос всей таблицы; она измеряется и печатается, но в
//      порог не входит (см. выводы в docs/potfile-bench.md).
//
// ── ЗАПУСК ──
//   bun run scripts/potfile-bench.ts --size=100000      # быстрый режим
//   DATABASE_URL=postgres://user:pass@host:5432/db \
//     bun run scripts/potfile-bench.ts                  # полный прогон (1M)
//   bun run scripts/potfile-bench.ts --help
//
// Postgres-часть SKIP с понятным сообщением, если DATABASE_URL /
// POTFILE_DATABASE_URL не задан/недоступен. SQLite-часть выполняется всегда.

import { Database } from "bun:sqlite"
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readSync,
    rmSync,
    statfsSync,
    statSync,
} from "fs"
import { arch, cpus, platform, release, totalmem } from "os"
import { join, dirname } from "path"
import { pathToFileURL } from "url"
import { PotfileEntry } from "../shared/potfile"
import {
    DEFAULT_POTFILE_SHARD_COUNT,
    normalizeWorkerIds,
    shardIndex,
    shardsOwnedBy,
} from "../shared/potfileShard"

// Бенчмарк печатает 100k/1M put-ов: debug-лог на каждую запись исказил бы
// замер и залил вывод. Уважаем явно заданные LOG_LEVEL/LOG_FORMAT.
process.env.LOG_LEVEL = process.env.LOG_LEVEL || "warn"
process.env.LOG_FORMAT = process.env.LOG_FORMAT || "pretty"

// Динамический импорт: shared/logger читает LOG_LEVEL при инициализации,
// поэтому env нужно выставить до загрузки SqlitePotfileStore (он импортирует логгер).
const { SqlitePotfileStore } = await import(
    "../client/adapters/driven/potfile/SqlitePotfileStore"
)

// ── Константы нагрузки ───────────────────────────────────────────────────────

/** hash_mode синтетических записей (MD5 — короткий hex-хеш). */
const HASH_MODE = 0
/** Размер основного «промышленного» прогона. */
const DEFAULT_SIZE = 1_000_000
/** Сколько записей публикует publish-замер (как POTFILE_SYNC_MAX_RECORDS × 100). */
const PUBLISH_SIZE = 100_000
/** Размер пачки publish: соответствует лимиту potfile-sync (1000 записей). */
const DEFAULT_BATCH = 1_000
/** Размер пачки для долива таблицы до 1M (вне замера publish). */
const FILL_BATCH = 5_000
/** Шардов по умолчанию — как в проде. */
const SHARDS = DEFAULT_POTFILE_SHARD_COUNT
/** Сколько воркеров в сценарии «6 воркеров». */
const WORKER_SCENARIO_WORKERS = 6
/** Сколько записей публикует каждый воркер в сценарии. */
const WORKER_SCENARIO_SIZE = 10_000
/** Сколько общих ключей намеренно пересекается у всех 6 воркеров. */
const WORKER_SCENARIO_SHARED = 500
/** Порог провала: вставка 1M в SQLite. */
const SQLITE_INSERT_LIMIT_MS = 60_000
/** Порог провала: p95 getDelta на 1M в Postgres. */
const PG_DELTA_P95_LIMIT_MS = 200
/** Схема/таблицы бенчмарка в Postgres (не пересекается с прод-схемами). */
const PG_SCHEMA = "potfile_bench"
const PG_TABLE = `${PG_SCHEMA}.entries_bench`
const PG_WORKERS_TABLE = `${PG_SCHEMA}.workers_scenario_bench`
/** 6 воркеров сценария в каноническом (отсортированном) виде. */
const SCENARIO_WORKERS = normalizeWorkerIds(
    Array.from({ length: WORKER_SCENARIO_WORKERS }, (_, i) => `bench-worker-${i + 1}`),
)

// ── CLI ──────────────────────────────────────────────────────────────────────

interface Options {
    size: number
    batch: number
    runs: number
    pgMax: number
    pgUrl: string | null
    noPg: boolean
    keep: boolean
    jsonPath: string | null
    help: boolean
}

function parsePositiveInt(raw: string | undefined, fallback: number, label: string): number {
    if (raw === undefined) return fallback
    const value = Number(raw)
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${label}: ожидается положительное число, получено "${raw}"`)
    }
    return Math.floor(value)
}

function parseArgs(argv: string[]): Options {
    const options: Options = {
        size: DEFAULT_SIZE,
        batch: DEFAULT_BATCH,
        runs: 5,
        pgMax: 8,
        pgUrl: null,
        noPg: false,
        keep: false,
        jsonPath: null,
        help: false,
    }
    for (const arg of argv) {
        if (arg === "--help" || arg === "-h") {
            options.help = true
            continue
        }
        if (arg === "--no-pg") {
            options.noPg = true
            continue
        }
        if (arg === "--keep") {
            options.keep = true
            continue
        }
        // Не split("=", 2): значение может само содержать "=" (URL, query, токен).
        const equals = arg.indexOf("=")
        const rawKey = equals < 0 ? arg : arg.slice(0, equals)
        const rawValue = equals < 0 ? undefined : arg.slice(equals + 1)
        switch (rawKey) {
            case "--size":
                options.size = parsePositiveInt(rawValue, options.size, "--size")
                break
            case "--batch":
                options.batch = parsePositiveInt(rawValue, options.batch, "--batch")
                break
            case "--runs":
                options.runs = parsePositiveInt(rawValue, options.runs, "--runs")
                break
            case "--pg-max":
                options.pgMax = parsePositiveInt(rawValue, options.pgMax, "--pg-max")
                break
            case "--pg-url":
                if (!rawValue) throw new Error("--pg-url: требуется URL")
                options.pgUrl = rawValue
                break
            case "--json":
                options.jsonPath = rawValue || "potfile-bench.json"
                break
            default:
                throw new Error(`Неизвестный аргумент: ${arg} (см. --help)`)
        }
    }
    return options
}

function printHelp(): void {
    console.log(`Нагрузочный бенчмарк потфайла (SQLite воркер + Postgres релей).

Использование:
  bun run scripts/potfile-bench.ts [опции]

Опции:
  --size=N        всего записей (по умолчанию ${DEFAULT_SIZE}; быстрый режим 100000)
  --batch=N       размер пачки publish (по умолчанию ${DEFAULT_BATCH})
  --runs=N        повторов для p50/p95 (по умолчанию 5)
  --pg-max=N      размер пула соединений Postgres (по умолчанию 8)
  --pg-url=URL    URL Postgres (приоритет: --pg-url → POTFILE_DATABASE_URL → DATABASE_URL)
  --no-pg         не запускать Postgres-часть
  --keep          не удалять временные файлы и схему potfile_bench
  --json[=PATH]   сохранить сырые метрики в JSON
  --help, -h      эта справка

Порог провала: 1M вставок в SQLite > ${SQLITE_INSERT_LIMIT_MS / 1000} с или
getDelta на 1M в Postgres p95 > ${PG_DELTA_P95_LIMIT_MS} мс (производственные сценарии).
`)
}

// ── Утилиты вывода/метрик ────────────────────────────────────────────────────

const nowMs = (): number => performance.now()

/** p-квантиль (nearest-rank) по массиву значений; пустой массив → NaN. */
function percentile(values: number[], p: number): number {
    if (values.length === 0) return Number.NaN
    const sorted = [...values].sort((a, b) => a - b)
    const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)))
    return sorted[rank - 1]
}

function stats(values: number[]): { p50: number; p95: number; min: number; max: number; avg: number } {
    const total = values.reduce((sum, value) => sum + value, 0)
    return {
        p50: percentile(values, 0.5),
        p95: percentile(values, 0.95),
        min: values.length ? Math.min(...values) : Number.NaN,
        max: values.length ? Math.max(...values) : Number.NaN,
        avg: values.length ? total / values.length : Number.NaN,
    }
}

function fmtMs(ms: number, digits = 1): string {
    if (!Number.isFinite(ms)) return "—"
    if (ms < 1) return `${(ms * 1000).toFixed(0)} мкс`
    return `${ms.toFixed(digits)} мс`
}

function fmtRate(rows: number, ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return "—"
    return `${Math.round(rows / (ms / 1000)).toLocaleString("ru-RU")} шт/с`
}

function fmtMiB(bytes: number): string {
    return `${(bytes / 1024 / 1024).toFixed(1)} МиБ`
}

function fmtGiB(bytes: number): string {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} ГиБ`
}

function sleep(ms: number): Promise<void> {
    return new Promise((done) => setTimeout(done, ms))
}

/** Печать простой ASCII-таблицы. */
function printTable(title: string, headers: string[], rows: string[][]): void {
    const widths = headers.map((header, column) =>
        Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
    )
    const line = (cells: string[]): string =>
        cells.map((cell, column) => cell.padEnd(widths[column])).join("  ")
    console.log(`\n${title}`)
    console.log(line(headers))
    console.log(widths.map((width) => "-".repeat(width)).join("  "))
    const text = rows.map(line).join("\n")
    if (text) console.log(text)
}

// ── Детерминированные синтетические данные ──────────────────────────────────

/** 32-символьный hex-«хеш», уникальный по индексу (первые 8 hex = индекс). */
function benchHash(index: number): string {
    const a = index >>> 0
    const b = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) >>> 0
    const c = Math.imul(b ^ (b >>> 13), 0xc2b2ae35) >>> 0
    return (
        a.toString(16).padStart(8, "0") +
        b.toString(16).padStart(8, "0") +
        c.toString(16).padStart(8, "0") +
        (a ^ b ^ c).toString(16).padStart(8, "0")
    )
}

/**
 * Синтетическая запись потфайла по индексу. Детерминирована: одинаковый
 * индекс → одинаковая запись. Длина подписи (88 символов base64) и found_by
 * соответствуют реальным данным, чтобы размер БД/таблицы был сопоставим.
 */
function benchEntry(index: number, foundBy = "bench-worker-0001"): PotfileEntry {
    const suffix = index.toString(36)
    return {
        hash: benchHash(index),
        password: `pw-${suffix}`,
        hash_mode: HASH_MODE,
        found_by: foundBy,
        signature: `bench-signature-${suffix}`.padEnd(88, "A"),
        royalty_percent: 10,
    }
}

/** Детерминированная «случайная» выборка индексов из 0..total-1. */
function sampleIndex(sample: number, total: number): number {
    return (Math.imul(sample + 1, 7919) + 104729) % total
}

/** Число строк в файле потоково (без загрузки в память). */
function countLinesInFile(path: string): number {
    if (!existsSync(path)) return 0
    const fd = openSync(path, "r")
    try {
        const buffer = Buffer.allocUnsafe(1024 * 1024)
        let lines = 0
        let lastByte = -1
        let total = 0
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

/** Размер файла (0, если файла нет). */
function fileBytes(path: string): number {
    return existsSync(path) ? statSync(path).size : 0
}

// ── Конфигурация машины ─────────────────────────────────────────────────────

interface MachineInfo {
    cpu: string
    cores: number
    ram: string
    os: string
    bun: string
    disk: string
    benchDir: string
}

function diskLine(path: string): string {
    try {
        const result = Bun.spawnSync(["df", "-T", path])
        const lines = result.stdout.toString().trim().split("\n")
        return lines[lines.length - 1] ?? ""
    } catch {
        return ""
    }
}

function machineInfo(benchDir: string): MachineInfo {
    const cpuList = cpus()
    let disk = diskLine(benchDir)
    try {
        const fsStats = statfsSync(benchDir)
        if (!disk) {
            disk = `${fmtGiB(fsStats.bsize * fsStats.blocks)} всего, ${fmtGiB(
                fsStats.bsize * fsStats.bavail,
            )} свободно`
        }
    } catch {
        // df уже дал строку либо диск недоступен
    }
    return {
        cpu: cpuList[0]?.model?.trim() ?? "unknown",
        cores: cpuList.length,
        ram: fmtGiB(totalmem()),
        os: `${platform()} ${release()} ${arch()}`,
        bun: Bun.version,
        disk,
        benchDir,
    }
}

function printMachineInfo(machine: MachineInfo): void {
    console.log("Конфигурация машины:")
    console.log(`  CPU: ${machine.cpu} (${machine.cores} потоков)`)
    console.log(`  RAM: ${machine.ram}`)
    console.log(`  ОС:  ${machine.os}; Bun ${machine.bun}`)
    console.log(`  Диск: ${machine.disk}`)
    console.log(`  Временный каталог: ${machine.benchDir}`)
}

// ── SQLite (воркер) ─────────────────────────────────────────────────────────

interface SqliteMetrics {
    total: number
    insertMs: number
    insertRate: number
    accepted: number
    dedup: number
    sizeAfter: number
    rssMiB: number
    heapUsedMiB: number
    dbBytes: number
    walBytes: number
    mirrorBytes: number
    get: { p50: number; p95: number; samples: number }
    integrityMs: number
    rebuildTotalMs: number
    rebuildMs: number
    mirrorLines: number
}

/** Открыть хранилище с настройками бенчмарка (без таймеров авто-экспорта). */
function openSqlite(dbPath: string, mirrorPath: string, extra: Record<string, unknown> = {}) {
    return new SqlitePotfileStore({
        dbPath,
        mirrorPath,
        legacyJsonPath: join(dirname(dbPath), "no-legacy.json"),
        flushIntervalMs: 60_000,
        flushThreshold: 200,
        exportPath: null,
        ...extra,
    })
}

async function benchSqlite(total: number, baseDir: string): Promise<SqliteMetrics> {
    const dir = join(baseDir, `sqlite-${total}`)
    // Детерминированный старт: не используем файлы прерванного прогона
    // (иначе все put-ы дедуплицируются о старую БД).
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const dbPath = join(dir, "potfile.db")
    const mirrorPath = join(dir, "hashcat.potfile")
    const store = openSqlite(dbPath, mirrorPath)

    console.log(`\n[SQLite] вставка ${total.toLocaleString("ru-RU")} записей...`)
    const started = nowMs()
    let accepted = 0
    for (let i = 0; i < total; i++) {
        if (await store.put(benchEntry(i))) accepted++
        if (total >= 1_000_000 && i > 0 && i % 250_000 === 0) {
            console.log(`  ... ${i.toLocaleString("ru-RU")} (${fmtMs(nowMs() - started)})`)
        }
    }
    await store.flush()
    const insertMs = nowMs() - started
    const sizeAfter = await store.size()
    const memory = process.memoryUsage()

    // Точечный get по (mode, hash): детерминированная выборка.
    const sampleCount = total >= 1_000_000 ? 5_000 : 2_000
    const getDurations: number[] = []
    let missing = 0
    for (let sample = 0; sample < sampleCount; sample++) {
        const index = sampleIndex(sample, total)
        const t0 = nowMs()
        const found = await store.get(benchHash(index), HASH_MODE)
        getDurations.push(nowMs() - t0)
        if (!found) missing++
    }
    if (missing > 0) {
        throw new Error(`SQLite get: потеряно ${missing} записей из ${sampleCount} выборки`)
    }
    const getStats = stats(getDurations)

    await store.close()
    const dbBytes = fileBytes(dbPath)
    const walBytes = fileBytes(`${dbPath}-wal`) + fileBytes(`${dbPath}-shm`)
    const mirrorBytes = fileBytes(mirrorPath)

    // Стоимость PRAGMA integrity_check (выполняется при каждом открытии).
    const integrityStarted = nowMs()
    const raw = new Database(dbPath, { readonly: true })
    let integrityOk = false
    try {
        const rows = raw.query("PRAGMA integrity_check").values() as unknown[][]
        integrityOk = String(rows[0]?.[0] ?? "").toLowerCase() === "ok"
    } finally {
        raw.close()
    }
    const integrityMs = nowMs() - integrityStarted
    if (!integrityOk) throw new Error("SQLite integrity_check != ok после прогона")

    // Полная потоковая перестройка .pot-зеркала (новый экземпляр, файла нет).
    const rebuildMirror = join(dir, "hashcat.rebuild.pot")
    const rebuildStarted = nowMs()
    const reopened = openSqlite(dbPath, rebuildMirror)
    const rebuildTotalMs = nowMs() - rebuildStarted
    const mirrorLines = countLinesInFile(rebuildMirror)
    await reopened.close()

    return {
        total,
        insertMs,
        insertRate: total / (insertMs / 1000),
        accepted,
        dedup: total - accepted,
        sizeAfter,
        rssMiB: memory.rss / 1024 / 1024,
        heapUsedMiB: memory.heapUsed / 1024 / 1024,
        dbBytes,
        walBytes,
        mirrorBytes,
        get: { ...getStats, samples: sampleCount },
        integrityMs,
        rebuildTotalMs,
        rebuildMs: Math.max(0, rebuildTotalMs - integrityMs),
        mirrorLines,
    }
}

interface FlushMetrics {
    thresholdFlushesBefore: number
    thresholdFlushesAfter: number
    thresholdMirrorLines: number
    intervalFlushesBefore: number
    intervalFlushesAfter: number
    intervalWaitMs: number
    throughput: Array<{ threshold: number; ms: number; rate: number }>
}

async function benchFlushSemantics(baseDir: string): Promise<FlushMetrics> {
    const dir = join(baseDir, "flush")
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })

    // A. Порог: 999 записей не сбрасываются, 1000-я — немедленный flush.
    const thresholdStore = openSqlite(join(dir, "threshold.db"), join(dir, "threshold.pot"), {
        flushThreshold: 1_000,
        flushIntervalMs: 600_000,
    })
    for (let i = 0; i < 999; i++) await thresholdStore.put(benchEntry(i))
    const thresholdFlushesBefore = thresholdStore.flushCount
    await thresholdStore.put(benchEntry(999))
    const thresholdFlushesAfter = thresholdStore.flushCount
    const thresholdMirrorLines = countLinesInFile(join(dir, "threshold.pot"))
    await thresholdStore.close()

    // B. Интервал: порог недостижим, сброс происходит таймером.
    const intervalWaitMs = 250
    const intervalStore = openSqlite(join(dir, "interval.db"), join(dir, "interval.pot"), {
        flushThreshold: 1_000_000,
        flushIntervalMs: 50,
    })
    for (let i = 0; i < 10; i++) await intervalStore.put(benchEntry(i))
    const intervalFlushesBefore = intervalStore.flushCount
    await sleep(intervalWaitMs)
    const intervalFlushesAfter = intervalStore.flushCount
    await intervalStore.close()

    // C. Влияние порога на скорость 100k вставок (цена commit/fsync зеркала).
    const throughput: FlushMetrics["throughput"] = []
    for (const threshold of [200, 5_000, 100_000, 1_000_000]) {
        const label = `th-${threshold}`
        const store = openSqlite(join(dir, `${label}.db`), join(dir, `${label}.pot`), {
            flushThreshold: threshold,
            flushIntervalMs: 600_000,
        })
        const started = nowMs()
        for (let i = 0; i < 100_000; i++) await store.put(benchEntry(i))
        await store.flush()
        const ms = nowMs() - started
        throughput.push({ threshold, ms, rate: 100_000 / (ms / 1000) })
        await store.close()
    }

    return {
        thresholdFlushesBefore,
        thresholdFlushesAfter,
        thresholdMirrorLines,
        intervalFlushesBefore,
        intervalFlushesAfter,
        intervalWaitMs,
        throughput,
    }
}

// ── Postgres (серверный релей) ──────────────────────────────────────────────

interface DeltaMetrics {
    label: string
    since: number
    shards: number | null
    rows: number
    runs: number
    p50: number
    p95: number
    next: number
    ordered: boolean
}

interface PgMetrics {
    serverVersion: string
    sharedBuffers: string
    workMem: string
    publish: { rows: number; accepted: number; ms: number; rate: number }
    fill: { rows: number; ms: number }
    size: { totalBytes: number; tableBytes: number; indexBytes: number }
    point: { p50: number; p95: number; samples: number }
    maxSeq: number
    deltas: DeltaMetrics[]
    paged: {
        limit: number
        runs: number
        calls: number
        rows: number
        totalMs: number
        pageP50: number
        pageP95: number
        ordered: boolean
    }
    workerScenario: {
        workers: number
        perWorker: number
        accepted: number
        ms: number
        rows: number
        uniqueKeys: number
        duplicateKeys: number
        duplicateSeqs: number
        maxSeq: number
        sequenceGaps: number
        deltaRows: number
        deltaNext: number
        deltaAfterNextRows: number
        ordered: boolean
        keysLost: number
        deadlockRetries: number
    }
}

interface PgOutcome {
    skipped: boolean
    reason?: string
    metrics?: PgMetrics
}

/** Ленивая загрузка postgres.js из server/node_modules (у scripts нет своих зависимостей). */
async function loadPostgres(): Promise<(url: string, options?: Record<string, unknown>) => any> {
    const serverDir = join(process.cwd(), "server")
    const resolved = Bun.resolveSync("postgres", serverDir)
    const module = (await import(pathToFileURL(resolved).href)) as { default: any }
    return module.default
}

function createTableSql(table: string): string {
    const constraint = `${table.replace(/[^a-z0-9_]/gi, "_")}_key_uniq`
    return `CREATE TABLE ${table} (
        seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        hash_mode integer NOT NULL,
        hash text NOT NULL,
        password text NOT NULL,
        found_by text NOT NULL,
        signature text NOT NULL,
        royalty integer NOT NULL DEFAULT 10,
        shard smallint NOT NULL,
        created_at bigint NOT NULL,
        CONSTRAINT ${constraint} UNIQUE (hash_mode, hash)
    )`
}

function createIndexSql(table: string): string {
    const index = `${table.replace(/[^a-z0-9_]/gi, "_")}_shard_seq_idx`
    return `CREATE INDEX ${index} ON ${table} (shard, seq)`
}

const PUBLISH_SQL = (table: string): string =>
    `INSERT INTO ${table} ` +
    `(hash_mode, hash, password, found_by, signature, royalty, shard, created_at) ` +
    `SELECT * FROM unnest(` +
    `$1::int4[], $2::text[], $3::text[], $4::text[], $5::text[], ` +
    `$6::int4[], $7::int2[], $8::int8[]) ` +
    `ON CONFLICT (hash_mode, hash) DO NOTHING RETURNING seq`

/**
 * Ретраи publish на deadlock (SQLSTATE 40P01).
 *
 * Конкурентные `INSERT ... ON CONFLICT DO NOTHING` с пересекающимися ключами
 * могут взаимно ждать speculative insertion друг друга. Это НЕ потеря данных:
 * транзакция откатывается целиком, и пачку нужно повторить. Production-адаптер
 * Postgres-релея обязан делать то же самое (см. docs/potfile-bench.md).
 */
const PUBLISH_DEADLOCK_RETRIES = 8
let publishDeadlockRetries = 0

/** Публикация пачки (аналог relay.publish): accepted = число принятых строк. */
async function publishRows(pg: any, table: string, rows: PotfileEntry[]): Promise<number> {
    if (rows.length === 0) return 0
    const modes: number[] = []
    const hashes: string[] = []
    const passwords: string[] = []
    const foundBy: string[] = []
    const signatures: string[] = []
    const royalties: number[] = []
    const shards: number[] = []
    const createdAt: number[] = []
    const stamp = Date.now()
    for (const row of rows) {
        modes.push(row.hash_mode)
        hashes.push(row.hash)
        passwords.push(row.password)
        foundBy.push(row.found_by)
        signatures.push(row.signature)
        royalties.push(row.royalty_percent)
        shards.push(shardIndex(row.hash_mode, row.hash, SHARDS))
        createdAt.push(stamp)
    }
    let lastError: unknown = null
    for (let attempt = 0; attempt < PUBLISH_DEADLOCK_RETRIES; attempt++) {
        try {
            const inserted = await pg.unsafe(PUBLISH_SQL(table), [
                modes,
                hashes,
                passwords,
                foundBy,
                signatures,
                royalties,
                shards,
                createdAt,
            ])
            return inserted.length
        } catch (err) {
            const code = (err as { code?: string } | null)?.code
            if (code !== "40P01") throw err
            publishDeadlockRetries++
            lastError = err
            // Небольшой разброс, чтобы потоки не столкнулись тем же порядком.
            await sleep(5 + attempt * 10 + (rows.length % 7))
        }
    }
    throw new Error(
        `publish: deadlock не разрешился за ${PUBLISH_DEADLOCK_RETRIES} попыток: ` +
            `${lastError instanceof Error ? lastError.message : String(lastError)}`,
    )
}

/** Дельта по курсору. Возвращает только агрегаты — записи не накапливаются. */
async function scanDelta(
    pg: any,
    table: string,
    since: number,
    shards: number[] | null,
    collectKeys = false,
): Promise<{
    ms: number
    rows: number
    next: number
    ordered: boolean
    duplicateSeqs: number
    keys: Set<string> | null
}> {
    const started = nowMs()
    const maxRows = await pg.unsafe(
        `SELECT COALESCE(MAX(seq), 0)::bigint AS next FROM ${table}`,
    )
    const next = Number(maxRows[0]?.next ?? 0)
    const params: unknown[] = [since, next]
    let query =
        `SELECT seq, hash_mode, hash, password, found_by, signature, royalty ` +
        `FROM ${table} WHERE seq > $1 AND seq <= $2`
    if (shards) {
        query += ` AND shard = ANY($3::int4[])`
        params.push(shards)
    }
    query += ` ORDER BY seq`

    let rows = 0
    let lastSeq = -1
    let ordered = true
    let duplicateSeqs = 0
    const keys = collectKeys ? new Set<string>() : null
    for await (const chunk of pg.unsafe(query, params).cursor(1_000)) {
        for (const row of chunk) {
            rows++
            const seq = Number(row.seq)
            if (seq <= lastSeq) ordered = false
            if (seq === lastSeq) duplicateSeqs++
            lastSeq = seq
            keys?.add(`${row.hash_mode}:${row.hash}`)
        }
    }
    return {
        ms: nowMs() - started,
        rows,
        next,
        ordered,
        duplicateSeqs,
        keys,
    }
}

/**
 * Полная синхронизация страницами по `limit` записей: эмулирует рекомендацию
 * «getDelta с ограничением размера пачки». Возвращает p50/p95 ОДНОГО вызова
 * (страницы), суммарное время и число вызовов.
 */
async function measurePagedSync(
    pg: any,
    table: string,
    shards: number[] | null,
    limit: number,
    runs: number,
): Promise<{
    limit: number
    runs: number
    calls: number
    rows: number
    totalMs: number
    pageP50: number
    pageP95: number
    ordered: boolean
}> {
    let calls = 0
    let rows = 0
    let totalMs = 0
    let ordered = true
    const pageDurations: number[] = []
    for (let run = 0; run < runs; run++) {
        let since = 0
        calls = 0
        rows = 0
        totalMs = 0
        let guard = 0
        while (guard++ < 10_000) {
            const started = nowMs()
            const params: unknown[] = [since, limit]
            let query =
                `SELECT seq, hash_mode, hash, password, found_by, signature, royalty ` +
                `FROM ${table} WHERE seq > $1`
            if (shards) {
                query += ` AND shard = ANY($3::int4[])`
                params.push(shards)
            }
            query += ` ORDER BY seq LIMIT $2`
            let pageRows = 0
            let lastSeq = since
            for await (const chunk of pg.unsafe(query, params).cursor(1_000)) {
                for (const row of chunk) {
                    pageRows++
                    const seq = Number(row.seq)
                    if (seq <= lastSeq) ordered = false
                    lastSeq = seq
                }
            }
            const elapsed = nowMs() - started
            pageDurations.push(elapsed)
            totalMs += elapsed
            calls++
            rows += pageRows
            since = lastSeq
            if (pageRows < limit) break
        }
    }
    const s = stats(pageDurations)
    return {
        limit,
        runs,
        calls,
        rows,
        totalMs: totalMs / runs,
        pageP50: s.p50,
        pageP95: s.p95,
        ordered,
    }
}

async function measureDelta(
    pg: any,
    table: string,
    label: string,
    since: number,
    shards: number[] | null,
    runs: number,
): Promise<DeltaMetrics> {
    const durations: number[] = []
    let rows = 0
    let next = 0
    let ordered = true
    for (let run = 0; run < runs; run++) {
        const result = await scanDelta(pg, table, since, shards)
        durations.push(result.ms)
        rows = result.rows
        next = result.next
        ordered = ordered && result.ordered
    }
    const s = stats(durations)
    return {
        label,
        since,
        shards: shards ? shards.length : null,
        rows,
        runs,
        p50: s.p50,
        p95: s.p95,
        next,
        ordered,
    }
}

async function benchPostgres(options: Options): Promise<PgOutcome> {
    publishDeadlockRetries = 0
    const url =
        options.pgUrl ??
        process.env.POTFILE_DATABASE_URL ??
        process.env.DATABASE_URL ??
        null
    if (options.noPg) {
        return { skipped: true, reason: "Postgres-часть отключена флагом --no-pg" }
    }
    if (!url) {
        return {
            skipped: true,
            reason:
                "DATABASE_URL / POTFILE_DATABASE_URL не задан — Postgres-часть пропущена " +
                "(SQLite-часть выполнена)",
        }
    }

    let postgresFactory: (url: string, options?: Record<string, unknown>) => any
    try {
        postgresFactory = await loadPostgres()
    } catch (err) {
        return {
            skipped: true,
            reason: `не удалось загрузить postgres.js из server/node_modules: ${
                err instanceof Error ? err.message : String(err)
            }`,
        }
    }

    const pg = postgresFactory(url, {
        max: options.pgMax,
        idle_timeout: 30,
        connect_timeout: 15,
        onnotice: () => {},
    })

    try {
        await pg.unsafe("SELECT 1")
    } catch (err) {
        try {
            await pg.end({ timeout: 5 })
        } catch {
            // соединение могло не открыться
        }
        return {
            skipped: true,
            reason: `Postgres недоступен (${err instanceof Error ? err.message : String(err)}); ` +
                "SQLite-часть выполнена",
        }
    }

    try {
        const info = await pg.unsafe(
            "SELECT version() AS version, current_setting('shared_buffers') AS shared_buffers, " +
                "current_setting('work_mem') AS work_mem",
        )
        const serverVersion = String(info[0]?.version ?? "unknown")
        const sharedBuffers = String(info[0]?.shared_buffers ?? "?")
        const workMem = String(info[0]?.work_mem ?? "?")
        console.log(`\n[Postgres] ${serverVersion}`)
        console.log(`  shared_buffers=${sharedBuffers}, work_mem=${workMem}, pool=${options.pgMax}`)

        // Отдельная схема; прод-схемы (public/identity/payment) не трогаем.
        await pg.unsafe(`DROP SCHEMA IF EXISTS ${PG_SCHEMA} CASCADE`)
        await pg.unsafe(`CREATE SCHEMA ${PG_SCHEMA}`)
        await pg.unsafe(createTableSql(PG_TABLE))
        await pg.unsafe(createIndexSql(PG_TABLE))
        await pg.unsafe(createTableSql(PG_WORKERS_TABLE))
        await pg.unsafe(createIndexSql(PG_WORKERS_TABLE))

        // ── publish 100k пачками ────────────────────────────────────────────
        const publishCount = Math.min(options.size, PUBLISH_SIZE)
        const batchSize = Math.min(options.batch, publishCount)
        let accepted = 0
        const publishStarted = nowMs()
        for (let offset = 0; offset < publishCount; offset += batchSize) {
            const count = Math.min(batchSize, publishCount - offset)
            const rows: PotfileEntry[] = []
            for (let i = 0; i < count; i++) rows.push(benchEntry(offset + i))
            accepted += await publishRows(pg, PG_TABLE, rows)
        }
        const publishMs = nowMs() - publishStarted

        const countRows = await pg.unsafe(`SELECT count(*)::int AS n FROM ${PG_TABLE}`)
        const tableCount = Number(countRows[0]?.n ?? 0)
        if (tableCount !== publishCount) {
            throw new Error(
                `Postgres publish: в таблице ${tableCount} строк вместо ${publishCount}`,
            )
        }
        if (accepted !== publishCount) {
            throw new Error(
                `Postgres publish: accepted=${accepted}, ожидалось ${publishCount} (дубли?)`,
            )
        }

        // ── Долив до целевого размера (вне замера publish) ──────────────────
        const fillStarted = nowMs()
        let filled = 0
        for (let offset = publishCount; offset < options.size; offset += FILL_BATCH) {
            const count = Math.min(FILL_BATCH, options.size - offset)
            const rows: PotfileEntry[] = []
            for (let i = 0; i < count; i++) rows.push(benchEntry(offset + i))
            const inserted = await publishRows(pg, PG_TABLE, rows)
            filled += inserted
            if (inserted !== count) {
                throw new Error(`Postgres fill: принято ${inserted} из ${count}`)
            }
        }
        const fillMs = nowMs() - fillStarted
        await pg.unsafe(`ANALYZE ${PG_TABLE}`)

        const totalRows = publishCount + filled
        const sizeRows = await pg.unsafe(
            `SELECT pg_total_relation_size($1)::bigint AS total, ` +
                `pg_relation_size($1)::bigint AS heap, ` +
                `pg_indexes_size($1)::bigint AS idx`,
            [PG_TABLE],
        )
        const relationSize = {
            totalBytes: Number(sizeRows[0]?.total ?? 0),
            tableBytes: Number(sizeRows[0]?.heap ?? 0),
            indexBytes: Number(sizeRows[0]?.idx ?? 0),
        }

        // ── Точечный SELECT по PK (hash_mode, hash) ─────────────────────────
        const pointSamples = 2_000
        const pointDurations: number[] = []
        for (let sample = 0; sample < pointSamples; sample++) {
            const hash = benchHash(sampleIndex(sample, totalRows))
            const t0 = nowMs()
            const found = await pg.unsafe(
                `SELECT password FROM ${PG_TABLE} WHERE hash_mode = $1 AND hash = $2`,
                [HASH_MODE, hash],
            )
            pointDurations.push(nowMs() - t0)
            if (found.length !== 1) throw new Error(`Postgres точечный SELECT: не найдено ${hash}`)
        }
        const pointStats = stats(pointDurations)

        const maxSeqRows = await pg.unsafe(
            `SELECT COALESCE(MAX(seq), 0)::bigint AS next FROM ${PG_TABLE}`,
        )
        const maxSeq = Number(maxSeqRows[0]?.next ?? 0)
        const bulkRuns = Math.min(options.runs, totalRows >= 500_000 ? 3 : options.runs)
        const shardList = shardsOwnedBy(SCENARIO_WORKERS[0], SCENARIO_WORKERS, SHARDS)

        const deltas: DeltaMetrics[] = []
        deltas.push(
            await measureDelta(pg, PG_TABLE, "plain since=0 (начало)", 0, null, bulkRuns),
        )
        deltas.push(
            await measureDelta(
                pg,
                PG_TABLE,
                "plain since=середина",
                Math.floor(totalRows / 2),
                null,
                bulkRuns,
            ),
        )
        deltas.push(
            await measureDelta(pg, PG_TABLE, "plain since=конец", maxSeq, null, options.runs),
        )
        deltas.push(
            await measureDelta(
                pg,
                PG_TABLE,
                `43 шарда since=0 (начало)`,
                0,
                shardList,
                bulkRuns,
            ),
        )
        deltas.push(
            await measureDelta(
                pg,
                PG_TABLE,
                "43 шарда since=середина",
                Math.floor(totalRows / 2),
                shardList,
                bulkRuns,
            ),
        )
        deltas.push(
            await measureDelta(
                pg,
                PG_TABLE,
                "43 шарда since=конец",
                maxSeq,
                shardList,
                options.runs,
            ),
        )

        // Рекомендация: страничная выдача getDelta (полный cold-sync шардов).
        const paged = await measurePagedSync(pg, PG_TABLE, shardList, 10_000, bulkRuns)

        // ── Сценарий «6 воркеров»: 6 параллельных публикаций по 10k ────────
        console.log(
            `\n[Postgres] сценарий 6 воркеров: ${WORKER_SCENARIO_WORKERS} × ` +
                `${WORKER_SCENARIO_SIZE.toLocaleString("ru-RU")} записей...`,
        )
        const scenarioStarted = nowMs()
        const perWorkerAccepted = await Promise.all(
            SCENARIO_WORKERS.map(async (foundBy, workerIndex) => {
                let workerAccepted = 0
                const batches = WORKER_SCENARIO_SIZE / 1_000
                for (let batch = 0; batch < batches; batch++) {
                    const rows: PotfileEntry[] = []
                    for (let j = 0; j < 1_000; j++) {
                        const position = batch * 1_000 + j
                        // Первые 500 ключей — общие у всех воркеров (дубли);
                        // остальные — уникальный диапазон воркера.
                        const index =
                            position < WORKER_SCENARIO_SHARED
                                ? position
                                : workerIndex * WORKER_SCENARIO_SIZE + position
                        rows.push(benchEntry(index, foundBy))
                    }
                    workerAccepted += await publishRows(pg, PG_WORKERS_TABLE, rows)
                }
                return workerAccepted
            }),
        )
        const scenarioMs = nowMs() - scenarioStarted
        const scenarioAccepted = perWorkerAccepted.reduce((sum, value) => sum + value, 0)

        const scenarioStats = await pg.unsafe(
            `SELECT count(*)::int AS n, count(DISTINCT (hash_mode, hash))::int AS uniq, ` +
                `count(seq)::int AS seqs, count(DISTINCT seq)::int AS uniq_seq, ` +
                `COALESCE(MAX(seq), 0)::bigint AS max_seq FROM ${PG_WORKERS_TABLE}`,
        )
        const scenarioRows = Number(scenarioStats[0]?.n ?? 0)
        const uniqueKeys = Number(scenarioStats[0]?.uniq ?? 0)
        const duplicateKeys = scenarioRows - uniqueKeys
        const duplicateSeqs = Number(scenarioStats[0]?.seqs ?? 0) - Number(scenarioStats[0]?.uniq_seq ?? 0)
        const scenarioMaxSeq = Number(scenarioStats[0]?.max_seq ?? 0)

        const scenarioDelta = await scanDelta(pg, PG_WORKERS_TABLE, 0, null, true)
        const scenarioDeltaAfter = await scanDelta(pg, PG_WORKERS_TABLE, scenarioDelta.next, null)
        const keysLost = scenarioDelta.keys
            ? Math.max(0, scenarioRows - scenarioDelta.keys.size)
            : -1

        const metrics: PgMetrics = {
            serverVersion,
            sharedBuffers,
            workMem,
            publish: {
                rows: publishCount,
                accepted,
                ms: publishMs,
                rate: publishCount / (publishMs / 1000),
            },
            fill: { rows: filled, ms: fillMs },
            size: relationSize,
            point: { p50: pointStats.p50, p95: pointStats.p95, samples: pointSamples },
            maxSeq,
            deltas,
            paged,
            workerScenario: {
                workers: WORKER_SCENARIO_WORKERS,
                perWorker: WORKER_SCENARIO_SIZE,
                accepted: scenarioAccepted,
                ms: scenarioMs,
                rows: scenarioRows,
                uniqueKeys,
                duplicateKeys,
                duplicateSeqs,
                maxSeq: scenarioMaxSeq,
                sequenceGaps: Math.max(0, scenarioMaxSeq - scenarioRows),
                deltaRows: scenarioDelta.rows,
                deltaNext: scenarioDelta.next,
                deltaAfterNextRows: scenarioDeltaAfter.rows,
                ordered: scenarioDelta.ordered,
                keysLost,
                deadlockRetries: publishDeadlockRetries,
            },
        }

        if (!options.keep) {
            await pg.unsafe(`DROP SCHEMA IF EXISTS ${PG_SCHEMA} CASCADE`)
        }
        return { skipped: false, metrics }
    } catch (err) {
        if (!options.keep) {
            try {
                await pg.unsafe(`DROP SCHEMA IF EXISTS ${PG_SCHEMA} CASCADE`)
            } catch {
                // схему могло не быть
            }
        }
        throw err
    } finally {
        await pg.end({ timeout: 5 })
    }
}

// ── Отчёт и проверки ────────────────────────────────────────────────────────

function printSqliteReport(metrics: SqliteMetrics[]): void {
    printTable(
        "SQLite (воркер): вставка и точечное чтение",
        ["записей", "вставка", "скорость", "дубли", "RSS", "get p50", "get p95", "размер БД"],
        metrics.map((m) => [
            m.total.toLocaleString("ru-RU"),
            fmtMs(m.insertMs),
            fmtRate(m.total, m.insertMs),
            String(m.dedup),
            `${m.rssMiB.toFixed(0)} МиБ`,
            fmtMs(m.get.p50, 3),
            fmtMs(m.get.p95, 3),
            fmtMiB(m.dbBytes + m.walBytes),
        ]),
    )
    printTable(
        "SQLite (воркер): файлы и полная перестройка .pot-зеркала",
        ["записей", "potfile.db", "-wal/-shm", "hashcat.potfile", "integrity_check", "перестройка .pot (всего)", "чистая перестройка"],
        metrics.map((m) => [
            m.total.toLocaleString("ru-RU"),
            fmtMiB(m.dbBytes),
            fmtMiB(m.walBytes),
            fmtMiB(m.mirrorBytes),
            fmtMs(m.integrityMs),
            fmtMs(m.rebuildTotalMs),
            fmtMs(m.rebuildMs),
        ]),
    )
}

function printFlushReport(flush: FlushMetrics): void {
    printTable(
        "SQLite: поведение POTFILE_FLUSH_THRESHOLD / POTFILE_FLUSH_INTERVAL_MS",
        ["сценарий", "ожидание", "факт", "итог"],
        [
            [
                "threshold=1000, interval=600с: 999 записей",
                "0 сбросов",
                `${flush.thresholdFlushesBefore} сбросов`,
                flush.thresholdFlushesBefore === 0 ? "OK" : "FAIL",
            ],
            [
                "threshold=1000, interval=600с: 1000-я запись",
                "1 сброс + 1000 строк в .pot",
                `${flush.thresholdFlushesAfter} сброс, ${flush.thresholdMirrorLines} строк`,
                flush.thresholdFlushesAfter === 1 && flush.thresholdMirrorLines === 1_000
                    ? "OK"
                    : "FAIL",
            ],
            [
                `threshold=1M, interval=50мс: 10 записей, ждём ${flush.intervalWaitMs}мс`,
                "1 сброс таймером",
                `${flush.intervalFlushesBefore} → ${flush.intervalFlushesAfter} сбросов`,
                flush.intervalFlushesBefore === 0 && flush.intervalFlushesAfter === 1
                    ? "OK"
                    : "FAIL",
            ],
        ],
    )
    printTable(
        "SQLite: цена commit/fsync зеркала на 100k вставок",
        ["POTFILE_FLUSH_THRESHOLD", "время", "скорость"],
        flush.throughput.map((row) => [
            row.threshold.toLocaleString("ru-RU"),
            fmtMs(row.ms),
            fmtRate(100_000, row.ms),
        ]),
    )
}

function printPostgresReport(metrics: PgMetrics): void {
    printTable(
        "Postgres: publish 100k, размер, точечный SELECT по PK",
        ["показатель", "значение"],
        [
            ["publish (пачки)", `${metrics.publish.rows.toLocaleString("ru-RU")} записей`],
            ["accepted", metrics.publish.accepted.toLocaleString("ru-RU")],
            ["время publish", fmtMs(metrics.publish.ms)],
            ["скорость publish", fmtRate(metrics.publish.rows, metrics.publish.ms)],
            ["долив до", `${(metrics.publish.rows + metrics.fill.rows).toLocaleString("ru-RU")} записей`],
            ["время долива", fmtMs(metrics.fill.ms)],
            ["таблица+индексы", fmtMiB(metrics.size.totalBytes)],
            ["  из них таблица", fmtMiB(metrics.size.tableBytes)],
            ["  из них индексы", fmtMiB(metrics.size.indexBytes)],
            ["SELECT по PK p50", fmtMs(metrics.point.p50, 3)],
            ["SELECT по PK p95", fmtMs(metrics.point.p95, 3)],
            ["shared_buffers / work_mem", `${metrics.sharedBuffers} / ${metrics.workMem}`],
        ],
    )
    printTable(
        "Postgres: getDelta на " + (metrics.maxSeq >= 1_000_000 ? "1M" : "выборке") + " записей",
        ["сценарий", "since", "шардов", "строк", "повторов", "p50", "p95", "next"],
        metrics.deltas.map((d) => [
            d.label,
            d.since.toLocaleString("ru-RU"),
            d.shards === null ? "—" : String(d.shards),
            d.rows.toLocaleString("ru-RU"),
            String(d.runs),
            fmtMs(d.p50),
            fmtMs(d.p95),
            d.next.toLocaleString("ru-RU"),
        ]),
    )
    printTable(
        "Postgres: страничная синхронизация 43 шардов (рекомендация)",
        ["страница", "вызовов", "строк", "всего", "p50 вызова", "p95 вызова"],
        [
            [
                metrics.paged.limit.toLocaleString("ru-RU"),
                String(metrics.paged.calls),
                Math.round(metrics.paged.rows).toLocaleString("ru-RU"),
                fmtMs(metrics.paged.totalMs),
                fmtMs(metrics.paged.pageP50),
                fmtMs(metrics.paged.pageP95),
            ],
        ],
    )
    const w = metrics.workerScenario
    printTable(
        "Postgres: сценарий 6 воркеров (6 × 10k, 500 общих ключей)",
        ["показатель", "значение"],
        [
            ["параллельных публикаций", `${w.workers} × ${w.perWorker.toLocaleString("ru-RU")}`],
            ["время", fmtMs(w.ms)],
            ["accepted", w.accepted.toLocaleString("ru-RU")],
            ["строк в таблице", w.rows.toLocaleString("ru-RU")],
            ["уникальных ключей", w.uniqueKeys.toLocaleString("ru-RU")],
            ["дублей ключей", w.duplicateKeys.toLocaleString("ru-RU")],
            ["дублей sequence", w.duplicateSeqs.toLocaleString("ru-RU")],
            ["max(seq) / разрывы sequence", `${w.maxSeq.toLocaleString("ru-RU")} / ${w.sequenceGaps.toLocaleString("ru-RU")}`],
            ["строк в дельте с since=0", w.deltaRows.toLocaleString("ru-RU")],
            ["потеряно в дельте", w.keysLost.toLocaleString("ru-RU")],
            ["ретраев на deadlock", String(w.deadlockRetries)],
            ["getDelta(next)", `${w.deltaAfterNextRows} строк`],
        ],
    )
}

function validateResults(
    options: Options,
    sqliteRuns: SqliteMetrics[],
    flush: FlushMetrics,
    pg: PgOutcome,
    failures: string[],
): void {
    for (const m of sqliteRuns) {
        if (m.sizeAfter !== m.total) {
            failures.push(`SQLite ${m.total}: size=${m.sizeAfter}, ожидалось ${m.total}`)
        }
        if (m.dedup !== 0) failures.push(`SQLite ${m.total}: неожиданных дублей ${m.dedup}`)
        if (m.mirrorLines !== m.total) {
            failures.push(`SQLite ${m.total}: .pot-зеркало ${m.mirrorLines} строк вместо ${m.total}`)
        }
        if (m.total >= 1_000_000 && m.insertMs > SQLITE_INSERT_LIMIT_MS) {
            failures.push(
                `SQLite 1M: вставка ${fmtMs(m.insertMs)} > порога ${SQLITE_INSERT_LIMIT_MS / 1000} с`,
            )
        }
    }

    if (flush.thresholdFlushesBefore !== 0) {
        failures.push(`flush threshold: до порога уже ${flush.thresholdFlushesBefore} сбросов`)
    }
    if (flush.thresholdFlushesAfter !== 1 || flush.thresholdMirrorLines !== 1_000) {
        failures.push(
            `flush threshold: после 1000-й записи ${flush.thresholdFlushesAfter} сбросов ` +
                `и ${flush.thresholdMirrorLines} строк в зеркале (ожидалось 1 / 1000)`,
        )
    }
    if (flush.intervalFlushesBefore !== 0 || flush.intervalFlushesAfter !== 1) {
        failures.push(
            `flush interval: сбросов ${flush.intervalFlushesBefore} → ${flush.intervalFlushesAfter} ` +
                `(ожидалось 0 → 1)`,
        )
    }

    if (pg.skipped || !pg.metrics) return
    const m = pg.metrics
    if (m.publish.accepted !== m.publish.rows) {
        failures.push(
            `Postgres publish: accepted=${m.publish.accepted}, ожидалось ${m.publish.rows}`,
        )
    }
    const plainStart = m.deltas.find((d) => d.label.startsWith("plain since=0"))
    const plainEnd = m.deltas.find((d) => d.label === "plain since=конец")
    if (plainStart && plainStart.rows !== m.publish.rows + m.fill.rows) {
        failures.push(
            `Postgres getDelta(0): ${plainStart.rows} строк вместо ${m.publish.rows + m.fill.rows}`,
        )
    }
    if (plainEnd && plainEnd.rows !== 0) {
        failures.push(`Postgres getDelta(maxSeq): ${plainEnd.rows} строк вместо 0`)
    }
    for (const d of m.deltas) {
        if (!d.ordered) failures.push(`Postgres getDelta (${d.label}): порядок seq нарушен`)
    }

    // Порог p95 — производственные сценарии (shard-фильтр + steady state).
    const gated = m.deltas.filter(
        (d) => d.label.startsWith("43 шарда") || d.label === "plain since=конец",
    )
    for (const d of gated) {
        if (d.p95 > PG_DELTA_P95_LIMIT_MS) {
            failures.push(
                `Postgres getDelta (${d.label}): p95 ${fmtMs(d.p95)} > ${PG_DELTA_P95_LIMIT_MS} мс`,
            )
        }
    }

    const filteredStart = m.deltas.find((d) => d.label.startsWith("43 шарда since=0"))
    if (filteredStart && m.paged.rows !== filteredStart.rows) {
        failures.push(
            `Postgres paged getDelta: страницы вернули ${m.paged.rows}, ` +
                `сплошная выдача — ${filteredStart.rows}`,
        )
    }
    if (!m.paged.ordered) failures.push("Postgres paged getDelta: порядок seq нарушен")

    const w = m.workerScenario
    const expectedAccepted =
        WORKER_SCENARIO_SHARED +
        WORKER_SCENARIO_WORKERS * (WORKER_SCENARIO_SIZE - WORKER_SCENARIO_SHARED)
    if (w.accepted !== expectedAccepted) {
        failures.push(
            `6 воркеров: accepted=${w.accepted}, ожидалось ${expectedAccepted} ` +
                `(уникальных ключей при 500 общих)`,
        )
    }
    if (w.rows !== w.accepted || w.uniqueKeys !== w.rows) {
        failures.push(
            `6 воркеров: строк=${w.rows}, accepted=${w.accepted}, уникальных=${w.uniqueKeys}`,
        )
    }
    if (w.duplicateKeys !== 0) failures.push(`6 воркеров: дублей ключей ${w.duplicateKeys}`)
    if (w.duplicateSeqs !== 0) failures.push(`6 воркеров: дублей sequence ${w.duplicateSeqs}`)
    if (w.deltaRows !== w.rows) {
        failures.push(`6 воркеров: дельта вернула ${w.deltaRows} из ${w.rows} строк`)
    }
    if (w.keysLost !== 0) failures.push(`6 воркеров: в дельте потеряно ключей ${w.keysLost}`)
    if (w.deltaNext !== w.maxSeq) {
        failures.push(`6 воркеров: next=${w.deltaNext}, max(seq)=${w.maxSeq}`)
    }
    if (w.deltaAfterNextRows !== 0) {
        failures.push(`6 воркеров: getDelta(next) вернула ${w.deltaAfterNextRows} строк`)
    }
    if (!w.ordered) failures.push("6 воркеров: порядок seq в дельте нарушен")

    if (options.size >= 1_000_000) {
        if (filteredStart && filteredStart.rows >= m.publish.rows + m.fill.rows) {
            failures.push(
                "43 шарда: фильтр не сократил выдачу (получены все записи) — проверьте индекс",
            )
        }
    }
}

// ── main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    let options: Options
    try {
        options = parseArgs(process.argv.slice(2))
    } catch (err) {
        console.error(`Ошибка аргументов: ${err instanceof Error ? err.message : String(err)}`)
        process.exit(2)
    }
    if (options.help) {
        printHelp()
        return
    }

    const benchDir =
        process.env.POTFILE_BENCH_DIR?.trim() || join(process.cwd(), ".potfile-bench-tmp")
    mkdirSync(benchDir, { recursive: true })
    const machine = machineInfo(benchDir)
    printMachineInfo(machine)
    console.log(
        `\nРежим: size=${options.size.toLocaleString("ru-RU")}, batch=${options.batch}, ` +
            `runs=${options.runs}, Postgres=${options.noPg ? "off" : "auto"}`,
    )
    console.log(
        `Данные: hash_mode=${HASH_MODE}, hash=32 hex, signature=88 симв., найденные воркером bench-worker-0001.`,
    )

    const sqliteRuns: SqliteMetrics[] = []
    const failures: string[] = []
    let flush: FlushMetrics | null = null
    let pg: PgOutcome | null = null

    try {
        // В быстром режиме (--size=100000) — один прогон; в полном — 100k и 1M.
        const sizes = Array.from(new Set([Math.min(options.size, 100_000), options.size])).sort(
            (a, b) => a - b,
        )
        for (const size of sizes) sqliteRuns.push(await benchSqlite(size, benchDir))
        flush = await benchFlushSemantics(benchDir)

        try {
            pg = await benchPostgres(options)
        } catch (err) {
            failures.push(`Postgres: ${err instanceof Error ? err.message : String(err)}`)
            pg = {
                skipped: true,
                reason: `прогон прерван ошибкой: ${err instanceof Error ? err.message : String(err)}`,
            }
        }

        printSqliteReport(sqliteRuns)
        printFlushReport(flush)
        if (pg?.skipped) {
            console.log(`\n[Postgres] SKIP: ${pg.reason}`)
        } else if (pg?.metrics) {
            printPostgresReport(pg.metrics)
        }

        validateResults(options, sqliteRuns, flush, pg ?? { skipped: true }, failures)
    } finally {
        if (!options.keep) {
            try {
                rmSync(benchDir, { recursive: true, force: true })
            } catch (err) {
                console.warn(
                    `Не удалось удалить ${benchDir}: ${err instanceof Error ? err.message : String(err)}`,
                )
            }
        } else {
            console.log(`\nВременные файлы сохранены: ${benchDir}`)
        }
    }

    const summary = {
        generatedAt: new Date().toISOString(),
        machine,
        options,
        sqlite: sqliteRuns,
        flush,
        postgres: pg,
        failures,
    }
    if (options.jsonPath) {
        try {
            await Bun.write(options.jsonPath, JSON.stringify(summary, null, 2))
            console.log(`\nJSON-метрики: ${options.jsonPath}`)
        } catch (err) {
            failures.push(
                `не удалось записать JSON ${options.jsonPath}: ${
                    err instanceof Error ? err.message : String(err)
                }`,
            )
        }
    }

    if (failures.length > 0) {
        console.error("\nПРОВАЛ: не уложилось/не прошло проверки:")
        for (const failure of failures) console.error(`  - ${failure}`)
        process.exit(1)
    }
    console.log("\nВСЕ ПОРОГИ И ПРОВЕРКИ ПРОЙДЕНЫ")
    process.exit(0)
}

await main()
