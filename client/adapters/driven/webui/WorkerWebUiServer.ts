// client/adapters/driven/webui/WorkerWebUiServer.ts
//
// Локальный веб-сервер воркера: раздаёт статичный SPA (webui/dist) и по пути
// `/ws` отдаёт live-статус воркера по WebSocket (протокол shared/webUiProtocol.ts).
//
// Статус — только чтение (`ping`/`get_snapshot`). Конфигурация воркера читается
// и изменяется: `get_config` / `config_update` → вызывает `configAccess.applyConfig`
// (см. shared/workerConfig.ts); изменения применяются без перезапуска.
//
// Поиск каталога со статикой повторяет паттерн hashcatLocator (см.
// client/adapters/driven/hashcat/hashcatLocator.ts):
//  1) переменная окружения WEBUI_DIR        — явный путь (override/отладка)
//  2) BUNDLE_DIR/webui                      — каталог бандла, заданный вручную
//  3) <каталог запущенного воркера>/webui   — релизный бандл (рядом с бинарём)
//  4) ../../webui/dist из исходников        — dev-режим (`bun run`)

import { existsSync, statSync } from "fs";
import { dirname, join, resolve } from "path";
import { workerLogger } from "../../../../shared/logger";
import { createDefaultWorkerConfig } from "../../../../shared/workerConfig";
import {
    WebUiServerMessage,
    WebUiSnapshot,
    WebUiProgress,
    WebUiFound,
    WebUiError,
    WebUiClientMessage,
    WebUiConfig,
    WebUiConfigPatch,
    WebUiTestChunkRequest,
    WebUiOrdersState,
    WebUiCreateOrderRequest,
    WebUiOrderEstimate,
    WebUiProbeRequest,
    WebUiProbeState,
    WebUiPoolState,
    WebUiDevicesState,
} from "../../../../shared/webUiProtocol";
import type { ServerWebSocket } from "bun";

/**
 * Доступ воркера к конфигурации (реализуется в client/index.ts через
 * WorkerConfigFileStore). Держим WorkerWebUiServer развязанным с хранилищем.
 */
export interface WorkerConfigAccess {
    /** Текущая конфигурация (JSON-копия). */
    getConfig(): WebUiConfig
    /** Применить частичное обновление конфигурации. */
    applyConfig(
        patch: unknown,
    ):
        | { ok: true; config: WebUiConfig }
        | { ok: false; error: string }
    /**
     * Запустить ЛОКАЛЬНЫЙ тест конфигурации («Проверить конфигурацию»).
     * Необязателен: если не задан — UI не сможет запускать тест.
     *
     * Тест выполняется на САМОМ ВОРКЕРЕ (локальный `hashcat --keyspace` +
     * мини-прогон ~1000 итераций); оркестратор НЕ участвует — ни задач, ни
     * чанков, ни депозитов (серверная микро-задача `test_*` удалена как
     * неоплаченная нагрузка/DOS-поверхность).
     *
     * Возвращает ok:false с текстом ошибки, если тест запустить нельзя
     * (воркер занят, тест уже идёт). Может быть async: UI не блокируется,
     * итог приходит снапшотом (`testRun`).
     */
    onTestChunkRequest?(
        request: WebUiTestChunkRequest,
    ):
        | Promise<{ ok: true } | { ok: false; error: string }>
        | { ok: true }
        | { ok: false; error: string }
}

/**
 * Доступ к площадке заказов (клиентская грань аккаунта). Реализуется в
 * client/index.ts адаптером, который ходит в REST-API оркестратора от имени
 * аккаунта заказчика (Bearer-токен) и копит локальное состояние площадки.
 * Держим WorkerWebUiServer развязанным с HTTP-клиентом и токенами.
 *
 * Воркер остаётся самостоятельным даже без оркестратора: `getState()` отдаёт
 * последнее известное состояние, а сетевые действия (`login`/`refresh`/...)
 * возвращают состояние с заполненным `error` вместо исключения.
 */
