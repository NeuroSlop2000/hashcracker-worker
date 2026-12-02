// shared/webUiProtocol.ts
//
// Протокол локального веб-интерфейса воркера (worker ↔ web UI) по WebSocket.
//
// Воркер (client/) запускает у себя локальный WS-сервер (WorkerWebUiServer) на
// WEBUI_PORT (по умолчанию 9999) и раздаёт статичный SPA (webui/dist). По пути
// `/ws` UI подключается и получает ЛОКАЛЬНЫЙ статус только этого воркера.
//
// Поток данных: статус — read-only (snapshot/progress/password_found/error);
// конфигурация — читается и изменяется (get_config / config_update / config),
// изменения применяются воркером без перезапуска (см. shared/workerConfig.ts).
// Единственные «служебные» сообщения UI → воркер: `ping`, `get_snapshot`.
//
// ТЕРМИНОЛОГИЯ величин совпадает с shared/types.ts:
//   hcSpeed   — мгновенная скорость hashcat (devices[0].speed) в ИТЕРАЦИЯХ/с
//               (внутренние единицы счётчика hashcat; H/s hashcat)
//   iterRate  — КАНДИДАТЫ/с = hcSpeed / multiplier
//   position  — абсолютная позиция в keyspace в КАНДИДАТАХ (итерации / multiplier)
//   multiplier— во сколько раз счётчик hashcat больше числа КАНДИДАТОВ (AVX)

import type {
    WorkerConfig,
    WorkerHashcatConfig,
    WorkerScheduleDayConfig,
} from "./workerConfig";

/** Полная конфигурация воркера (та же, что в worker.config.json). */
export type WebUiConfig = WorkerConfig

/** Частичное изменение настроек hashcat (соответствует WorkerHashcatConfig). */
export interface WebUiHashcatConfigPatch {
    deviceTypes?: number[]
    /**
     * Конкретные устройства `-d/--backend-devices` (ID из `hashcat -I`).
     * Пустой массив — все доступные устройства (авто), как в конфигурации.
     */
    deviceIds?: number[]
    workloadProfile?: number | null
    force?: boolean
    extraArgs?: string[]
}

/** Частичное изменение настроек расписания (соответствует WorkerScheduleConfig). */
export interface WebUiSchedulePatch {
    enabled?: boolean
    days?: WorkerScheduleDayConfig[]
}

/** Частичное изменение конфигурации воркера (patch поверх текущей). */
export interface WebUiConfigPatch {
    enabled?: boolean
    wsServerUrl?: string
    /**
     * Базовый URL REST-API оркестратора (для площадки заказов/баланса).
     * Пустая строка — вывести из `wsServerUrl` (http, порт 9090) или взять
     * `ORCHESTRATOR_HTTP_URL`. Нужен, когда REST опубликован на другом
     * порту/хосте, чем WS.
     */
    orchHttpUrl?: string
    preferredHashModes?: number[]
    unwantedHashModes?: number[]
    hashcat?: WebUiHashcatConfigPatch
    schedule?: WebUiSchedulePatch
}

/** Информация о текущем чанке воркера. */
export interface WebUiChunkInfo {
    taskId: string
    hashType: number
    hashValue: string
    mask: string
    skip: number
    limit: number
    label?: string
    /** batch: 1/2 — срез по воркерам (см. shared/chunkLabel.ts). */
    batchIndex?: number
    batchTotal?: number
    /** Порядковый номер адаптивного куска (chunk) в цепочке батча; 0 — батч целиком. */
    chunkOrdinal?: number
}

/**
 * Статус теста конфигурации. Прогон ЛОКАЛЬНЫЙ: воркер сам запускает hashcat
 * (`--keyspace` + мини-прогон ~1000 итераций), оркестратор не участвует.
 */
export type WebUiTestStatus = "idle" | "requesting" | "running" | "ok" | "error"

