// shared/types.ts
//
// ── ТЕРМИНОЛОГИЯ ВЕЛИЧИН (все поля ниже, метрики логов и внутренние расчёты) ──
//   ЦИКЛЫ (keyspaceLoops) — ровно `hashcat --keyspace`. В ЭТИХ единицах
//               hashcat понимает `--skip`/`--limit`, поэтому chunk.skip и
//               chunk.limit заданы в ЦИКЛАХ: их сумма равна keyspaceLoops, и
//               skip+limit НИКОГДА не превышает keyspace (иначе hashcat:
//               exit 2 «Restore value is greater than keyspace»).
//   КАНДИДАТЫ (totalKeyspace / totalCandidates) — РЕАЛЬНЫЕ проверяемые строки
//               маски: `?d?d` = 100, `?d`×10 = 10^10. ТОЛЬКО они используются
//               для цены/депозита, ETA, RTX и статистики.
//   loopSize   — кандидатов на один ЦИКЛ = totalCandidates / keyspaceLoops.
//               ВЫЧИСЛЯЕТСЯ (не «размер первой позиции»: для `?d^6` это 100,
//               а не 10). Нужен для пересчёта прогресса/работы.
//               (см. shared/maskKeyspace.ts).
//   Итерации hashcat — ВНУТРЕННИЕ единицы прогресса hashcat с векторизацией:
//               progress[0]/[1] и devices[0].speed (hcSpeed). Счётчик может быть
//               в multiplier раз БОЛЬШЕ числа кандидатов: кандидаты =
//               итерации / multiplier.
//   multiplier — во сколько раз счётчик hashcat больше числа кандидатов
//               (эффект AVX: mode 1700 CPU ≈ 1000).
//   hcSpeed    — мгновенная скорость hashcat в ИТЕРАЦИЯХ/с (единицы hashcat).
//   iterRate   — кандидатов/с = hcSpeed / multiplier (историческое имя —
//                «итераций/с»; именно в этих единицах измеряются чанки).
//   avgRate    — средняя скорость С накладными в ИТЕРАЦИЯХ/с:
//                (факт.кандидаты × multiplier) / полное время чанка.
//   overhead   — коэффициент оверхеда = hcSpeed / avgRate (≥ 1).
// ─────────────────────────────────────────────────────────────────────────────

import { PotfileEntry } from "./potfile"

export enum TaskStatus {
    PENDING = "PENDING",
    IN_PROGRESS = "IN_PROGRESS",
    COMPLETED = "COMPLETED",
    /**
     * Задача завершена, но покрытие keyspace НЕПОЛНОЕ: часть диапазонов
     * отброшена (ABANDONED), часть отработана. Это НЕ COMPLETED: заказчик
     * видит, что перебраны не все диапазоны, а депозит за неперебранную часть
     * возвращается (см. `TaskCompletionUseCase` / `DistributeDepositUseCase`).
     * Терминальный статус наравне с COMPLETED/FAILED/ABORTED.
     */
    PARTIAL = "PARTIAL",
    FAILED = "FAILED",
    ABORTED = "ABORTED",
}

export enum ChunkStatus {
    PENDING = "pending",
    ASSIGNED = "assigned",
    COMPLETED = "completed",
    FAILED = "failed",
    /**
     * Чанк отброшен как НЕВЫПОЛНИМЫЙ: транзиентная ошибка повторилась
     * `CHUNK_MAX_ATTEMPTS` раз (или ошибка признана постоянной). Диапазон
     * keyspace этого чанка НЕ перебирался — задача не может выдавать его за
     * 100 % покрытие (см. `completionReason`/`abandonedChunks` задачи).
     * Терминальный статус наравне с COMPLETED/FAILED.
     */
    ABANDONED = "abandoned",
}

export enum WorkerStatus {
    IDLE = "idle",
    BUSY = "busy",
    DEGRADED = "degraded",
}

/** Тело POST /api/v1/tasks. */
export interface TaskPayload {
    /** Hash-mode hashcat (например 0 = MD5, 1700 = SHA512). */
    hashType: number
    /** Значение хеша, который надо подобрать. */
    hashValue: string
    /** Маска атаки (`-a 3`), например `?d?d?d`. */
    mask: string
    /**
     * Ключевое пространство задачи в КАНДИДАТАХ (реальных проверяемых строках;
     * для `?d?d` = 100). Сервер пересчитывает его сам при приёме по маске
     * (аналитика + сверка с `hashcat --keyspace`, см. shared/maskKeyspace.ts).
     */
    totalKeyspace?: number
    /**
     * Идентификатор заказчика задачи (для ledger'а трат). Опционален: если не
     * передан, используется DEFAULT_ACCOUNT_ID (см. server/domain/pricing.ts).
     */
    accountId?: string
}

