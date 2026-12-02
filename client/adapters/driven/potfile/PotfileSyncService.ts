// client/adapters/driven/potfile/PotfileSyncService.ts
//
// Оркестрация синхронизации potfile на стороне воркера: держит курсор дельты,
// очередь исходящих находок, применяет дельту в локальный potfile (дедуп) и
// пересобирает hashcat-потфайл (`--potfile-path`), чтобы известные хеши
// пропускались при атаке. Общение с сетью — только через сервер-релей.
//
// ── ПАРТИЦИОНИРОВАНИЕ ПО ШАРДАМ ──
// Справочник находок делится на шарды, и воркер хранит ТОЛЬКО свою часть:
// из дельты применяются записи своих шардов, чужие отбрасываются (debug-лог со
// счётчиком). Свои шарды = тот же расчёт, что у сервера: отсортированный список
// workerId, который сервер сообщает в ответе `POST /api/v1/potfile/sync`
// (поле `workers`), и `shard % workers.length` (см. shared/potfileShard.ts).
// Публикация и локальный store не меняются: найденное воркером сохраняется как
// раньше, дедупликация по hash+hash_mode остаётся в сторе.
//
// Совместимость: если список воркеров неизвестен (старый сервер не прислал
// `workers`, воркер ещё не в реестре, пустой список) — работаем как раньше
// (принимаем всё) с warn-логом: деградация вместо отказа.

import { workerLogger } from "../../../../shared/logger"
import { PotfileEntry } from "../../../../shared/potfile"
import {
    describePotfileShardCountMismatch,
    normalizePotfileShardCount,
    normalizeWorkerIds,
    resolvePotfileShardCount,
    shardIndex,
    shardsOwnedBy,
} from "../../../../shared/potfileShard"
import { PotfileSyncClient } from "../../../ports/PotfileSyncClient"
import { PotfileStore } from "../../../ports/PotfileStore"
import { writeFileOrThrow } from "./writeFile"

/** Настройки шардирования воркера (опциональны ради обратной совместимости). */
export interface PotfileSyncServiceOptions {
    /**
     * Геттер собственного workerId (в оркестраторе он равен accountId).
     * Без него воркер не может вычислить свои шарды → принимает всё (как раньше).
     */
    getWorkerId?: () => string
    /**
     * Локально сконфигурированное число шардов (env `POTFILE_SHARD_COUNT`).
     * Должно совпадать с серверным; при расхождении — warn-лог (иначе записи
     * теряются). Если не задано — берётся из env / DEFAULT_POTFILE_SHARD_COUNT.
     */
    shardCount?: number
    /**
     * Обновить hashcat .pot-зеркало. Для SQLite — append-only (полная
     * пересборка только при отсутствии файла); для JSON-fallback — прежняя
     * полная перезапись. Без колбэка — совместимое поведение (export+write).
     */
    refreshMirror?: () => Promise<void>
}

export class PotfileSyncService {
    /** Курсор дельты: максимальный sequence, который воркер уже видел. */
    private cursor = 0
    /** Исходящие находки, ещё не опубликованные релею. */
    private pending: PotfileEntry[] = []
    /** Защита от конкурирующих syncNow при «партии» находок. */
    private inFlight = false
    private syncedOnce = false
    /** Эффективное число шардов воркера (env POTFILE_SHARD_COUNT / дефолт). */
    private readonly localShardCount: number
    /** warn про расхождение шардов/неизвестный состав — пишем один раз на значение. */
    private warnedRemoteShardCount: number | null = null
    private warnedUnknownWorkers = false
    private warnedSelfNotInRegistry = false
    /** Последний залогированный набор своих шардов (info пишем один раз на набор). */
    private loggedOwnShardsKey: string | null = null

