// webui/src/lib/workerStore.svelte.ts
// Хранилище состояния дашборда воркера (Svelte 5 runes в модуле .svelte.ts).
// Подключается к локальному WebSocket воркера (`/ws`) и разбирает сообщения
// протокола shared/webUiProtocol.ts в реактивное состояние для компонентов.

import type {
    WebUiServerMessage,
    WebUiSnapshot,
    WebUiProgress,
    WebUiFound,
    WebUiError,
    WebUiConfig,
    WebUiConfigPatch,
    WebUiClientMessage,
    WebUiTestRun,
    WebUiTestChunkRequest,
    WebUiOrdersState,
    WebUiOrderEstimate,
    WebUiCreateOrderRequest,
    WebUiProbeRequest,
    WebUiProbeState,
    WebUiPoolState,
    WebUiDevicesState,
} from "../../../shared/webUiProtocol"
import {
    chooseDeviceBackend,
    groupDeviceList,
    selectAllPhysicalDevices,
    toggleGroupSelection,
    type DeviceGroup,
} from "./devices"

/** Реактивное состояние дашборда. Все поля изменяются присваиванием свойств. */
export const state = $state<{
    /** Статус соединения самого веб-интерфейса с воркером. */
    uiConnected: boolean
    /** Последний полный снапшот состояния воркера. */
    snapshot: WebUiSnapshot | null
    /** Живой прогресс текущего чанка (обновляется часто, сообщением `progress`). */
    liveProgress: WebUiProgress | null
    /** Последняя находка пароля. */
    lastFound: WebUiFound | null
    /** Последняя ошибка воркера. */
    lastError: WebUiError | null
    /** Актуальная конфигурация воркера (из снапшота или сообщения `config`). */
    config: WebUiConfig | null
    /** true — воркер принимает новые чанки (не на паузе). */
    acceptingChunks: boolean
    /** Находится ли воркер в рабочем окне по расписанию (true — всегда, если расписание выключено). */
    inSchedule: boolean
    /** Последняя ошибка применения конфигурации (если была). */
    configError: string | null
    /** Состояние тестового прогона (проверка конфигурации) из снапшота. */
    testRun: WebUiTestRun | null
    /** Ошибка запуска теста (например, воркер занят). */
    testError: string | null
    /** Состояние площадки заказов (клиентская грань аккаунта). */
    orders: WebUiOrdersState | null
    /** Результат предварительной оценки стоимости заказа (предпросмотр цены). */
    estimate: WebUiOrderEstimate | null
    /** true — запрос оценки в полёте (показываем «считаем…»). */
    estimateLoading: boolean
    /** Текст ошибки последней оценки (невалидная маска / занят / нет связи). */
    estimateError: string | null
    /** Последний результат ПЛАТНОГО замера мощности пула (pool probe). */
    probe: WebUiProbeState | null
    /** true — замер в полёте (показываем «замер идёт…»). */
    probeLoading: boolean
    /** Текст ошибки последнего замера (нет связи/402/403/429/нет воркеров). */
    probeError: string | null
    /** Состояние пула: узлы, мощность и экономика по hashmode. */
    pool: WebUiPoolState | null
    /** Доступные устройства вычислений hashcat (`hashcat -I`). */
    devices: WebUiDevicesState | null
}>({
    uiConnected: false,
    snapshot: null,
    liveProgress: null,
    lastFound: null,
    lastError: null,
    config: null,
    acceptingChunks: true,
    inSchedule: true,
    configError: null,
    testRun: null,
    testError: null,
    orders: null,
    estimate: null,
    estimateLoading: false,
    estimateError: null,
    probe: null,
    probeLoading: false,
    probeError: null,
    pool: null,
    devices: null,
})

let socket: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | undefined

