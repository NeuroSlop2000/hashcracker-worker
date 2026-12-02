// shared/potfileShard.ts
//
// ── ПАРТИЦИОНИРОВАНИЕ POTFILE ПО ШАРДАМ ──
// Потфайл — «капитал воркера», но держать ВЕСЬ справочник находок каждому
// воркеру дорого: записи дублируются по сети и растут на каждом узле. Поэтому
// пространство ключей потфайла (hash_mode + hash) детерминированно делится на
// `shardCount` шардов, и каждый воркер хранит только СВОИ шарды (те, что
// закреплены за ним реестром воркеров — см. server/domain/potfileOwnership.ts).
//
// ── ИНВАРИАНТЫ (критично для сети) ──
// 1. `shardIndex` — ЧИСТАЯ детерминированная функция: одинаковый вход
//    (hash_mode, hash, shardCount) даёт ТОТ ЖЕ шард на ВСЕХ узлах (сервер,
//    воркеры, любые будущие P2P-ноды). Никаких обращений к времени/случайности.
// 2. Результат всегда в диапазоне `0 .. shardCount-1`.
// 3. Хеширование — FNV-1a по каноническому ключу `potfileKey` (тот же ключ, что
//    и дедупликация потфайла), затем 32-битное финализационное перемешивание
//    (лавина битов). Без перемешивания младшие биты FNV-1a слабо реагируют на
//    последние символы ключа (последовательные/шаблонные хеши ложились в шарды
//    неравномерно: до ~26% отклонения). Перемешивание — те же целочисленные
//    операции (Math.imul/>>>), результат идентичен во всех JS-рантаймах.
// 4. `shardCount` по умолчанию — DEFAULT_POTFILE_SHARD_COUNT (256); сервер и
//    воркер могут переопределить его env-переменной POTFILE_SHARD_COUNT.
//    Значения ДОЛЖНЫ совпадать на всех узлах: при расхождении один и тот же
//    ключ попадает в разные шарды → часть записей «теряется» (владелец шарда
//    не получает запись, а чужой шард он отбрасывает). Поэтому расхождение
//    обязательно логируется warn-ом (см. describePotfileShardCountMismatch).
// -----------------------------------------------------------------------------

import { potfileKey } from "./potfile"

/** Число шардов по умолчанию (256 → ~1/256 справочника на воркер при N узлах). */
export const DEFAULT_POTFILE_SHARD_COUNT = 256

/** Имя env-переменной, переопределяющей число шардов (одинаково на всех узлах). */
export const POTFILE_SHARD_COUNT_ENV = "POTFILE_SHARD_COUNT"

/** Верхняя граница для `shardCount` — защита от абсурдных значений из env. */
const MAX_POTFILE_SHARD_COUNT = 1_000_000

/**
 * Привести число шардов к валидному целому `>= 1`.
 * Некорректное значение (NaN/0/отрицательное/дробное < 1/слишком большое) →
 * DEFAULT_POTFILE_SHARD_COUNT: инвариант «результат в 0..shardCount-1»
 * сохраняется даже при испорченной конфигурации.
 */
export function normalizePotfileShardCount(value: number): number {
    if (!Number.isFinite(value)) return DEFAULT_POTFILE_SHARD_COUNT
    const n = Math.floor(value)
    if (n < 1 || n > MAX_POTFILE_SHARD_COUNT) {
        return DEFAULT_POTFILE_SHARD_COUNT
    }
    return n
}

/**
 * Эффективное число шардов из env `POTFILE_SHARD_COUNT`.
 * Пустая/незаданная переменная → DEFAULT; некорректная → DEFAULT (без падения:
 * воркер/сервер должен подниматься даже с опечаткой в env, но с дефолтом).
 * Вызывается на сервере и воркере независимо — значения должны совпасть.
 */
export function resolvePotfileShardCount(
    raw: string | undefined | null = process.env[POTFILE_SHARD_COUNT_ENV],
): number {
    if (raw === undefined || raw === null) return DEFAULT_POTFILE_SHARD_COUNT
    const trimmed = String(raw).trim()
    if (!trimmed) return DEFAULT_POTFILE_SHARD_COUNT
    // Строгий разбор: только целое число (без "12abc"/"0x10"/"1e3").
    if (!/^\d+$/.test(trimmed)) return DEFAULT_POTFILE_SHARD_COUNT
    const parsed = Number(trimmed)
    return normalizePotfileShardCount(parsed)
}

/**
 * Текст warn-лога при расхождении числа шардов у двух узлов (или null, если
 * значения совпадают). Воркер сравнивает свой env с числом, которое сообщил
 * сервер, и пишет этот текст: иначе записи молча теряются.
 */
export function describePotfileShardCountMismatch(
    local: number,
    remote: number,
): string | null {
    const a = normalizePotfileShardCount(local)
    const b = normalizePotfileShardCount(remote)
    if (a === b) return null
    return (
        `[POTFILE] РАСХОЖДЕНИЕ POTFILE_SHARD_COUNT: локально ${a}, у сервера ${b}. ` +
        `Один и тот же ключ попадёт в разные шарды — часть находок будет отброшена. ` +
        `Задайте одинаковый POTFILE_SHARD_COUNT на сервере и всех воркерах.`
    )
}