export interface WorkerOrdersAccess {
    /** Последнее известное состояние площадки (без сетевого запроса). */
    getState(): WebUiOrdersState
    /** Войти под аккаунтом заказчика (username/password → Bearer). */
    login(username: string, password: string): Promise<WebUiOrdersState>
    /** Зарегистрировать аккаунт заказчика и сразу войти под ним. */
    register(username: string, password: string): Promise<WebUiOrdersState>
    /** Выйти из аккаунта заказчика (сбросить Bearer-сессию). */
    logout(): Promise<WebUiOrdersState>
    /** Обновить состояние с оркестратора (заказы + баланс + репутация + заработок). */
    refresh(): Promise<WebUiOrdersState>
    /** Создать заказ (списание депозита с баланса аккаунта заказчика). */
    createOrder(order: WebUiCreateOrderRequest): Promise<WebUiOrdersState>
    /**
     * Переложить batch-загрузку списка хешей в оркестратор
     * (`POST /api/v1/tasks/batch`) с account-токеном, СТРИМИНГОМ.
     *
     * Вызывается локальным HTTP-эндпоинтом воркера `POST /api/v1/batch`
     * (multipart). Возвращает ответ оркестратора КАК ЕСТЬ (статус, тело,
     * заголовки) — UI сам разбирает `{taskId, hashCount, duplicatesIgnored,
     * keyspacePerHash, price}` или `{error}`. Файл до 1 ГиБ через WebSocket
     * `orders_create` не передаётся.
     */
    forwardBatch(request: Request): Promise<Response>
    /**
     * Найденные пары заказа (`GET /api/v1/tasks/:id/results`) — прокси с
     * account-токеном. Ответ отдаётся КАК ЕСТЬ (JSON `{hashCount, foundCount,
     * items, nextOffset}`), чтобы UI не знал токен и адрес оркестратора.
     */
    fetchOrderResults(
        jobId: string,
        opts?: { limit?: number; offset?: number },
    ): Promise<Response>
    /** Отменить заказ и вернуть депозит на баланс. */
    cancelOrder(jobId: string): Promise<WebUiOrdersState>
    /** ПРЕДВАРИТЕЛЬНЫЙ РАСЧЁТ стоимости заказа (результат — оценка, а не состояние). */
    estimateOrder(hashType: number, mask: string): Promise<WebUiOrderEstimate>
    /**
     * ПЛАТНЫЙ ЗАМЕР мощности пула для hashmode без данных (результат — не
     * состояние заказов, а отдельный результат пробы; депозит списывается
     * оркестратором с баланса аккаунта заказчика).
     */
    probePool(request: WebUiProbeRequest): Promise<WebUiProbeState>
}

/**
 * Доступ к состоянию пула (раздел «Пул»). Реализуется адаптером, который
 * ходит в REST-API оркестратора по worker API-ключу (`X-API-Key`) и копит
 * последнее известное состояние. Держим WorkerWebUiServer развязанным с
 * HTTP-клиентом и ключами.
 *
 * Как и площадка заказов, пул не роняет воркер: `refresh()` при сетевой
 * ошибке возвращает состояние с заполненным `error`, а не исключение.
 */
export interface WorkerPoolAccess {
    /** Последнее известное состояние пула (без сетевого запроса). */
    getState(): WebUiPoolState
    /** Обновить состояние пула с оркестратора. */
    refresh(): Promise<WebUiPoolState>
}

/**
 * Доступ к списку устройств вычислений (локальный `hashcat -I`). Реализуется
 * в client/index.ts адаптером `HashcatDeviceEnumerator` с кэшем последнего
 * результата. Держим WorkerWebUiServer развязанным с процессом hashcat.
 *
 * Перечисление не роняет воркер: `refresh()` возвращает состояние с
 * заполненным `error` при любом сбое (hashcat не найден, таймаут, exit != 0).
 */
export interface WorkerDevicesAccess {
    /** Последнее известное состояние списка устройств (без запуска hashcat). */
    getState(): WebUiDevicesState
    /** Перечислить устройства локального hashcat (`hashcat -I`). */
    refresh(): Promise<WebUiDevicesState>
}