/** Состояние теста конфигурации, видимое в веб-интерфейсе. */
export interface WebUiTestRun {
    status: WebUiTestStatus
    /**
     * Идентификатор задачи: у ЛОКАЛЬНОГО теста задачи нет (поле оставлено для
     * обратной совместимости со старыми сборками).
     */
    taskId?: string
    /** Время начала запроса/выполнения. */
    startedAt?: number
    /** Время завершения прогона (ok/error). */
    finishedAt?: number
    /** Сообщение результата («конфигурация работает» либо текст ошибки). */
    message?: string
    /** Keyspace по проверенной маске в КАНДИДАТАХ, если валидация прошла. */
    keyspace?: number
    /** Мгновенная скорость hashcat мини-прогона в ИТЕРАЦИЯХ/с (H/s hashcat). */
    hcSpeed?: number
    /** КАНДИДАТЫ/с = hcSpeed / multiplier (та же единица, что supply/ETA). */
    iterRate?: number
}

/** Живой прогресс выполнения текущего чанка. */
export interface WebUiProgress {
    /** Прогресс чанка 0..100 (по КАНДИДАТАМ). */
    percentage: number
    /** Мгновенная скорость hashcat в ИТЕРАЦИЯХ/с (H/s hashcat). */
    hcSpeed: number
    /** КАНДИДАТЫ/с = hcSpeed / multiplier. */
    iterRate: number
    /** Температура устройства (°C). */
    temperature: number
    /** Абсолютная позиция в keyspace в КАНДИДАТАХ (итерации / multiplier). */
    position: number
    /** Во сколько раз счётчик hashcat больше числа КАНДИДАТОВ (AVX). */
    multiplier: number
}

/** Локальное состояние воркера. */
export type WebUiWorkerStatus = "starting" | "idle" | "busy" | "degraded"

/** Полный снапшот состояния воркера. */
export interface WebUiSnapshot {
    type: "snapshot"
    workerId: string
    /** Есть ли живое WebSocket-соединение с оркестратором. */
    orchestratorConnected: boolean
    /**
     * true — воркер пытается подключиться к оркестратору (сервер недоступен
     * или связь потеряна, идёт автоповтор с увеличивающимся интервалом).
     * Показывает в веб-интерфейсе, что воркер «переподключается», а не просто
     * офлайн.
     */
    reconnecting: boolean
    status: WebUiWorkerStatus
    chunk: WebUiChunkInfo | null
    progress: WebUiProgress | null
    lastFound: WebUiFound | null
    lastError: WebUiError | null
    gpuRetry: { count: number; max: number; inCooldown: boolean }
    /** Текущая конфигурация воркера (актуальная, из файла). */
    config: WebUiConfig
    /** true — воркер принимает новые чанки (не на паузе). Синоним config.enabled. */
    acceptingChunks: boolean
    /**
     * Находится ли воркер сейчас в рабочем окне по расписанию (true даже при
     * выключенном расписании — тогда воркер работает всегда). Для UI: показать,
     * что воркер простаивает из-за расписания, а не из-за паузы.
     */
    inSchedule: boolean
    /** Состояние последнего/текущего тестового прогона (проверка конфигурации). */
    testRun: WebUiTestRun
}

export interface WebUiFound {
    taskId: string
    hashValue: string
    mask: string
    password: string
    at: number
}

export interface WebUiError {
    kind: "gpu" | "other"
    message: string
    at: number
}

/** Частые обновления живого прогресса рендерятся через это сообщение. */
export interface WebUiProgressMessage {
    type: "progress"
    chunkId: string
    progress: WebUiProgress
}

export interface WebUiFoundMessage {
    type: "password_found"
    taskId: string
    password: string
    at: number
}

export interface WebUiErrorMessage {
    type: "error"
    kind: "gpu" | "other"
    message: string
    at: number
}

/** Актуальная конфигурация воркера (в ответ на get_config / после config_update). */
export interface WebUiConfigMessage {
    type: "config"
    config: WebUiConfig
}

/** Ошибка применения конфигурации (указан объект patch, не принятый воркером). */
export interface WebUiConfigErrorMessage {
    type: "config_error"
    message: string
}

// ── Заказы (клиентская грань аккаунта) ─────────────────────────────────────
// Локальный веб-интерфейс воркера — это ещё и площадка заказчика: отсюда можно
// войти под аккаунтом заказчика (username/password → Bearer), посмотреть баланс
// кредитов, создать заказ на взлом хеша и следить за его статусом. «Заказы»
// (потребление сети) и «Работа» (поставка мощностей) в UI разделены по разделам.
//
// Данные заказов и баланса воркер получает по REST-API оркестратора от имени
// аккаунта заказчика (Bearer-токен) и пересылает в UI через это сообщение.