/**
 * FNV-1a (32 бита) по строке. Базовая функция хеширования ключа потфайла.
 * Использует только целочисленные операции — результат идентичен на всех узлах.
 */
export function fnv1a32(input: string): number {
    let hash = 0x811c9dc5 // FNV offset basis
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i) & 0xff
        // FNV prime 0x01000193; Math.imul — 32-битное умножение без потери точности.
        hash = Math.imul(hash, 0x01000193) >>> 0
        // Старший байт UTF-16-символа (для не-ASCII) — тоже в хеш, чтобы
        // кириллица/юникод в хеше не схлопывались в тот же байт.
        const hi = input.charCodeAt(i) >>> 8
        if (hi !== 0) {
            hash ^= hi
            hash = Math.imul(hash, 0x01000193) >>> 0
        }
    }
    return hash >>> 0
}

/**
 * Финализатор 32-битного хеша (mulberry-стиль): лавина битов, чтобы младшие
 * биты (по которым берётся остаток) зависели от ВСЕГО ключа, а не только от
 * хвоста. Детерминирован и одинаков на всех узлах.
 */
export function mix32(value: number): number {
    let x = value >>> 0
    x ^= x >>> 16
    x = Math.imul(x, 0x7feb352d) >>> 0
    x ^= x >>> 15
    x = Math.imul(x, 0x846ca68b) >>> 0
    x ^= x >>> 16
    return x >>> 0
}

/**
 * Шард записи потфайла: `0 .. shardCount-1`.
 *
 * ЕДИНСТВЕННАЯ функция, которой пользуются сервер (фильтрация дельты по
 * владельцам) и воркеры (приём только своих шардов). Менять алгоритм нельзя без
 * синхронного обновления всех узлов — иначе сеть разъедется по шардам.
 */
export function shardIndex(
    hash_mode: number,
    hash: string,
    shardCount: number = DEFAULT_POTFILE_SHARD_COUNT,
): number {
    const n = normalizePotfileShardCount(shardCount)
    const mode = Number.isFinite(hash_mode) ? Math.trunc(hash_mode) : 0
    // Ключ — ровно тот же, что у дедупликации потфайла: hash_mode:hash.
    const key = potfileKey({ hash_mode: mode, hash: String(hash ?? "") })
    return mix32(fnv1a32(key)) % n
}

// ── Владение шардами (базовые примитивы, общие для сервера и воркера) ──
// Полный доменный API владения (назначение/стабильное переназначение) —
// в server/domain/potfileOwnership.ts. Здесь — МИНИМУМ, который нужен обеим
// сторонам: воркер обязан вычислить «свои» шарды ТЕМ ЖЕ расчётом, что и
// сервер, но не может импортировать server/ (клиент собирается отдельно).

/**
 * Нормализовать список workerId: убрать пустые/нестроковые, дедуплицировать и
 * ОТСОРТИРОВАТЬ. Сортировка обязательна: порядок подключений в реестре на
 * разных узлах разный, а владелец шарда должен совпадать.
 */
export function normalizeWorkerIds(
    workerIds: readonly string[] | null | undefined,
): string[] {
    const unique = new Set<string>()
    for (const id of workerIds ?? []) {
        if (typeof id !== "string") continue
        const trimmed = id.trim()
        if (trimmed) unique.add(trimmed)
    }
    return Array.from(unique).sort()
}

/**
 * Индекс владельца шарда в ОТСОРТИРОВАННОМ списке: `shard % workers.length`.
 * Для пустого списка — -1 (шард никому не принадлежит).
 */
export function shardOwnerIndex(shard: number, workerCount: number): number {
    if (!Number.isFinite(workerCount) || workerCount < 1) return -1
    const count = Math.floor(workerCount)
    const s = Number.isFinite(shard) ? Math.trunc(shard) : 0
    // Положительный остаток даже при отрицательном входе (защита от мусора).
    return ((s % count) + count) % count
}

/**
 * Владелец шарда по списку workerId (канонический расчёт, контракт сети).
 * Возвращает null для пустого списка.
 */
export function ownerForShard(
    shard: number,
    workerIds: readonly string[] | null | undefined,
): string | null {
    const workers = normalizeWorkerIds(workerIds)
    const idx = shardOwnerIndex(shard, workers.length)
    return idx >= 0 ? workers[idx] : null
}

/**
 * Владеет ли `workerId` шардом `shard` при данном списке воркеров.
 * Один и тот же расчёт на сервере (фильтрация дельты) и на воркере (приём).
 */
export function ownsShard(
    workerId: string,
    shard: number,
    workerIds: readonly string[] | null | undefined,
): boolean {
    const owner = ownerForShard(shard, workerIds)
    return owner !== null && owner === workerId
}

/** Все шарды, закреплённые за конкретным воркером (по возрастанию). */
export function shardsOwnedBy(
    workerId: string,
    workerIds: readonly string[] | null | undefined,
    shardCount: number,
): number[] {
    const workers = normalizeWorkerIds(workerIds)
    const count = normalizePotfileShardCount(shardCount)
    const idx = workers.indexOf(workerId)
    // Воркера нет в реестре — у него нет шардов (не «все» и не «неясно»).
    if (idx < 0) return []
    const result: number[] = []
    for (let shard = idx; shard < count; shard += workers.length) {
        result.push(shard)
    }
    return result
}