/** Пустое состояние площадки заказов (воркер не поддерживает заказы). */
export function unavailableOrdersState(message: string): WebUiOrdersState {
    return {
        authenticated: false,
        balance: null,
        reputation: null,
        orders: [],
        workerEarnings: null,
        loading: false,
        error: message,
        fetchedAt: 0,
    }
}

/** Пустое/недоступное состояние пула (воркер не подключён к оркестратору). */
export function unavailablePoolState(message: string): WebUiPoolState {
    return {
        readyNodes: 0,
        busyNodes: 0,
        pausedWorkers: 0,
        nodeCountVolatility24h: 0,
        rtxEquivalentTotal: null,
        byHashmode: {},
        loading: false,
        error: message,
        fetchedAt: 0,
    }
}

/** Пустое/недоступное состояние списка устройств (воркер не поддерживает). */
export function unavailableDevicesState(message: string): WebUiDevicesState {
    return {
        devices: [],
        loading: false,
        error: message,
        fetchedAt: 0,
    }
}

/** true на Windows (process.platform === "win32" в Bun/Node). */
function isWindows(): boolean {
    return typeof process !== "undefined" && process.platform === "win32";
}

/**
 * Максимальный размер тела локального HTTP-запроса (batch-загрузка).
 *
 * Bun.serve по умолчанию ограничивает тело 128 МБ — этого мало для файла до
 * 1 ГиБ. Ставим 2 ГиБ: реальный лимит всё равно проверяет оркестратор
 * (`BATCH_MAX_BYTES`, по умолчанию 1 ГиБ) и возвращает свой 413 с текстом;
 * воркер лишь не должен отклонить валидный файл раньше сервера.
 */
const WEBUI_MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024 * 1024;

/** JSON-ответ локального HTTP-прокси (ошибки транспорта/валидации). */
function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
    });
}

