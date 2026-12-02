// shared/potfile.ts
//
// ── ПОТФАЙЛ КАК КАПИТАЛ ВОРКЕРА ──
// Каждый воркер хранит ЛОКАЛЬНЫЙ potfile (децентрализованно): чем больше хешей
// взломал за историю, тем эффективнее работает (hashcat пропускает известные
// хеши через `--potfile-path`). Находки подписываются воркером (Ed25519) и
// распространяются по сети через сервер-релей `POST /api/v1/potfile/sync`
// (временный relay; позже — P2P синхронизация напрямую между воркерами).
//
// Формат и типы ПРОТОКОЛА potfile — живут здесь (в shared/), чтобы и воркер
// (client/), и сервер-релей (server/) зависели от одного источника истины.
// -----------------------------------------------------------------------------

// Единый источник адресов оркестратора (prod hashcracker.ru ↔ dev localhost).
import { orchestratorHttpBaseFromWsUrl } from "./orchestratorUrls";

/**
 * Публичная запись potfile, распространяемая по сети.
 *
 * `hash` + `hash_mode` — то, ЧТО найдено (хеш и режим hashcat);
 * `password` — найденный пароль;
 * `found_by` — workerId воркера, который нашёл (и подписал) запись;
 * `signature` — Ed25519-подпись воркера над каноническим телом записи
 *   (`potfileCanonicalPayload`), base64. Позволяет любому участнику проверить
 *   подлинность источника (и не доверять релею).
 * `royalty_percent` — процент роялти, который полагается воркеру-автору за
 *   использование его находки другими (экономика Phase 3; пока — поле записи).
 */
export interface PotfileEntry {
    hash: string
    password: string
    hash_mode: number
    found_by: string
    signature: string
    royalty_percent: number
}

/**
 * Тело `POST /api/v1/potfile/sync`.
 * Один запрос одновременно (а) ПУБЛИКУЕТ новые локальные находки воркера
 * релею и (б) ЗАБИРАЕТ дельту записей, которых у воркера ещё нет.
 */
export interface PotfileSyncRequest {
    /** workerId воркера, инициировавшего синхронизацию. */
    workerId: string
    /**
     * Новые локально найденные записи воркера — публикуются релею.
     * Уже известные релею записи отбрасываются (дедупликация по hash+hash_mode).
     */
    publish: PotfileEntry[]
    /**
     * Курсор дельты: максимальный sequence, который воркер уже видел.
     * 0 — отдать всё (первый контакт с релеем).
     */
    since: number
    /**
     * Публичный ключ воркера Ed25519 (raw, base64) — АДДИТИВНОЕ поле протокола.
     *
     * Сервер хранит ключ в identity при ПЕРВОЙ регистрации/sync воркера и
     * впоследствии проверяет им Ed25519-подписи всех публикуемых записей
     * (`potfileCanonicalPayload`). Поле передаётся воркером, потому что ключ
     * рождается локально (client/adapters/driven/potfile/Ed25519PotfileSigner.ts).
     * Опционально ради совместимости: если ключ уже сохранён сервером, поле
     * можно не передавать.
     */
    publicKey?: string
}

/** Ответ `POST /api/v1/potfile/sync`. */
export interface PotfileSyncResponse {
    /**
     * Дельта записи, которые воркер ещё не видел (`sequence > since`).
     * Применяется в локальный potfile воркера (дедупликация по hash+hash_mode).
     * С партиционированием по шардам сервер уже отдаёт только записи шардов,
     * закреплённых за запрашивающим воркером (см. `shared/potfileShard.ts`).
     */
    records: PotfileEntry[]
    /** Новый курсор: сохранить и передавать в следующем запросе как `since`. */
    next: number
    /** Сколько записей из `publish` релей принял (для логов/телями). */
    accepted: number
    /**
     * Сколько записей из `publish` релей ОТКЛОНИРОВАЛ (невалидная структура,
     * чужая Ed25519-подпись или отсутствующий публичный ключ воркера).
     *
     * АДДИТИВНОЕ поле: присутствует ТОЛЬКО когда rejected > 0 (совместимость со
     * старыми потребителями ответа); при 0 поле не выводится. Отклонённые
     * записи в дельту (`records`) не попадают.
     */
    rejected?: number
    /**
     * Отсортированный список workerId из реестра оркестратора, по которому
     * считается владение шардами (см. `server/domain/potfileOwnership.ts`).
     *
     * ЗАЧЕМ В ОТВЕТЕ (а не в handshake): воркер и так периодически делает sync,
     * поэтому отдельное сообщение в handshake/новый эндпоинт не нужно —
     * минимальное расширение существующего контракта. Поле ОПЦИОНАЛЬНО ради
     * совместимости: старый сервер его не пришлёт, и воркер будет работать как
     * раньше (принимать всё) с warn-логом (деградация вместо отказа).
     */
    workers?: string[]
    /**
     * Число шардов, которым пользуется сервер (env `POTFILE_SHARD_COUNT`).
     * Воркер сравнивает со своим значением и warn-логирует расхождение: при
     * разных значениях один ключ попадает в разные шарды → записи теряются.
     */
    shardCount?: number
}