/**
 * Пользовательский статус заказа (соответствует JobStatus сервера).
 * `partial` — заказ завершён, но покрытие keyspace неполное (часть диапазонов
 * abandoned): это НЕ `completed`, заказчик видит честное покрытие и возврат
 * депозита за неперебранную часть.
 */
export type WebUiOrderStatus =
    | "pending"
    | "active"
    | "completed"
    | "partial"
    | "failed"

/** Сводка заказа для списка в UI. */
export interface WebUiOrderSummary {
    id: string
    hashType: number
    hashValue: string
    mask: string
    /** КАНДИДАТЫ по маске (реальные проверяемые строки) — цена/ETA/статистика. */
    totalKeyspace: number
    /**
     * ЦИКЛЫ hashcat (`--keyspace`). В них заданы chunk.skip/limit и `--skip/--limit`;
     * сумма limit по чанкам равна этому числу. `undefined` — старый сервер.
     */
    keyspaceLoops?: number
    /** Кандидатов на один цикл (`totalKeyspace / keyspaceLoops`). */
    loopSize?: number
    status: WebUiOrderStatus
    /** Найденный пароль (если заказ завершён успешно). */
    result?: string
    /** ISO-время создания. */
    createdAt: string
    /** Прогресс 0..100 (если известен — для полного вида). */
    progress?: number | null
    /** Воркеры, которым назначались чанки заказа. */
    assignedWorkers?: string[]
    /**
     * Сколько хешей в заказе (batch-загрузка списка). Для одиночного заказа — 1.
     * Поле опционально для обратной совместимости со старыми сборками воркера.
     */
    hashCount?: number
    /**
     * Сколько хешей уже найдено (batch-заказ). Для одиночного заказа — 0 или 1.
     * Опционально для обратной совместимости.
     */
    foundCount?: number
    /**
     * Покрытие keyspace в ЦИКЛАХ: сколько реально перебрано (COMPLETED-чанки)
     * из общего числа циклов. Для `partial` percent < 100.
     */
    coverage?: {
        coveredLoops: number
        totalLoops: number
        percent: number
    }
    /** Причина терминального завершения (код) — для честной подписи в UI. */
    completionReason?: string
    /** Сколько диапазонов отброшено (ABANDONED). */
    abandonedChunks?: number
    /** true — заказчику вернулась часть депозита (полный/частичный возврат). */
    depositRefunded?: boolean
    /** Сумма возврата заказчику (0 — возврата не было). */
    refundedAmount?: number
}

/**
 * Результат batch-загрузки списка хешей (ответ оркестратора
 * `POST /api/v1/tasks/batch`, который воркер перекладывает в UI как есть).
 */
export interface WebUiBatchOrderResult {
    /** ID созданной задачи (заказа). */
    taskId: string
    /** Число УНИКАЛЬНЫХ хешей, принятых в задачу. */
    hashCount: number
    /** Сколько строк файла оказались дублями и были проигнорированы. */
    duplicatesIgnored: number
    /** КАНДИДАТЫ по маске для ОДНОГО хеша (реальные проверяемые строки). */
    keyspacePerHash: number
    /** ЦИКЛЫ hashcat (`--keyspace`) — единица нарезки (chunk.skip/limit). */
    keyspaceLoops?: number
    /** Кандидатов на один цикл (`keyspacePerHash / keyspaceLoops`). */
    loopSize?: number
    /** Депозит за весь список (КАНДИДАТЫ × hashCount), кредиты. */
    price: number
}

/** Статус локальной загрузки файла со списком хешей. */
export type WebUiBatchUploadStatus = "idle" | "uploading" | "done" | "error"

/**
 * Состояние загрузки списка хешей в локальном веб-интерфейсе воркера.
 *
 * Файл грузится НЕ через WebSocket `orders_create`, а на локальный HTTP-эндпоинт
 * воркера `POST /api/v1/batch` (multipart): воркер стримингом перекладывает тело
 * в оркестратор `POST /api/v1/tasks/batch` с account-токеном. UI показывает
 * прогресс по загруженным байтам и итоговые счётчики из ответа сервера.
 */