/** Адрес локального WS воркера: `ws(s)://<источник>/ws`. */
function wsEndpoint(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${window.location.host}/ws`
}

function connect(): void {
    socket = new WebSocket(wsEndpoint())
    socket.onopen = () => {
        state.uiConnected = true
        // Сразу тянем состояние площадки заказов (заказы + баланс + репутация).
        // Сервер сам пришлёт `orders_state`, даже если аккаунт ещё не выбран.
        send({ type: "orders_refresh" })
        // И состояние пула (узлы/мощность/экономика по hashmode).
        send({ type: "pool_refresh" })
        // Список доступных устройств hashcat (`hashcat -I`, кэш воркера).
        send({ type: "devices_refresh" })
    }
    socket.onmessage = (event: MessageEvent) => {
        try {
            const msg = JSON.parse(event.data as string) as WebUiServerMessage
            handle(msg)
        } catch {
            // Игнорируем невалидные сообщения
        }
    }
    socket.onerror = () => {
        socket?.close()
    }
    socket.onclose = () => {
        state.uiConnected = false
        socket = null
        // Автопереподключение к локальному воркер-серверу
        reconnectTimer = setTimeout(connect, 2000)
    }
}

function handle(msg: WebUiServerMessage): void {
    switch (msg.type) {
        case "snapshot":
            state.snapshot = msg
            state.liveProgress = msg.progress
            state.lastFound = msg.lastFound
            state.lastError = msg.lastError
            state.config = msg.config
            state.acceptingChunks = msg.acceptingChunks
            state.inSchedule = msg.inSchedule
            state.testRun = msg.testRun
            break
        case "config":
            state.config = msg.config
            state.acceptingChunks = msg.config.enabled
            state.configError = null
            break
        case "config_error":
            state.configError = msg.message
            break
        case "progress":
            state.liveProgress = msg.progress
            break
        case "password_found":
            if (state.snapshot) {
                // Протокол `password_found` несёт только taskId/password/at.
                // Хеш и маску берём из текущего чанка той же задачи (если он есть).
                const chunk = state.snapshot.chunk
                const sameTask = chunk !== null && chunk.taskId === msg.taskId
                state.lastFound = {
                    taskId: msg.taskId,
                    password: msg.password,
                    at: msg.at,
                    hashValue: sameTask ? chunk.hashValue : "",
                    mask: sameTask ? chunk.mask : "",
                }
            }
            break
        case "error":
            state.lastError = { kind: msg.kind, message: msg.message, at: msg.at }
            break
        case "test_error":
            state.testError = msg.message
            break
        case "orders_state":
            state.orders = msg.state
            break
        case "orders_estimate":
            // Результат предварительной оценки стоимости (предпросмотр цены).
            state.estimate = msg.estimate
            state.estimateLoading = false
            state.estimateError = msg.error ?? null
            break
        case "orders_probe":
            // Результат платного замера мощности пула. Ошибка может быть двух
            // видов: транспортная (`msg.error`, проба не выполнена) и
            // структурированная (`msg.probe.error` — замер не состоялся, нет
            // воркеров, депозит возвращён). Пробу сохраняем в любом случае,
            // чтобы UI видел refunded.
            state.probe = msg.probe
            state.probeLoading = false
            state.probeError = msg.probe?.error ?? msg.error ?? null
            break
        case "pool_state":
            // Состояние пула: узлы, мощность и экономика по hashmode.
            state.pool = msg.state
            break
        case "devices_state":
            // Доступные устройства вычислений hashcat (`hashcat -I`).
            state.devices = msg.state
            break
    }
}

/** Запуск подключения к локальному WS воркера. Вызывается при монтировании. */
export function start(): void {
    connect()
    // Периодический опрос заказов (активные тики только при наличии активных заказов).
    startOrdersPolling()
}

/** Остановка (например, при размонтировании в тестах). */
export function stop(): void {
    stopOrdersPolling()
    if (reconnectTimer) clearTimeout(reconnectTimer)
    socket?.close()
    socket = null
}

/** Запросить у воркера актуальную конфигурацию (ответ придёт сообщением `config`). */
export function getConfig(): void {
    send({ type: "get_config" })
}

/**
 * Отправить воркеру частичное изменение конфигурации. Применяется сразу,
 * без перезапуска (см. shared/workerConfig.ts).
 */
export function sendConfig(patch: WebUiConfigPatch): void {
    state.configError = null
    send({ type: "config_update", patch })
}

/**
 * Запустить ЛОКАЛЬНЫЙ тест конфигурации «здесь и сейчас»: воркер сам прогоняет
 * hashcat (`--keyspace` + мини-прогон ~1000 итераций), оркестратор не участвует
 * — задач/чанков/депозитов нет. Результат (ok/ошибка + скорость) придёт в
 * снапшоте (`testRun`), отказ запуска — сообщением `test_error`.
 */
export function requestTest(request: WebUiTestChunkRequest): void {
    state.testError = null
    send({ type: "run_test_chunk", request })
}

/** Отправка сообщения веб-интерфейса → воркер. */
function send(msg: WebUiClientMessage): void {
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(msg))
    }
}

// ── Автообновление списка заказов (polling) ─────────────────────────────────
// Раньше orders_state приходил только в ответ на явное orders_refresh/orders_*
// действие — статус/прогресс заказов без ручной перезагрузки страницы не
// обновлялся. Теперь раз в ORDERS_POLL_INTERVAL_MS шлём orders_refresh, пока
// аккаунт заказчика вошёл И есть активные (pending/active) заказы. Ответ придёт
// сообщением orders_state и обновит state.orders — переход «в работе/ожидает»
// → «выполнен/провал» станет виден автоматически.

const ORDERS_POLL_INTERVAL_MS = 7000
let ordersPollTimer: ReturnType<typeof setInterval> | undefined

/** Есть ли хотя бы один активный (pending/active) заказ в заданном состоянии. */
function hasActiveOrders(orders: WebUiOrdersState | null): boolean {
    return orders?.orders.some((o) => o.status === "pending" || o.status === "active") ?? false
}

/** Один «тик» периодического опроса. Ничего не шлёт, если условия не выполнены. */
function maybePollOrders(): void {
    // Не шлём опрос, когда вкладка/дашборд не в фокусе (экономия трафика).
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return
    // Нужен вошедший аккаунт заказчика и хотя бы один активный заказ.
    if (!state.orders?.authenticated || !hasActiveOrders(state.orders)) return
    // Не плодим параллельные запросы: если предыдущий ещё в полёте — пропускаем тик.
    if (state.orders.loading) return
    // Ответ придёт асинхронно сообщением orders_state и обновит state.orders.
    send({ type: "orders_refresh" })
}

/** Запустить периодический опрос (идемпотентно — не плодит несколько таймеров). */
function startOrdersPolling(): void {
    if (ordersPollTimer) return // уже запущен
    ordersPollTimer = setInterval(maybePollOrders, ORDERS_POLL_INTERVAL_MS)
}

/** Остановить периодический опрос и не оставлять висящий таймер. */
function stopOrdersPolling(): void {
    if (ordersPollTimer) {
        clearInterval(ordersPollTimer)
        ordersPollTimer = undefined
    }
}

// ── Площадка заказов (клиентская грань аккаунта) ────────────────────────────
// Эти действия отправляют сообщения воркеру; результат приходит асинхронно
// сообщением `orders_state`, поэтому возвращаемое значение не используется.

/** Запросить свежее состояние площадки заказов (заказы + баланс + репутация). */
export function ordersRefresh(): void {
    if (state.orders) state.orders = { ...state.orders, loading: true, error: null }
    send({ type: "orders_refresh" })
}

/** Войти под аккаунтом заказчика. */
export function ordersLogin(username: string, password: string): void {
    if (state.orders) state.orders = { ...state.orders, loading: true, error: null }
    send({ type: "orders_login", username, password })
    // После входа возобновляем периодический опрос (если он был остановлен logout).
    startOrdersPolling()
}

/** Зарегистрировать аккаунт заказчика и сразу войти под ним. */
export function ordersRegister(username: string, password: string): void {
    if (state.orders) state.orders = { ...state.orders, loading: true, error: null }
    send({ type: "orders_register", username, password })
    // После регистрации/входа возобновляем периодический опрос.
    startOrdersPolling()
}

/** Выйти из аккаунта заказчика. */
export function ordersLogout(): void {
    if (state.orders) state.orders = { ...state.orders, loading: true, error: null }
    // При выходе останавливаем опрос — активных заказов больше не видно, таймер не нужен.
    stopOrdersPolling()
    // Результат замера принадлежит сессии заказчика — сбрасываем.
    state.probe = null
    state.probeLoading = false
    state.probeError = null
    send({ type: "orders_logout" })
}

/** Создать заказ (депозит списывается с баланса аккаунта заказчика). */
export function ordersCreate(order: WebUiCreateOrderRequest): void {
    if (state.orders) state.orders = { ...state.orders, loading: true, error: null }
    send({ type: "orders_create", order })
    // Новый заказ — гарантируем, что опрос активен, чтобы следить за его прогрессом.
    startOrdersPolling()
}

/** Отменить заказ и вернуть депозит на баланс. */
export function ordersCancel(jobId: string): void {
    if (state.orders) state.orders = { ...state.orders, loading: true, error: null }
    send({ type: "orders_cancel", jobId })
}

/**
 * Запросить предварительную оценку стоимости заказа (предпросмотр цены ДО
 * размещения). Результат придёт сообщением `orders_estimate` (см. handle()).
 */
export function requestEstimate(hashType: number, mask: string): void {
    state.estimateLoading = true
    state.estimateError = null
    send({ type: "orders_estimate", hashType, mask })
}

/**
 * Запросить ПЛАТНЫЙ замер мощности пула для hashmode без данных
 * (`POST /api/v1/pool/probe` через воркер). Депозит списывается с баланса
 * аккаунта заказчика; при отсутствии воркеров оркестратор вернёт его.
 * Результат придёт сообщением `orders_probe` (см. handle()).
 */
export function requestProbe(request: WebUiProbeRequest): void {
    state.probe = null
    state.probeLoading = true
    state.probeError = null
    send({ type: "orders_probe", request })
}

// ── Пул (состояние сети и экономика по hashmode) ─────────────────────────────

/**
 * Запросить свежее состояние пула (узлы, мощность и экономика по hashmode).
 * Результат придёт асинхронно сообщением `pool_state` (см. handle()).
 */
export function poolRefresh(): void {
    if (state.pool) state.pool = { ...state.pool, loading: true, error: null }
    send({ type: "pool_refresh" })
}

// ── Устройства вычислений (hashcat -I) ──────────────────────────────────────

/** Запросить у воркера свежий список устройств (`hashcat -I`). */
export function devicesRefresh(): void {
    if (state.devices) state.devices = { ...state.devices, loading: true, error: null }
    send({ type: "devices_refresh" })
}

/**
 * Применить явный набор ID устройств (hashcat `-d`). В отличие от прежней
 * версии НЕ сворачиваем «выбраны все» в пустой массив: пустой `deviceIds` —
 * это «авто» (hashcat сам решает, какие backend-устройства брать), а явный
 * список нужен, чтобы «все» действительно означало все физические устройства
 * и не смешивало CUDA/OpenCL-алиасы.
 */
function applyDeviceSelection(ids: number[]): void {
    sendConfig({
        hashcat: { deviceIds: [...new Set(ids)].sort((a, b) => a - b) },
    })
}

/**
 * Переключить ФИЗИЧЕСКОЕ устройство (группу backend-алиасов, напр. CUDA #1 +
 * OpenCL #3). `preferredId` — какой backend включить, если группа была снята.
 * В авто-режиме стартуем со всех групп; явный выбор других групп сохраняется.
 */
export function toggleDevice(groupIds: number[], preferredId: number): void {
    const devices = state.devices?.devices ?? []
    if (devices.length === 0) return
    const groups = groupDeviceList(devices)
    const current = state.config?.hashcat.deviceIds ?? []
    applyDeviceSelection(
        toggleGroupSelection(groups, current, groupIds, preferredId),
    )
}

/**
 * Явно выбрать backend для физического устройства (CUDA #1 или OpenCL #3).
 * Остальные группы сохраняют свой выбор; в авто-режиме они становятся
 * явными каноническими ID (чтобы конфигурация была однозначной).
 */
export function selectDeviceBackend(
    group: DeviceGroup,
    deviceId: number,
): void {
    const devices = state.devices?.devices ?? []
    if (devices.length === 0) return
    const groups = groupDeviceList(devices)
    const current = state.config?.hashcat.deviceIds ?? []
    applyDeviceSelection(
        chooseDeviceBackend(groups, current, group.key, deviceId),
    )
}

/**
 * Выбрать ВСЕ физические устройства. Для каждой группы сохраняем уже
 * выбранный backend, а если группа не была выбрана — её канонический ID.
 */
export function selectAllDevices(): void {
    const devices = state.devices?.devices ?? []
    if (devices.length === 0) return
    const groups = groupDeviceList(devices)
    const current = state.config?.hashcat.deviceIds ?? []
    applyDeviceSelection(selectAllPhysicalDevices(groups, current))
}

/** Выбрать ТОЛЬКО одно backend-устройство (явный `-d <id>`). */
export function selectOnlyDevice(deviceId: number): void {
    applyDeviceSelection([deviceId])
}