/** Разобрать неотрицательное целое из query-параметра (иначе undefined). */
function parseNonNegativeInt(value: string | null): number | undefined {
    if (value === null || value.trim() === "") return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Каталог со статикой веб-интерфейса (папка `webui/dist`), либо undefined,
 * если UI не собран/не найден.
 */
export function resolveWebUiDir(): string | undefined {
    // 1) Явный путь.
    const fromEnv = process.env.WEBUI_DIR;
    if (fromEnv && existsSync(fromEnv)) return fromEnv;

    // 2) Каталог бандла, заданный вручную.
    const envBundle = process.env.BUNDLE_DIR;
    if (envBundle) {
        const p = join(envBundle, "webui");
        if (existsSync(p)) return p;
    }

    // 3) Рядом с реальным исполняемым файлом (релизный бандл, --compile).
    //    В --compile режиме process.execPath указывает на настоящий бинарь
    //    (в отличие от import.meta.dir, который в виртуальной ФС /$bunfs).
    if (typeof process !== "undefined" && process.execPath && process.execPath.length > 0) {
        const p = join(dirname(process.execPath), "webui");
        if (existsSync(p)) return p;
    }

    // 4) dev-режим (`bun run index.ts`): webui/dist в корне репозитория.
    //    Файл лежит в client/adapters/driven/webui → корень = "../../../..".
    if (import.meta.dir && import.meta.dir.length > 0) {
        const p = join(import.meta.dir, "../../../..", "webui", "dist");
        if (existsSync(p)) return p;
    }

    return undefined;
}

/** Отдаётся при отсутствии статики (UI не собран). */
const UI_NOT_BUILT_HTML = (): string =>
    `<!doctype html><html><body style="background:#000;color:#fff;font-family:system-ui;padding:2rem;"><h1>Воркер hashcat</h1><p>Статика веб-интерфейса не найдена. Соберите UI: <code>cd webui && npm install && npm run build</code> и перезапустите воркер.</p></body></html>`;

export class WorkerWebUiServer {
    private sockets = new Set<ServerWebSocket<Record<string, never>>>();
    private server: { stop: (closeActive?: boolean) => void } | null = null;
    private lastSnapshot: WebUiSnapshot | null = null;
    private uiDir: string | undefined;

    constructor(
        private readonly port: number,
        private readonly configAccess?: WorkerConfigAccess,
        private readonly ordersAccess?: WorkerOrdersAccess,
        private readonly poolAccess?: WorkerPoolAccess,
        private readonly devicesAccess?: WorkerDevicesAccess,
    ) {}

    /** Запустить сервер: раздача статики + WS на `/ws`. Ничего не бросает. */
    start(uiDir: string | undefined): void {
        this.uiDir = uiDir;
        if (!uiDir) {
            workerLogger.warn(
                "[WEBUI] Каталог веб-интерфейса не найден — UI отключён. Соберите webui/dist и/или задайте WEBUI_DIR.",
            );
            return;
        }

        try {
            this.server = Bun.serve<Record<string, never>>({
                port: this.port,
                idleTimeout: 0,
                // Файл списка хешей до 1 ГиБ: дефолтные 128 МБ Bun.serve
                // отклонили бы его ДО нашего стримингового прокси.
                maxRequestBodySize: WEBUI_MAX_REQUEST_BODY_BYTES,
                fetch: (req, server) => {
                    const url = new URL(req.url);
                    // Локальный WebSocket для live-статуса.
                    if (url.pathname === "/ws") {
                        if (server.upgrade(req, { data: {} })) return undefined;
                        return new Response("WebSocket upgrade failed", { status: 400 });
                    }
                    // ── Локальный HTTP-прокси заказов (webui) ──
                    // Batch-загрузка списка хешей: файл до 1 ГиБ нельзя гнать
                    // через WS `orders_create`, поэтому UI грузит его на свой
                    // origin (воркер), а воркер стримингом перекладывает тело в
                    // оркестратор с account-токеном.
                    if (url.pathname === "/api/v1/batch") {
                        if (req.method !== "POST") {
                            return jsonResponse(405, {
                                error: "Method Not Allowed: используйте POST /api/v1/batch",
                            });
                        }
                        return this.handleBatchUpload(req);
                    }
                    const resultsMatch = url.pathname.match(
                        /^\/api\/v1\/orders\/([^/]+)\/results$/,
                    );
                    if (resultsMatch) {
                        if (req.method !== "GET") {
                            return jsonResponse(405, {
                                error: "Method Not Allowed: используйте GET",
                            });
                        }
                        return this.handleOrderResults(
                            decodeURIComponent(resultsMatch[1]),
                            url,
                        );
                    }
                    return this.serveStatic(url.pathname);
                },
                websocket: {
                    open: (ws) => {
                        this.sockets.add(ws);
                        this.sendTo(ws, this.lastSnapshot);
                        // Площадка заказов: отдаём последнее известное состояние
                        // сразу (без сетевого запроса). UI сам попросит refresh.
                        this.sendTo(ws, this.ordersStateMessage());
                        // Состояние пула: последнее известное (без запроса к
                        // оркестратору). UI при открытии раздела попросит refresh.
                        this.sendTo(ws, this.poolStateMessage());
                        // Устройства вычислений: последний известный список
                        // (`hashcat -I` — без запуска прямо сейчас; UI попросит refresh).
                        this.sendTo(ws, this.devicesStateMessage());
                        workerLogger.info(
                            `[WEBUI] Dashboard client connected (${this.sockets.size} total)`,
                        );
                    },
                    message: (ws, message) => {
                        this.handleClientMessage(ws, message);
                    },
                    close: (ws) => {
                        this.sockets.delete(ws);
                    },
                },
            });
            workerLogger.info(
                `[WEBUI] Локальный дашборд воркера: http://localhost:${this.port} (WS на /ws)`,
            );
        } catch (err) {
            workerLogger.error(
                `[WEBUI] Не удалось запустить веб-интерфейс на порту ${this.port}:`,
                err,
            );
            this.server = null;
        }
    }

    stop(): void {
        this.server?.stop(true);
        this.server = null;
        this.sockets.clear();
    }

    // ── Публикация данных в подключённые UI ─────────────────────────────────

    publishSnapshot(snapshot: WebUiSnapshot): void {
        this.lastSnapshot = snapshot;
        this.broadcast(snapshot);
    }

    /** Частые обновления живого прогресса. */
    publishProgress(chunkId: string, progress: WebUiProgress): void {
        this.broadcast({ type: "progress", chunkId, progress } satisfies WebUiServerMessage);
    }

    publishFound(found: WebUiFound): void {
        this.broadcast({
            type: "password_found",
            taskId: found.taskId,
            password: found.password,
            at: found.at,
        } satisfies WebUiServerMessage);
    }

    publishError(error: WebUiError): void {
        this.broadcast({
            type: "error",
            kind: error.kind,
            message: error.message,
            at: error.at,
        } satisfies WebUiServerMessage);
    }
// ── Внутреннее ─────────────────────────────────────────────────────────

    private broadcast(msg: WebUiServerMessage | null): void {
        if (msg === null) return;
        const data = JSON.stringify(msg);
        for (const ws of this.sockets) {
            this.sendRaw(ws, data);
        }
    }

    private sendTo(ws: ServerWebSocket<Record<string, never>>, msg: WebUiServerMessage | null): void {
        if (msg === null) return;
        this.sendRaw(ws, JSON.stringify(msg));
    }

    private sendRaw(ws: ServerWebSocket<Record<string, never>>, data: string): void {
        try {
            if (ws.readyState === WebSocket.OPEN) ws.send(data);
        } catch (err) {
            workerLogger.debug("[WEBUI] Ошибка отправки в dashboard:", err);
        }
    }

    /** Обработка сообщений от веб-интерфейса. */
    private handleClientMessage(ws: ServerWebSocket<Record<string, never>>, raw: string | Buffer): void {
        let msg: WebUiClientMessage;
        try {
            msg = JSON.parse(raw.toString()) as WebUiClientMessage;
        } catch {
            return; // Невалидное сообщение игнорируем
        }
        switch (msg.type) {
            case "get_snapshot":
                this.sendTo(ws, this.lastSnapshot);
                break;
            case "get_config":
                this.sendTo(
                    ws,
                    { type: "config", config: this.currentConfig() } satisfies WebUiServerMessage,
                );
                break;
            case "config_update":
                this.applyConfigFromUi(msg.patch);
                break;
            case "run_test_chunk":
                // Локальный тест: воркер сам запускает hashcat (см.
                // HashcatLocalTestRunner), сервер не участвует.
                void this.handleTestRequest(msg.request);
                break;
            // ── Заказы: клиентская грань аккаунта ──
            case "orders_refresh":
                void this.runOrdersAction((access) => access.refresh());
                break;
            case "orders_login":
                void this.runOrdersAction((access) =>
                    access.login(msg.username, msg.password),
                );
                break;
            case "orders_register":
                void this.runOrdersAction((access) =>
                    access.register(msg.username, msg.password),
                );
                break;
            case "orders_logout":
                void this.runOrdersAction((access) => access.logout());
                break;
            case "orders_create":
                void this.runOrdersAction((access) => access.createOrder(msg.order));
                break;
            case "orders_cancel":
                void this.runOrdersAction((access) => access.cancelOrder(msg.jobId));
                break;
            case "orders_estimate":
                // Предварительный расчёт стоимости: ответ — отдельное сообщение
                // `orders_estimate` (не orders_state), т.к. результат — оценка цены.
                void this.runEstimateAction(msg.hashType, msg.mask);
                break;
            case "orders_probe":
                // Платный замер мощности пула: ответ — отдельное сообщение
                // `orders_probe` (результат пробы, а не состояние площадки).
                void this.runProbeAction(msg.request);
                break;
            // ── Пул: состояние сети и экономика по hashmode ──
            case "pool_refresh":
                void this.runPoolAction();
                break;
            // ── Устройства вычислений: перечислить `hashcat -I` ──
            case "devices_refresh":
                void this.runDevicesAction();
                break;
            // "ping" не требует ответа — держим соединение открытым со стороны воркера.
        }
    }

    /** Текущая конфигурация (или дефолт, если доступ не подан). */
    private currentConfig(): WebUiConfig {
        return this.configAccess
            ? this.configAccess.getConfig()
            : createDefaultWorkerConfig();
    }

    /** Применить изменённую конфигурацию и сообщить всем подключённым UI. */
    private applyConfigFromUi(patch: WebUiConfigPatch): void {
        if (!this.configAccess) {
            this.broadcast({ type: "config_error", message: "Воркер не поддерживает изменение конфигурации (нет хранилища)." });
            return;
        }
        const result = this.configAccess.applyConfig(patch);
        if (result.ok) {
            workerLogger.info("[WEBUI] Конфигурация обновлена через дашборд");
            this.broadcast({ type: "config", config: result.config } satisfies WebUiServerMessage);
        } else {
            workerLogger.warn(`[WEBUI] Не удалось применить конфигурацию: ${result.error}`);
            this.broadcast({ type: "config_error", message: result.error ?? "Неизвестная ошибка" } satisfies WebUiServerMessage);
        }
    }

    /**
     * Запустить ЛОКАЛЬНЫЙ тест конфигурации по запросу UI. Итог прогона приходит
     * снапшотом (`testRun`); здесь — только отказ «запустить нельзя» (воркер
     * занят / тест уже идёт) либо непредвиденная ошибка запуска.
     */
    private async handleTestRequest(request?: WebUiTestChunkRequest): Promise<void> {
        if (!this.configAccess || !this.configAccess.onTestChunkRequest) {
            this.broadcast({
                type: "test_error",
                message: "Воркер не поддерживает запуск теста конфигурации.",
            });
            return;
        }
        try {
            const result = await this.configAccess.onTestChunkRequest(request ?? {});
            if (!result.ok) {
                this.broadcast({
                    type: "test_error",
                    message: result.error ?? "Не удалось запустить тест конфигурации",
                });
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка запуска теста конфигурации: ${message}`);
            this.broadcast({
                type: "test_error",
                message,
            });
        }
    }

    // ── Площадка заказов (клиентская грань аккаунта) ────────────────────────

    /** Сообщение с текущим состоянием площадки заказов (без сетевого запроса). */
    private ordersStateMessage(): WebUiServerMessage {
        const state = this.ordersAccess
            ? this.ordersAccess.getState()
            : unavailableOrdersState(
                "Площадка заказов недоступна: воркер не подключён к оркестратору.",
            );
        return { type: "orders_state", state } satisfies WebUiServerMessage;
    }

    /**
     * Выполнить сетевое действие площадки заказов и разослать всем UI
     * актуальное состояние. Исключения не пробрасываем: превращаем в
     * состояние с `error`, чтобы UI показал причину, а воркер жил дальше.
     */
    private async runOrdersAction(
        action: (access: WorkerOrdersAccess) => Promise<WebUiOrdersState>,
    ): Promise<void> {
        if (!this.ordersAccess) {
            this.broadcast({
                type: "orders_state",
                state: unavailableOrdersState(
                    "Площадка заказов недоступна: нет подключения к оркестратору.",
                ),
            } satisfies WebUiServerMessage);
            return;
        }
        try {
            const state = await action(this.ordersAccess);
            this.broadcast({ type: "orders_state", state } satisfies WebUiServerMessage);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка площадки заказов: ${message}`);
            this.broadcast({
                type: "orders_state",
                state: { ...this.ordersAccess.getState(), loading: false, error: message },
            } satisfies WebUiServerMessage);
        }
    }

    /**
     * Предварительный расчёт стоимости заказа: запросить у оркестратора оценку
     * и разослать всем UI сообщение `orders_estimate`. Результат — не состояние
     * площадки, а отдельная оценка цены; ошибки превращаем в `estimate:null +
     * error`, чтобы UI показал причину, а воркер жил дальше.
     *
     * Оценка пробрасывается в UI КАК ЕСТЬ (это только проксирование): помимо
     * цены/keyspace она несёт поля ETA — demand, supply, etaSeconds, etaSource
     * (см. WebUiOrderEstimate) — воркер их не пересчитывает и не отбрасывает.
     */
    private async runEstimateAction(hashType: number, mask: string): Promise<void> {
        if (!this.ordersAccess) {
            this.broadcast({
                type: "orders_estimate",
                estimate: null,
                error: "Площадка заказов недоступна: нет подключения к оркестратору.",
            } satisfies WebUiServerMessage);
            return;
        }
        try {
            const estimate = await this.ordersAccess.estimateOrder(hashType, mask);
            this.broadcast({ type: "orders_estimate", estimate } satisfies WebUiServerMessage);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка оценки стоимости: ${message}`);
            this.broadcast({
                type: "orders_estimate",
                estimate: null,
                error: message,
            } satisfies WebUiServerMessage);
        }
    }

    /**
     * Платный замер мощности пула: запросить у оркестратора пробу
     * (`POST /api/v1/pool/probe` от имени аккаунта заказчика) и разослать всем
     * UI сообщение `orders_probe`. Результат — не состояние площадки, а
     * отдельный замер; ошибки транспорта превращаем в `probe:null + error`,
     * а структурированная ошибка замера (нет воркеров — депозит возвращён)
     * приходит внутри самой пробы (`probe.error` / `probe.refunded`).
     */
    private async runProbeAction(request: WebUiProbeRequest): Promise<void> {
        if (!this.ordersAccess) {
            this.broadcast({
                type: "orders_probe",
                probe: null,
                error: "Площадка заказов недоступна: нет подключения к оркестратору.",
            } satisfies WebUiServerMessage);
            return;
        }
        try {
            const probe = await this.ordersAccess.probePool(request);
            this.broadcast({ type: "orders_probe", probe } satisfies WebUiServerMessage);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка замера мощности пула: ${message}`);
            this.broadcast({
                type: "orders_probe",
                probe: null,
                error: message,
            } satisfies WebUiServerMessage);
        }
    }

    // ── Пул (состояние сети и экономика по hashmode) ─────────────────────────

    /** Сообщение с текущим состоянием пула (без сетевого запроса). */
    private poolStateMessage(): WebUiServerMessage {
        const state = this.poolAccess
            ? this.poolAccess.getState()
            : unavailablePoolState(
                "Пул недоступен: воркер не подключён к оркестратору.",
            );
        return { type: "pool_state", state } satisfies WebUiServerMessage;
    }

    /**
     * Обновить состояние пула с оркестратора и разослать всем UI. Исключения
     * не пробрасываем: превращаем в состояние с `error`, чтобы UI показал
     * причину, а воркер жил дальше.
     */
    private async runPoolAction(): Promise<void> {
        if (!this.poolAccess) {
            this.broadcast({
                type: "pool_state",
                state: unavailablePoolState(
                    "Пул недоступен: нет подключения к оркестратору.",
                ),
            } satisfies WebUiServerMessage);
            return;
        }
        try {
            const state = await this.poolAccess.refresh();
            this.broadcast({ type: "pool_state", state } satisfies WebUiServerMessage);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка состояния пула: ${message}`);
            this.broadcast({
                type: "pool_state",
                state: { ...this.poolAccess.getState(), loading: false, error: message },
            } satisfies WebUiServerMessage);
        }
    }

    // ── Устройства вычислений (локальный `hashcat -I`) ───────────────────────

    /** Сообщение с последним известным списком устройств (без запуска hashcat). */
    private devicesStateMessage(): WebUiServerMessage {
        const state = this.devicesAccess
            ? this.devicesAccess.getState()
            : unavailableDevicesState(
                "Устройства вычислений недоступны: воркер не поддерживает перечисление hashcat.",
            );
        return { type: "devices_state", state } satisfies WebUiServerMessage;
    }

    /**
     * Перечислить устройства локального hashcat и разослать список всем UI.
     * Исключения не пробрасываем: `HashcatDeviceEnumerator` уже возвращает
     * `error` структурно, а сбой действия превращаем в состояние с ошибкой.
     */
    private async runDevicesAction(): Promise<void> {
        if (!this.devicesAccess) {
            this.broadcast(this.devicesStateMessage());
            return;
        }
        try {
            const state = await this.devicesAccess.refresh();
            this.broadcast({ type: "devices_state", state } satisfies WebUiServerMessage);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка перечисления устройств hashcat: ${message}`);
            this.broadcast({
                type: "devices_state",
                state: { ...this.devicesAccess.getState(), loading: false, error: message },
            } satisfies WebUiServerMessage);
        }
    }

    // ── Локальный HTTP-прокси заказов (webui) ────────────────────────────────

    /**
     * `POST /api/v1/batch` — batch-загрузка списка хешей (multipart).
     *
     * Тело запроса НЕ буферизуется: `ordersAccess.forwardBatch` передаёт поток
     * (`request.body`) в `POST /api/v1/tasks/batch` оркестратора с account-токеном.
     * Ответ оркестратора возвращается КАК ЕСТЬ — UI видит и `201` со счётчиками,
     * и `413` с текстом про `BATCH_MAX_BYTES`, и `400` с номерами невалидных строк.
     */
    private async handleBatchUpload(req: Request): Promise<Response> {
        if (!this.ordersAccess) {
            return jsonResponse(503, {
                error: "Площадка заказов недоступна: нет подключения к оркестратору.",
            });
        }
        try {
            return await this.ordersAccess.forwardBatch(req);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка batch-загрузки: ${message}`);
            return jsonResponse(502, {
                error: `Не удалось передать список в оркестратор: ${message}`,
            });
        }
    }

    /**
     * `GET /api/v1/orders/:id/results?limit&offset` — найденные пары заказа
     * (`hash:password`) с account-токеном. Ответ оркестратора отдаётся как есть
     * (`{hashCount, foundCount, items, nextOffset}`); `cache-control: no-store`,
     * потому что результаты меняются по мере работы воркеров.
     */
    private async handleOrderResults(jobId: string, url: URL): Promise<Response> {
        if (!this.ordersAccess) {
            return jsonResponse(503, {
                error: "Площадка заказов недоступна: нет подключения к оркестратору.",
            });
        }
        const limit = parseNonNegativeInt(url.searchParams.get("limit"));
        const offset = parseNonNegativeInt(url.searchParams.get("offset"));
        try {
            const res = await this.ordersAccess.fetchOrderResults(jobId, {
                limit,
                offset,
            });
            const headers = new Headers(res.headers);
            headers.set("cache-control", "no-store");
            return new Response(res.body, {
                status: res.status,
                statusText: res.statusText,
                headers,
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            workerLogger.warn(`[WEBUI] Ошибка получения результатов заказа: ${message}`);
            return jsonResponse(502, {
                error: `Не удалось получить результаты: ${message}`,
            });
        }
    }

    /** Раздача статичных файлов SPA с fallback на index.html. */
    private serveStatic(pathname: string): Response {
        const uiDir = this.uiDir;
        if (!uiDir) {
            return new Response(UI_NOT_BUILT_HTML(), {
                headers: { "content-type": "text/html; charset=utf-8" },
            });
        }

        let decoded: string;
        try {
            decoded = decodeURIComponent(pathname);
        } catch {
            return new Response("Bad request", { status: 400 });
        }
        if (decoded === "/") decoded = "/index.html";

        const root = resolve(uiDir);
        const filePath = resolve(root, "." + decoded);

        // Защита от выхода за пределы каталога (path traversal).
        if (
            filePath !== root &&
            !filePath.startsWith(root + (isWindows() ? "\\" : "/"))
        ) {
            return new Response("Forbidden", { status: 403 });
        }

        if (existsSync(filePath) && !statSync(filePath).isDirectory()) {
            return new Response(Bun.file(filePath));
        }

        // SPA fallback.
        const indexFile = join(root, "index.html");
        if (existsSync(indexFile)) {
            return new Response(Bun.file(indexFile));
        }
        return new Response("Not found", { status: 404 });
    }
}