export interface WebUiBatchUploadState {
    status: WebUiBatchUploadStatus
    /** Имя выбранного файла. */
    fileName?: string
    /** Размер выбранного файла в байтах. */
    fileSize?: number
    /** Сколько байт уже отправлено воркеру (для прогресс-бара). */
    uploadedBytes: number
    /** Общий размер тела запроса в байтах (0 — неизвестно). */
    totalBytes: number
    /** Процент загрузки 0..100. */
    percent: number
    /** Результат сервера после успешного создания batch-заказа. */
    result?: WebUiBatchOrderResult
    /** Понятная ошибка (в т.ч. превышение `BATCH_MAX_BYTES`). */
    error?: string
}

/**
 * Страница найденных пар заказа (ответ оркестратора
 * `GET /api/v1/tasks/:id/results`, который воркер отдаёт в UI как есть).
 */
export interface WebUiOrderResultPage {
    /** Сколько хешей в задаче. */
    hashCount: number
    /** Сколько хешей уже найдено. */
    foundCount: number
    /** Найденные пары в формате `hash:password`. */
    items: string[]
    /** Offset следующей страницы или null, если найдено всё. */
    nextOffset: number | null
    /** Покрытие keyspace в ЦИКЛАХ (перебрано/всего) + процент. */
    coverage?: {
        coveredLoops: number
        totalLoops: number
        percent: number
    }
    /** Причина завершения (код). */
    completionReason?: string
    /** Сколько диапазонов отброшено (ABANDONED). */
    abandonedChunks?: number
    /** true — заказчику вернулась часть депозита. */
    depositRefunded?: boolean
    /** Сумма возврата заказчику. */
    refundedAmount?: number
}

/** Репутация аккаунта-заказчика. */
export interface WebUiReputation {
    score: number
    tasksCreated: number
    tasksCompleted: number
    tasksCancelled: number
    totalSpent: number
}

/** Состояние площадки заказов, отправляемое в UI. */
export interface WebUiOrdersState {
    /** true — пользователь вошёл под аккаунтом заказчика (Bearer активен). */
    authenticated: boolean
    /** Имя пользователя (handle), под которым выполнен вход. */
    username?: string
    /** accountId вошедшего аккаунта. */
    accountId?: string
    /** Баланс кредитов аккаунта-заказчика (null — не удалось получить). */
    balance: number | null
    /** Репутация заказчика (null — не удалось получить). */
    reputation: WebUiReputation | null
    /** Заказы аккаунта (новые сверху). */
    orders: WebUiOrderSummary[]
    /** Заработок воркера (этот же аккаунт как поставщик мощностей), кредиты. */
    workerEarnings: number | null
    /** true — идёт запрос к оркестратору. */
    loading: boolean
    /** Текст последней ошибки (если была). */
    error: string | null
    /** Время последнего успешного обновления. */
    fetchedAt: number
}

/** Параметры нового заказа, создаваемого из веб-интерфейса. */
export interface WebUiCreateOrderRequest {
    hashType: number
    hashValue: string
    mask: string
}

/**
 * ПРЕДВАРИТЕЛЬНЫЙ РАСЧЁТ стоимости заказа (предпросмотр цены ДО размещения).
 * Заказчик видит цену на этапе планирования, до списания депозита. Считает
 * оркестратор по той же формуле, что и реальный депозит (`POST /api/v1/jobs/estimate`):
 * keyspace (КАНДИДАТЫ по маске; не base loops `hashcat --keyspace`) × сложность × дефицит.
 * Дополнительно к цене оценка несёт ОЦЕНКУ ВРЕМЕНИ (ETA): demand/supply
 * пробрасываются из той же связки расчёта, что и множитель дефицита.
 */