/** Назначение чанка воркеру (ServerMessage "assign_chunk"). */
export interface ChunkPayload {
    chunkId: string
    taskId: string
    hashType: number
    hashValue: string
    mask: string
    /**
     * Начало диапазона в ЦИКЛАХ hashcat (`--keyspace`). Это значение уходит
     * воркеру буквально как `--skip` — единица обязана быть ЦИКЛОМ.
     */
    skip: number
    /**
     * Длина диапазона в ЦИКЛАХ hashcat (уходит как `--limit`). Сумма limit по
     * чанкам задачи равна `keyspaceLoops`; `skip + limit` не превышает
     * keyspace (иначе hashcat: exit 2 «Restore value is greater than keyspace»).
     */
    limit: number
    /**
     * Кандидатов на один ЦИКЛ (`totalCandidates / keyspaceLoops`). Воркер
     * пересчитывает прогресс hashcat (он в КАНДИДАТАХ) в границы чанка:
     *   startCandidates = skip × loopSize;  spanCandidates = limit × loopSize.
     * Аддитивное поле: старый сервер не присылает → loopSize = 1 (чанки были
     * в кандидатах, обратная совместимость).
     */
    loopSize?: number
    /**
     * keyspace ВСЕЙ задачи в КАНДИДАТАХ (реальных проверяемых строках маски;
     * для `?d?d` = 100). Единица цены/ETA — НЕ единица нарезки.
     *
     * Нужен воркеру как опорный размер: внутренний счётчик hashcat
     * (`progress[0]/[1]`) считает ИТЕРАЦИИ = КАНДИДАТЫ × multiplier.
     *
     * Поле АДДИТИВНОЕ: старый сервер его не присылает → воркер работает с
     * multiplier = 1 (обратная совместимость).
     */
    totalKeyspace?: number
    /**
     * Читаемый внутренний идентификатор цепочки: `batchIdx/batchTotal-taskId` +
     * суффикс `b`×N + `a`/`b` (номер куска в цепочке). Разбирается через
     * `shared/chunkLabel.ts` → `batch: X/Y, chunk: N`.
     */
    label?: string
    /**
     * Сколько хешей в задаче (batch — число уникальных строк, одиночная — 1).
     * Сами хеши в WS НЕ передаются: воркер скачивает список по taskId
     * (`GET /api/v1/tasks/:taskId/hashes`) один раз и кэширует (HashListCache).
     */
    hashCount: number
    /**
     * true — чанк нужно выполнять по СПИСКУ хешей (`hashfile`), а не по одному
     * `hashValue`: воркер скачивает `GET /api/v1/tasks/:taskId/hashes`
     * (text/plain, только `status=pending`), пишет локальный файл и запускает
     * hashcat как `-m <mode> <hashfile> -a 3 <mask> --skip --limit`.
     *
     * Список НЕ гоняется через WebSocket — только идентификатор задачи; это
     * снимает ограничение размера WS-сообщения и позволяет стриминг.
     * Старые серверы поле не присылают → режим одного хеша (обратная совместимость).
     */
    hasHashList: boolean
}

/**
 * Найденная пара «хеш:пароль» (hashfile/batch-режим).
 *
 * Пароль может содержать `:`, поэтому строка outfile разбирается по ПЕРВОМУ
 * двоеточию: `hash = до`, `password = после`.
 */
export interface FoundHashPair {
    hash: string
    password: string
}

/** Периодический прогресс воркера (ClientMessage "progress"). */
export interface ProgressReport {
    chunkId: string
    /**
     * Мгновенная скорость hashcat (devices[0].speed) в ИТЕРАЦИЯХ/с — внутренних
     * единицах hashcat с векторизацией. НЕ путать с кандидатами/с:
     * кандидатов/с = hcSpeed / multiplier (столько измеряют чанки/прогресс).
     * hcSpeed — чистый счёт без накладных расходов на запуск чанка.
     */
    hcSpeed: number
    /** Температура устройства (°C), devices[0].temp (у CPU часто = 35). */
    temperature: number
    /**
     * Прогресс выполнения чанка 0..100 — по КАНДИДАТАМ. Чанк задан в ЦИКЛАХ
     * (skip/limit), его границы в кандидатах: skip×loopSize ..
     * (skip+limit)×loopSize.
     */
    percentage: number
    /**
     * Во сколько раз внутренний счётчик hashcat (progress/speed) больше числа
     * КАНДИДАТОВ (эффект AVX). mode 1700 CPU ≈ 1000.
     * Связь: кандидаты = итерации hashcat / multiplier.
     */
    multiplier?: number
    /**
     * Абсолютная позиция в keyspace в КАНДИДАТАХ (0..totalKeyspace),
     * достигнутая воркером. Сервер по ней считает прогресс чанка/батча/задачи.
     */
    position?: number
}