    constructor(
        private readonly store: PotfileStore,
        private readonly syncClient: PotfileSyncClient,
        private readonly hashcatPotfilePath: string,
        private readonly options: PotfileSyncServiceOptions = {},
    ) {
        this.localShardCount = normalizePotfileShardCount(
            options.shardCount ?? resolvePotfileShardCount(),
        )
    }

    /** Видел ли воркер хотя бы один успешный sync (для логов/um. организации). */
    get hasSynced(): boolean {
        return this.syncedOnce
    }

    /** Текущий курсор дельты. */
    get lastCursor(): number {
        return this.cursor
    }

    /**
     * Новая находка воркера: сохранить в локальный potfile (дедуп), положить в
     * очередь публикации и попытаться сразу отправить релею (best-effort).
     * @returns true, если запись была НОВОЙ и добавлена в potfile.
     */
    async publish(entry: PotfileEntry): Promise<boolean> {
        const added = await this.store.put(entry)
        if (added) {
            this.pending.push(entry)
            workerLogger.info(
                `[POTFILE] Новая находка (${entry.hash_mode}:${entry.hash}) от ${entry.found_by}; поставлена на публикацию`,
            )
            // Пересобираем hashcat-потфайл (свой же найденный хеш больше не перебирается).
            await this.rewriteHashcatPotfile()
            // Публикуем сразу, но не блокируем выполнение на сети.
            void this.syncNow()
        } else {
            workerLogger.debug(
                `[POTFILE] Находка (${entry.hash_mode}:${entry.hash}) уже известна — пропущена`,
            )
        }
        return added
    }

    /**
     * Применить дельту из сети: сохранить новые записи в локальный potfile и
     * пересобрать hashcat-потфайл. Вызывается перед атакой на чанк и по таймеру.
     */
    async syncNow(): Promise<void> {
        if (this.inFlight) return
        this.inFlight = true
        const batch = this.pending.splice(0)
        try {
            const res = await this.syncClient.sync(batch, this.cursor)
            const { shardCount, ownShards } = this.resolveOwnShards(res)
            let added = 0
            let dropped = 0
            for (const rec of res.records) {
                // Чужие шарды не сохраняем: каждый воркер хранит только свою
                // часть справочника (записи не дублируются по сети).
                if (
                    ownShards &&
                    (!rec ||
                        typeof rec.hash !== "string" ||
                        !ownShards.has(
                            shardIndex(rec.hash_mode, rec.hash, shardCount),
                        ))
                ) {
                    dropped++
                    continue
                }
                const ok = await this.store.put(rec)
                if (ok) added++
            }
            if (dropped > 0) {
                // debug, а не info: при штальной работе сервер уже отфильтровал
                // дельту, и счётчик нужен для диагностики (старый сервер/дрейф).
                workerLogger.debug(
                    `[POTFILE] sync: отброшено ${dropped} записей чужих шардов (своих применено ${added})`,
                )
            }
            if (typeof res.next === "number" && res.next > this.cursor) {
                this.cursor = res.next
            }
            this.syncedOnce = true
            if (added > 0 || batch.length > 0) {
                workerLogger.info(
                    `[POTFILE] sync: +${added} новых из сети, опубликовано ${batch.length}, принято ${res.accepted}, отброшено ${dropped}, курсор=${this.cursor}`,
                )
                await this.rewriteHashcatPotfile()
            } else {
                workerLogger.debug(
                    `[POTFILE] sync: новых нет, опубликовано 0, отброшено ${dropped}, курсор=${this.cursor}`,
                )
            }
        } catch (err) {
            // Не прерываем работу воркера из-за недоступности релея; находки
            // возвращаем в очередь — уйдут следующей синхронизацией.
            this.pending.unshift(...batch)
            workerLogger.warn(
                `[POTFILE] sync не удался (релей недоступен?): ${err instanceof Error ? err.message : String(err)}`,
            )
        } finally {
            this.inFlight = false
        }
    }