export interface WebUiOrderEstimate {
    /** Итоговая цена (депозит) в кредитах. */
    price: number
    /** КАНДИДАТЫ по маске (реальные проверяемые строки) — единица цены/ETA. */
    totalKeyspace: number
    /**
     * ЦИКЛЫ hashcat (`--keyspace`) — единица нарезки (chunk.skip/limit).
     * Не влияет на цену, но заказчик видит, на сколько диапазонов режется работа.
     */
    keyspaceLoops?: number
    /** Кандидатов на один цикл (`totalKeyspace / keyspaceLoops`). */
    loopSize?: number
    hashType: number
    mask: string
    /** Текущий множитель дефицита (1 — фолбэк на статическую базу). */
    scarcityFactor: number
    /**
     * Спрос на hashmode в КАНДИДАТАХ: оставшийся keyspace ожидающих
     * задач (PENDING/IN_PROGRESS) + прибытие новых задач за ~15 мин
     * (см. `server/domain/scarcity.ts`).
     */
    demand: number
    /**
     * Предложение по hashmode: сумма последних известных фактических скоростей
     * воркеров в КАНДИДАТАХ/с (см. `server/domain/scarcity.ts`).
     */
    supply: number
    /**
     * Оценка времени выполнения заказа в секундах:
     *   eta = supply > 0 ? (demand + totalKeyspace) / supply : null
     * (стоящая в очереди работа + эта задача) / фактическая скорость пула.
     * null — предложение неизвестно/0, ETA невычислима.
     */
    etaSeconds: number | null
    /**
     * Источник ETA: 'measured' — по фактическим скоростям воркеров (supply > 0);
     * null — предложения нет, ETA невычислима (фолбэк, как factor = 1 на пустом пуле).
     */
    etaSource: "measured" | null
    /**
     * Готовые (`idle`) узлы, по которым ЕСТЬ метрики на этом hashmode — именно их
     * мощность формирует `supply`/ETA. Справочное поле: саму формулу ETA не меняет.
     */
    knownReadyNodes: number
    /**
     * Готовые (`idle`) узлы БЕЗ метрик на этом hashmode. Их мощность в supply/ETA
     * не входит (ещё не измерена), поэтому реальное время может быть меньше
     * оценки — UI показывает это как «может быть быстрее».
     */
    unknownReadyNodes: number
    /** Базовая цена БЕЗ динамического множителя дефицита. */
    basePrice: number
}

/**
 * Параметры ЛОКАЛЬНОГО теста конфигурации (всё необязательно — воркер
 * подставит дефолты: MD5("hello"), маска `?d?d?d`, ~1000 итераций).
 *
 * Имя типа сохранено ради совместимости протокола; семантика — локальный
 * прогон hashcat на воркере (см. `HashcatLocalTestRunner`), а не задача на
 * сервере.
 */
export interface WebUiTestChunkRequest {
    hashType?: number
    hashValue?: string
    mask?: string
    /** Размер мини-прогона в ИТЕРАЦИЯХ (единицы keyspace); по умолчанию 1000. */
    size?: number
}

/** Воркер не смог запустить тестовый прогон (занят, нет связи с оркестратором и т.п.). */
export interface WebUiTestErrorMessage {
    type: "test_error"
    message: string
}

/** Состояние площадки заказов (ответ на любое orders_*-действие и refresh). */
export interface WebUiOrdersStateMessage {
    type: "orders_state"
    state: WebUiOrdersState
}

/** Результат предварительной оценки стоимости заказа (в ответ на orders_estimate). */
export interface WebUiEstimateMessage {
    type: "orders_estimate"
    /** Оценка; null — не удалось посчитать (см. `error`). */
    estimate: WebUiOrderEstimate | null
    /** Понятный текст ошибки (невалидная маска/занят/нет связи). */
    error?: string
}

/**
 * Параметры ПЛАТНОГО ЗАМЕРА МОЩНОСТИ ПУЛА (pool probe) для hashmode, по
 * которому ещё нет данных (`POST /api/v1/pool/probe`). Замер — покупательское
 * действие: оркестратор списывает депозит с баланса аккаунта заказчика по
 * общей формуле цены, создаёт мини-задачу и измеряет фактическую скорость пула.
 */
export interface WebUiProbeRequest {
    /** Целевой hash-mode hashcat (как у заказа). */
    hashType: number
    /** Хеш для пробной задачи (валидируется оркестратором под hashmode). */
    hashValue: string
    /**
     * Маска пробной задачи. Необязательна: если не задана, оркестратор сам
     * подбирает цифровую маску (`?d…`) под ~30–120 с работы пула. UI маску
     * заказа НЕ передаёт — это отдельный, короткий замер.
     */
    mask?: string
}