/** Результат обработки чанка (ClientMessage "result"). */
export interface ResultReport {
    chunkId: string
    /**
     * true — пароль найден (одиночная задача, обратная совместимость, см.
     * password); массив пар — batch-задача (несколько найденных хешей за чанк).
     * false — находок нет.
     */
    found: boolean | FoundHashPair[]
    /** Найденный пароль, если found=true (одиночный вариант). */
    password?: string
    /** Текст ошибки, если выполнение завершилось сбоем. */
    error?: string
    /**
     * Полное время чанка в мс от спавна hashcat до его выхода:
     * ВКЛЮЧАЕТ накладные (spawn, init, ~10с status-timer, teardown).
     * Используется для avgRate/overhead.
     */
    elapsedMs: number
    /**
     * Фактически отработанные КАНДИДАТЫ в этом чанке (единицы keyspace).
     * Для полного чанка ≈ chunk.limit × loopSize, для прерванных — меньше.
     */
    hashesProcessed?: number
    /**
     * Найденные пары `hash:password` в hashfile/batch-режиме (не более
     * `HASHLIST_RESULT_BATCH_SIZE` за одно сообщение `result`).
     *
     * Контракт (аддитивный, старый одиночный режим НЕ ломается):
     *  - hashCount === 1 → по-прежнему `found: boolean` + `password?: string`
     *    (плюс, для полноты, `foundHashes` из одной пары);
     *  - hashfile-режим → `found: true`, если есть хоть одна пара, и массив
     *    `foundHashes`; `password` НЕ используется (хешей много);
     *  - если пар найдено больше 100, воркер шлёт НЕСКОЛЬКО сообщений `result`
     *    с тем же `chunkId`: первое — с `found=true` и `batchIndex=0`, остальные —
     *    с `found=false`; `batchTotal` одинаков во всех. Сервер (задача K)
     *    склеивает батчи по `chunkId` и обрабатывает пары.
     */
    foundHashes?: FoundHashPair[]
    /** Индекс батча находок (0-based); отсутствует для одиночного режима. */
    batchIndex?: number
    /** Всего батчей находок в этом результате; отсутствует для одиночного режима. */
    batchTotal?: number
}

/**
 * Максимум найденных пар в одном сообщении `result` (hashfile/batch-режим).
 * Большие списки шлются батчами с общим `chunkId` (см. ResultReport.foundHashes).
 */
export const HASHLIST_RESULT_BATCH_SIZE = 100

// NB: запроса тестового чанка у оркестратора больше НЕТ
// (`test_chunk_request`/`test_chunk_ack` удалены). Проверка конфигурации
// («Проверить конфигурацию» в локальном UI) выполняется ЛОКАЛЬНО на воркере
// (см. client/adapters/driven/hashcat/HashcatLocalTestRunner.ts): локальный
// `hashcat --keyspace` + мини-прогон ~1000 итераций. Серверная микро-задача
// `test_*` занимала вычислительный ресурс пула без оплаты и без rate-limit
// (лишняя нагрузка + DOS-поверхность), поэтому путь удалён целиком; полный
// путь пула проверяется ПЛАТНЫМ замером (`POST /api/v1/pool/probe`).

/**
 * ОПРОС СЕТИ POTFILE ПЕРЕД ЗАПУСКОМ GPU (ServerMessage "potfile_query").
 *
 * Сервер перед выдачей чанка вычисляет ВЛАДЕЛЬЦА ШАРДА хеша задачи (см.
 * `server/domain/potfileOwnership.ts`) и, если владелец онлайн, спрашивает его:
 * нет ли уже готового пароля в его локальном potfile. Если пароль есть —
 * задача завершается мгновенно (GPU не запускается), а владелец записи
 * получает роялти (см. `server/usecases/potfileQuery.ts`).
 *
 * Воркер ищет запись по ключу `potfileKey(hash_mode, hash)` и отвечает
 * `potfile_query_reply`. Подпись Ed25519 уже лежит в `PotfileEntry.signature` —
 * новую криптографию вводить не нужно.
 */
export interface PotfileQuery {
    /** Задача, для хеша которой ищем готовый пароль в сети. */
    taskId: string
    /**
     * Значение ОДИНОЧНОГО хеша задачи (ключ potfile — вместе с `hashType`).
     * В bulk-запросе (batch-задача) не используется: см. `hashes`.
     */
    hashValue: string
    /** Hash-mode hashcat задачи (например 0 = MD5, 1400 = SHA2-256). */
    hashType: number
    /**
     * Шард потфайла, в который попадает хеш (`shardIndex(hash_mode, hash)`).
     * Передаётся для наблюдаемости/диагностики: сервер уже выбрал владельца
     * именно этого шарда.
     */
    shardIndex: number
    /**
     * BULK-запрос (batch-задача): пачка хешей одного hashmode (до 1000),
     * закреплённых за ОДНИМ владельцем шарда. Воркер отвечает `entries`
     * (найденные записи) вместо одиночного `entry`. Аддитивное поле —
     * старые воркеры его игнорируют (но им bulk и не шлётся).
     */
    hashes?: string[]
}