/** Процент роялти автора находки по умолчанию (0..100). */
export const DEFAULT_ROYALTY_PERCENT = 10

/**
 * Лимит числа записей в ОДНОМ запросе публикации (`publish`).
 * Защита от DOS: 1000 подписанных находок за запрос с запасом покрывают
 * штатную пачку воркера (находки публикуются сразу/по таймеру), но не дают
 * залить релей неограниченным массивом. Превышение → HTTP 413.
 */
export const POTFILE_SYNC_MAX_RECORDS = 1000

/**
 * Лимит размера `publish` в байтах (1 МБ) для одного запроса.
 * Ограничивает память/трафик релея; превышение → HTTP 413.
 */
export const POTFILE_SYNC_MAX_BYTES = 1024 * 1024

/**
 * Ключ дедупликации potfile-записи: `hash_mode + ":" + hash`.
 * Один и тот же хеш в одном режиме могут найти много воркеров — храним первую
 * (каноническую) запись, чтобы не плодить дубли в локальном potfile.
 */
export function potfileKey(p: Pick<PotfileEntry, "hash" | "hash_mode">): string {
    return `${p.hash_mode}:${p.hash}`
}

/**
 * Строка для hashcat-потфайла: `hash:password`.
 * Именно эти строки hashcat читает через `--potfile-path`, чтобы пропустить
 * уже известные хеши и не тратить время на их перебор.
 */
export function hashcatPotfileLine(p: PotfileEntry): string {
    return `${p.hash}:${p.password}`
}

/**
 * Каноническое тело записи ДЛЯ ПОДПИСИ: строгое JSON-представление полей без
 * `signature` (фиксированный порядок ключей). Подписывается воркером (Ed25519),
 * а верифицирующие стороны воспроизводят тот же payload и сверяют подпись.
 */
export function potfileCanonicalPayload(
    p: Omit<PotfileEntry, "signature">,
): string {
    return JSON.stringify({
        hash: p.hash,
        password: p.password,
        hash_mode: p.hash_mode,
        found_by: p.found_by,
        royalty_percent: p.royalty_percent,
    })
}

/**
 * Полностью сконструированная запись находки с подписью. Закрывает поля
 * `hash_mode`/`found_by`/`royalty_percent`/`signature`, оставляя вызывающему
 * лишь факты о хеше и пароле (удобно из обработчика результата чанка).
 */
export interface NewPotfileFinding {
    hash: string
    password: string
    hash_mode: number
}

/**
 * Вывести HTTP base URL оркестратора (для potfile-sync REST) из URL WebSocket.
 *
 * Прод (за Caddy, один публичный хост):
 *   `wss://hashcracker.ru/ws` → `https://hashcracker.ru` (без порта; `/api/*`
 *   проксируется на HTTP-API).
 * Dev (исторически REST на отдельном порту 9090, WS — 8080):
 *   `ws://localhost:8080` → `http://localhost:9090`.
 *
 * Реализация — общий `orchestratorHttpBaseFromWsUrl` (production/dev-осознанная);
 * невалидный URL → значение по умолчанию текущего окружения.
 */
export function apiUrlFromWsUrl(
    wsUrl: string,
    defaultHttpPort = 9090,
): string {
    return orchestratorHttpBaseFromWsUrl(wsUrl, process.env, defaultHttpPort)
}