/** Откуда взят результат замера: известные метрики / TTL-кэш / реальный замер. */
export type WebUiProbeSource = "known" | "cache" | "probe"

/**
 * Результат платного замера мощности пула. Это ТОЛЬКО проброс ответа
 * `POST /api/v1/pool/probe` в протокол веб-интерфейса: воркер не пересчитывает
 * скорость и не меняет экономику.
 */
export interface WebUiProbeState {
    /** Целевой hash-mode (в REST-ответе — `hashmode`). */
    hashType: number
    /**
     * Мощность пула на hashmode в ИТЕРАЦИЯХ/с — та же единица, что у множителя
     * дефицита и ETA (`supply` в WebUiOrderEstimate).
     */
    poolSpeed: number
    /** Сколько progress-семплов усреднено (0 — данных нет). */
    samples: number
    /** Источник результата. */
    source: WebUiProbeSource
    /** Сколько кредитов списано ЭТИМ запросом (0 — замер не требовался). */
    charged: number
    /** Сколько кредитов возвращено (0 — списание не откатывалось). */
    refunded: number
    /** ID пробной задачи (если создавалась). */
    taskId?: string
    /** До какого момента результат закэширован (ISO); нет без кэша. */
    cachedUntil?: string
    /**
     * Причина, по которой замер не состоялся (нет воркеров под hashmode /
     * таймаут). В этом случае оркестратор вернул депозит (`refunded > 0`).
     */
    error?: string
}

/**
 * Результат платного замера мощности пула (в ответ на `orders_probe`).
 * `probe: null` — запрос не выполнен на уровне транспорта/валидации
 * (см. `error`); заполненный `probe` с `error` внутри — замер не состоялся
 * (нет воркеров, депозит возвращён).
 */
export interface WebUiProbeMessage {
    type: "orders_probe"
    probe: WebUiProbeState | null
    /** Понятный текст ошибки (нет связи/валидация/402/403/429). */
    error?: string
}

// ── Пул (состояние сети и экономика по hashmode) ────────────────────────────
// Раздел «Пул» показывает поставку мощностей сети целиком (не только этого
// воркера): сколько узлов готово/занято, какая мощность доступна по каждому
// hashmode, насколько она стабильна (волатильность за 24 ч) и сколько воркер
// получает за работу (коэффициенты сложности/дефицита, цена итерации, supply).
//
// Данные воркер получает из REST-API оркестратора `GET /api/v1/pool/stats`
// по своему worker API-ключу (`X-API-Key`) и пересылает в UI как есть — без
// пересчёта экономики на стороне воркера.