    /**
     * Определить набор СВОИХ шардов по ответу сервера.
     *
     * @returns `shardCount` — число шардов, которым считаем `shardIndex`
     *          (серверное, если известно, иначе локальное env-значение);
     *          `ownShards` — Set своих шардов или null, если список воркеров
     *          неизвестен → принимаем всё (совместимость/деградация).
     */
    private resolveOwnShards(res: {
        workers?: string[]
        shardCount?: number
    }): { shardCount: number; ownShards: Set<number> | null } {
        const remoteShardCount =
            typeof res.shardCount === "number"
                ? normalizePotfileShardCount(res.shardCount)
                : null

        // Расхождение числа шардов = потеря записей; warn один раз на значение.
        if (remoteShardCount !== null) {
            const warn = describePotfileShardCountMismatch(
                this.localShardCount,
                remoteShardCount,
            )
            if (warn && this.warnedRemoteShardCount !== remoteShardCount) {
                workerLogger.warn(warn)
                this.warnedRemoteShardCount = remoteShardCount
            }
        }

        // Для расчёта шарда берём СЕРВЕРНОЕ число шардов (сервер фильтрует
        // дельту по нему): иначе при расхождении воркер отбросил бы свои же
        // записи. Локальное env-значение остаётся для warn-диагностики.
        const shardCount = remoteShardCount ?? this.localShardCount
        const workers = Array.isArray(res.workers) ? res.workers : []

        if (workers.length === 0) {
            if (!this.warnedUnknownWorkers) {
                workerLogger.warn(
                    "[POTFILE] Список воркеров неизвестен (сервер не сообщил реестр) — " +
                        "принимаю все записи потфайла без шардирования (совместимость).",
                )
                this.warnedUnknownWorkers = true
            }
            return { shardCount, ownShards: null }
        }

        const selfId = (this.options.getWorkerId?.() ?? "").trim()
        const normalized = normalizeWorkerIds(workers)
        if (!selfId || !normalized.includes(selfId)) {
            // Воркера нет в реестре (REST-only / ещё не подключился по WS):
            // своих шардов не вычислить — принимаем всё, чтобы не терять данные.
            if (!this.warnedSelfNotInRegistry) {
                workerLogger.warn(
                    `[POTFILE] Воркер ${selfId || "<неизвестен>"} отсутствует в реестре сервера — ` +
                        "принимаю все записи потфайла без фильтрации по шардам.",
                )
                this.warnedSelfNotInRegistry = true
            }
            return { shardCount, ownShards: null }
        }

        const shards = shardsOwnedBy(selfId, normalized, shardCount)
        // Диагностика идентичности/шардов: при «общем каталоге данных» два
        // воркера имели одинаковый publicKey и одинаковый набор шардов. Теперь
        // по логу видно, что наборы у воркеров разные (примеры шардов).
        const logKey = `${selfId}:${shardCount}:${shards.length}:${shards[0] ?? "-"}`
        if (this.loggedOwnShardsKey !== logKey) {
            const sample = shards.slice(0, 5).join(", ")
            workerLogger.info(
                `[POTFILE] Свои шарды: ${shards.length} из ${shardCount} ` +
                    `(worker ${selfId}, из ${normalized.length} в реестре; примеры: ${sample}` +
                    `${shards.length > 5 ? ", …" : ""})`,
            )
            this.loggedOwnShardsKey = logKey
        }
        return { shardCount, ownShards: new Set(shards) }
    }

    /** Пересобрать hashcat-потфайл из актуального локального potfile. */
    async rewriteHashcatPotfile(): Promise<void> {
        // Гарантированный сброс батча ПЕРЕД обновлением зеркала: к моменту
        // запуска hashcat (`--potfile-path`) все находки уже на диске.
        if (this.options.refreshMirror) {
            await this.options.refreshMirror()
            return
        }
        await this.store.flush?.()
        const text = await this.store.exportHashcatText()
        writeFileOrThrow(this.hashcatPotfilePath, text)
    }
}