/**
 * Ответ владельца шарда на `potfile_query` (ClientMessage
 * "potfile_query_reply").
 *
 * `found=true` — владелец нашёл запись в своём локальном potfile и вернул её
 * (с существующей Ed25519-подписью). Сервер НЕ доверяет слепо: пароль проходит
 * обычную PoR-верификацию, при провале ответ отбрасывается.
 * `found=false` — записи нет. Идемпотентность: повторный ответ на тот же
 * `taskId` не начисляет роялти дважды и не ломает статус задачи.
 */
export interface PotfileQueryReply {
    /** Задача, к которой относится ответ (тот же taskId, что в запросе). */
    taskId: string
    /** true — владелец нашёл готовую запись; false — нет. */
    found: boolean
    /** Найденная запись потфайла (обязательна при found=true). */
    entry?: PotfileEntry
    /**
     * BULK-ответ на запрос с `hashes`: только найденные записи (каждая — с
     * существующей Ed25519-подписью). Поле аддитивное; для одиночного запроса
     * используется `entry`, для обратной совместимости `found` выставляется в
     * `entries.length > 0`.
     */
    entries?: PotfileEntry[]
}

/** Сообщения сервера → воркер. */
export type ServerMessage =
    | { type: "assign_chunk"; payload: ChunkPayload }
    | { type: "abort_task"; payload: { taskId: string } }
    /**
     * Задача завершена (все чанки отработаны / задача закрыта). Аддитивное
     * сообщение для очистки локальных ресурсов воркера: воркер удаляет кэш
     * списка хешей (`<WORKER_DATA_DIR>/hashes/<taskId>.txt`). Старые клиенты
     * его игнорируют, старые серверы его не шлют (тогда работает TTL).
     */
    | { type: "task_completed"; payload: { taskId: string } }
    | { type: "ping" }
    | { type: "new_task_available"; payload: Record<string, never> }
    /** Опрос владельца шарда потфайла перед запуском GPU (см. PotfileQuery). */
    | { type: "potfile_query"; payload: PotfileQuery }

/** Ошибка обработки чанка (ClientMessage "chunk_error"). */
export interface ChunkErrorReport {
    chunkId: string
    error: string
    /** 'gpu' — GPU/инстанс (exit 255), 'other' — прочее. */
    errorType?: "gpu" | "other"
}

/** Сообщения воркера → сервер. */
export type ClientMessage =
    | { type: "worker_ready"; payload: { workerId: string } }
    | { type: "progress"; payload: ProgressReport }
    | { type: "result"; payload: ResultReport }
    | { type: "chunk_completed"; payload: { chunkId: string } }
    | { type: "chunk_error"; payload: ChunkErrorReport }
    /**
     * ЛОКАЛЬНЫЙ тест конфигурации прошёл успешно (воркер сам прогнал hashcat).
     * Лёгкий сигнал серверу «воркер здоров» — он снимает degraded-флаг.
     * Ни задач, ни чанков, ни депозитов это сообщение не создаёт.
     */
    | { type: "test_ok" }
    /**
     * ПРИНИМАЕТ ЛИ ВОРКЕР НОВЫЕ ЧАНКИ (`config.enabled && inSchedule`).
     *
     * Пауза (`config.enabled=false`) и выход за окно расписания — КЛИЕНТСКОЕ
     * состояние: воркер остаётся подключённым и раньше на сервере числился
     * `idle` (готовым к работе). Из-за этого раздел «Пул» завышал «Готово
     * узлов», а available-мощность и supply включали приостановленного
     * воркера (метрики persistятся без TTL и не сбрасываются паузой).
     *
     * Теперь воркер сообщает об этом серверу:
     *  - при (пере)подключении (в т.ч. при старте);
     *  - при изменении конфигурации (`config_update` / внешняя правка файла);
     *  - при переходе границы окна расписания (`checkScheduleWindow`).
     *
     * `accepting=true` — воркер готов брать чанки; `false` — на паузе/вне
     * расписания. Старый клиент это сообщение не шлёт — сервер считает его
     * принимающим (обратная совместимость, см. WebSocketServerAdapter.open).
     */
    | { type: "accepting_status"; accepting: boolean }
    /** Ответ владельца шарда потфайла на опрос `potfile_query` (см. PotfileQueryReply). */
    | { type: "potfile_query_reply"; payload: PotfileQueryReply }
    | { type: "pong" }