/** Статистика и экономика одного hashmode (соответствует HashmodeStats сервера). */
export interface WebUiPoolHashmodeStats {
    /** Читаемое название hashmode (SHA256, MD5, …). */
    label: string
    /** Время последнего снапшота метрик/истории по hashmode (ISO). */
    updatedAt: string
    /**
     * Мощность ГОТОВЫХ воркеров в ИТЕРАЦИЯХ/с (keyspace-единицы/с:
     * `Σ hcSpeed / multiplier`). НЕ хеши/с — с бенчмарком/RTX не сравнивается.
     */
    availablePowerIterPerSec: number
    /** Мощность ЗАНЯТЫХ воркеров в ИТЕРАЦИЯХ/с (`Σ hcSpeed / multiplier`). */
    busyPowerIterPerSec: number
    /** Суммарная мощность пула в ИТЕРАЦИЯХ/с (available + busy). */
    poolPowerIterPerSec: number
    /**
     * Средняя мощность за 24 ч в ИТЕРАЦИЯХ/с (при недостатке истории — текущая
     * `availablePowerIterPerSec`). История парсится с backward-compat
     * (`totalPowerIterPerSec ?? totalPower`), поэтому накопленные записи не теряются.
     */
    averagePowerIterPerSec24h: number
    /** Волатильность мощности (итераций/с) за 24 ч, целые проценты. */
    powerVolatility24hPercent: number
    /** Сколько воркеров по hashmode готовы к работе. */
    readyWorkers: number
    /** Сколько воркеров по hashmode заняты работой. */
    busyWorkers: number
    /** Базовый бенчмарк-коэффициент сложности (якорь 1400 / SHA2-256 = 1.0). */
    baseComplexity: number
    /** Текущий рыночный множитель дефицита (1 — фолбэк на статику). */
    marketFactor: number
    /** Доход воркера за 1 ИТЕРАЦИЮ по статической базе (кредиты). */
    basePricePerIteration: number
    /** Доход воркера за 1 ИТЕРАЦИЮ с текущим множителем дефицита (кредиты). */
    marketPricePerIteration: number
    /** Предложение по hashmode в ИТЕРАЦИЯХ/с. */
    supply: number
    /**
     * Замеренная мощность по hashmode в ХЕШАХ/с: Σ hcSpeed воркеров
     * (ready+busy с метриками на этот hashmode). НЕ делится на multiplier —
     * это та величина, которая сравнима с бенчмарком (хеши/с).
     */
    hashesPerSec: number
    /**
     * Мощность hashmode в эквиваленте RTX 4070 Super (количество карт):
     * `hashesPerSec / speed_hs` бенчмарка. null — бенчмарка для hashmode нет.
     */
    rtxEquivalent: number | null
    /**
     * Время последнего ИЗВЕСТНОГО замера по hashmode (мс, Unix epoch; максимум
     * `updatedAt` по ВСЕМ persisted-состояниям, включая офлайн-воркеров).
     * null — замеров нет / время неизвестно. UI показывает возраст
     * («N мин/ч/дн назад») и цвет: ≤24 ч — зелёный, 24 ч–7 дн — жёлтый,
     * >7 дн — красный, неизвестно — серый.
     */
    lastMeasuredAt: number | null
    /**
     * Последняя известная мощность hashmode в ИТЕРАЦИЯХ/с (`Σ hcSpeed / multiplier`
     * по всем persisted-состояниям, включая офлайн). Оценка «по последним
     * замерам»: в текущие available/supply/ETA не входит.
     */
    lastKnownPowerIterPerSec: number
    /** Последняя известная мощность hashmode в ХЕШАХ/с (`Σ hcSpeed`, без multiplier). */
    lastKnownHashesPerSec: number
}

/** Состояние пула, отправляемое в UI. */
export interface WebUiPoolState {
    /** Воркеры в статусе idle (готовы взять работу). */
    readyNodes: number
    /** Воркеры в статусе busy (заняты работой). */
    busyNodes: number
    /**
     * Подключённые воркеры НА ПАУЗЕ (config.enabled=false / вне окна
     * расписания). `readyNodes`/available-мощность/supply их НЕ включают —
     * раньше они ошибочно числились готовыми и завышали сводку пула.
     */
    pausedWorkers: number
    /** Коэффициент вариации числа активных узлов за 24 ч. */
    nodeCountVolatility24h: number
    /**
     * Мощность пула в эквиваленте RTX 4070 Super (количество карт) — среднее
     * `rtxEquivalent` по hashmode с известным бенчмарком и hashesPerSec > 0.
     * null — нечего усреднять (нет измеримых режимов).
     */
    rtxEquivalentTotal: number | null
    /** Статистика и экономика по hashmode (ключ — hashmode hashcat). */
    byHashmode: Record<number, WebUiPoolHashmodeStats>
    /** true — идёт запрос к оркестратору. */
    loading: boolean
    /** Текст последней ошибки (если была). */
    error: string | null
    /** Время последнего успешного обновления. */
    fetchedAt: number
}

/** Сообщение с состоянием пула (ответ на pool_refresh и при подключении UI). */
export interface WebUiPoolStateMessage {
    type: "pool_state"
    state: WebUiPoolState
}

/** Короткое имя сообщения пула (синоним WebUiPoolStateMessage). */
export type WebUiPoolMessage = WebUiPoolStateMessage

// ── Устройства вычислений (hashcat -I) ──────────────────────────────────────
// Раздел «Настройки» → «Устройства вычислений»: воркер перечисляет реальные
// устройства локального hashcat (`hashcat -I`) и отдаёт их в UI. Оператор
// выбирает ВСЕ устройства (авто, `deviceIds = []`) или конкретные (ID из
// списка → hashcat `-d/--backend-devices`). Само перечисление — read-only:
// воркер не меняет состояние hashcat, только читает backend information mode.

/** Одно устройство, доступное локальному hashcat. */
export interface WebUiDeviceInfo {
    /** Backend Device ID — тот же ID, что принимает hashcat `-d`. */
    id: number
    /** Бэкенд: `CUDA` или `OpenCL`. */
    backend: string
    /** Тип: `GPU` / `CPU` / `FPGA` / `DSP`. */
    type: string
    /** Имя устройства. */
    name: string
    /** Производитель (если известно). */
    vendor?: string
    /** Количество процессоров/ядер. */
    processorCount?: number
    /** Частота, МГц. */
    clockMhz?: number
    /** Объём памяти, МБ. */
    memoryTotalMb?: number
    /** Свободно памяти, МБ. */
    memoryFreeMb?: number
    /** PCI-адрес (BDF), если известен. */
    pciBus?: string
    /** Псевдоним ID в другом бэкенде (`Alias: #N`). */
    alias?: number
}

/** Состояние списка устройств вычислений, отправляемое в UI. */
export interface WebUiDevicesState {
    /** Доступные устройства (отсортированы по ID). */
    devices: WebUiDeviceInfo[]
    /** true — идёт `hashcat -I` (перечисление в полёте). */
    loading: boolean
    /** Текст последней ошибки перечисления (hashcat не найден/таймаут/exit != 0). */
    error: string | null
    /** Время последнего успешного/завершённого перечисления (мс Unix epoch; 0 — ещё не было). */
    fetchedAt: number
}

/** Сообщение со списком устройств (ответ на devices_refresh и при подключении UI). */
export interface WebUiDevicesStateMessage {
    type: "devices_state"
    state: WebUiDevicesState
}

/** Сообщения воркера → веб-интерфейс. */
export type WebUiServerMessage =
    | WebUiSnapshot
    | WebUiProgressMessage
    | WebUiFoundMessage
    | WebUiErrorMessage
    | WebUiConfigMessage
    | WebUiConfigErrorMessage
    | WebUiTestErrorMessage
    | WebUiOrdersStateMessage
    | WebUiEstimateMessage
    | WebUiProbeMessage
    | WebUiPoolStateMessage
    | WebUiDevicesStateMessage

/** Сообщения веб-интерфейса → воркер. Статус воркера — только читается.
 *  Конфигурацию UI может изменять: `config_update` применяется сразу, без
 *  перезапуска (см. shared/workerConfig.ts).
 *
 *  Заказы (`orders_*`) — клиентская грань аккаунта: вход/регистрация заказчика,
 *  баланс кредитов, создание и отмена заказов. Воркер-процесс проксирует эти
 *  действия в REST-API оркестратора от имени аккаунта заказчика. */
export type WebUiClientMessage =
    | { type: "ping" }
    | { type: "get_snapshot" }
    | { type: "get_config" }
    | { type: "config_update"; patch: WebUiConfigPatch }
    // ЛОКАЛЬНЫЙ тест конфигурации: воркер сам запускает hashcat на месте
    // (`--keyspace` + мини-прогон ~1000 итераций). Оркестратор НЕ участвует —
    // ни задач, ни чанков, ни депозитов (см. HashcatLocalTestRunner).
    | { type: "run_test_chunk"; request?: WebUiTestChunkRequest }
    // ── Заказы / аккаунт заказчика ──
    | { type: "orders_login"; username: string; password: string }
    | { type: "orders_register"; username: string; password: string }
    | { type: "orders_logout" }
    | { type: "orders_refresh" }
    | { type: "orders_create"; order: WebUiCreateOrderRequest }
    | { type: "orders_cancel"; jobId: string }
    | { type: "orders_estimate"; hashType: number; mask: string }
    | { type: "orders_probe"; request: WebUiProbeRequest }
    // ── Пул: состояние сети и экономика по hashmode ──
    | { type: "pool_refresh" }
    // ── Устройства вычислений: перечислить доступные устройства hashcat ──
    | { type: "devices_refresh" }
