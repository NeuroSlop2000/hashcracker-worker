// client/adapters/driven/orders/OrchestratorOrdersApi.ts
//
// Адаптер площадки заказов (клиентская грань аккаунта). Ходит в REST-API
// оркестратора от имени аккаунта заказчика (Bearer-сессия) и копит локальное
// состояние площадки, которое WorkerWebUiServer отдаёт в UI.
//
// Границы: воркер-процесс остаётся единственным, кто знает HTTP-адрес
// оркестратора и токен сессии. UI получает только уже собранное состояние
// (заказы + баланс + репутация + заработок воркера).
//
// Устойчивость: сетевые ошибки НЕ пробрасываются исключением — они
// превращаются в `state.error`, чтобы воркер и UI продолжали жить.

import type {
    WebUiCreateOrderRequest,
    WebUiOrderEstimate,
    WebUiOrderStatus,
    WebUiOrdersState,
    WebUiProbeRequest,
    WebUiProbeState,
    WebUiReputation,
} from "../../../../shared/webUiProtocol";
import type { WorkerOrdersAccess } from "../webui/WorkerWebUiServer";

/** Сессия аккаунта-заказчика (Bearer). Живёт в памяти воркера. */
interface CustomerSession {
    token: string;
    accountId: string;
    username: string;
}

/** Пустое состояние площадки. */
function emptyState(): WebUiOrdersState {
    return {
        authenticated: false,
        balance: null,
        reputation: null,
        orders: [],
        workerEarnings: null,
        loading: false,
        error: null,
        fetchedAt: 0,
    };
}

/** Сводка job из REST-API оркестратора → элемент списка заказов UI. */
function mapJob(raw: unknown): WebUiOrdersState["orders"][number] {
    const j = (raw ?? {}) as Record<string, unknown>;
    const status = (j.status as WebUiOrderStatus) ?? "pending";
    const createdAt =
        typeof j.createdAt === "string"
            ? j.createdAt
            : j.createdAt instanceof Date
              ? j.createdAt.toISOString()
              : new Date().toISOString();
    return {
        id: String(j.id ?? ""),
        hashType: Number(j.hashType ?? 0),
        hashValue: String(j.hashValue ?? ""),
        mask: String(j.mask ?? ""),
        // КАНДИДАТЫ (цена/ETA) + ЦИКЛЫ (нарезка) — пробрасываем обе величины.
        totalKeyspace: Number(j.totalKeyspace ?? 0),
        keyspaceLoops:
            typeof j.keyspaceLoops === "number" ? j.keyspaceLoops : undefined,
        loopSize: typeof j.loopSize === "number" ? j.loopSize : undefined,
        status,
        result: typeof j.result === "string" ? j.result : undefined,
        createdAt,
        progress: typeof j.progress === "number" ? j.progress : null,
        assignedWorkers: Array.isArray(j.assignedWorkers)
            ? (j.assignedWorkers as string[])
            : [],
        // Batch-поля (аддитивные): у старых записей hashCount=1/foundCount=0.
        hashCount: Number(j.hashCount ?? 1),
        foundCount: Number(j.foundCount ?? 0),
        // Покрытие keyspace и признак возврата — проброс без пересчёта.
        coverage:
            j.coverage && typeof j.coverage === "object"
                ? {
                      coveredLoops: Number(
                          (j.coverage as Record<string, unknown>).coveredLoops ?? 0,
                      ),
                      totalLoops: Number(
                          (j.coverage as Record<string, unknown>).totalLoops ?? 0,
                      ),
                      percent: Number(
                          (j.coverage as Record<string, unknown>).percent ?? 0,
                      ),
                  }
                : undefined,
        completionReason:
            typeof j.completionReason === "string"
                ? j.completionReason
                : undefined,
        abandonedChunks:
            typeof j.abandonedChunks === "number" ? j.abandonedChunks : 0,
        depositRefunded: j.depositRefunded === true,
        refundedAmount: Number(j.refundedAmount ?? 0),
    };
}

/**
 * Ответ оркестратора `POST /api/v1/jobs/estimate` (EstimateCostResult) →
 * оценка для UI. Это ТОЛЬКО проброс: воркер не пересчитывает цену и ETA, а
 * переносит поля оценки в протокол веб-интерфейса как есть (включая
 * demand/supply/etaSeconds/etaSource — см. shared/webUiProtocol.ts).
 * Неизвестное/отсутствующее предложение означает невычислимую ETA (null).
 */
function mapEstimate(raw: unknown): WebUiOrderEstimate {
    const e = (raw ?? {}) as Record<string, unknown>;
    return {
        price: Number(e.price ?? 0),
        // КАНДИДАТЫ (цена/ETA) + ЦИКЛЫ (нарезка) — обе величины из оркестратора.
        totalKeyspace: Number(e.totalKeyspace ?? 0),
        keyspaceLoops:
            typeof e.keyspaceLoops === "number" ? e.keyspaceLoops : undefined,
        loopSize: typeof e.loopSize === "number" ? e.loopSize : undefined,
        hashType: Number(e.hashType ?? 0),
        mask: String(e.mask ?? ""),
        scarcityFactor: Number(e.scarcityFactor ?? 1),
        demand: Number(e.demand ?? 0),
        supply: Number(e.supply ?? 0),
        etaSeconds: typeof e.etaSeconds === "number" ? e.etaSeconds : null,
        etaSource: e.etaSource === "measured" ? "measured" : null,
        // Покрытие ETA замерами: сколько готовых узлов уже имеют метрики на
        // hashmode (их мощность в supply) и сколько ещё без данных. Только
        // проброс — формулу ETA воркер не трогает.
        knownReadyNodes: Number(e.knownReadyNodes ?? 0),
        unknownReadyNodes: Number(e.unknownReadyNodes ?? 0),
        basePrice: Number(e.basePrice ?? 0),
    };
}

/**
 * Ответ оркестратора `POST /api/v1/pool/probe` (PoolProbeResult) → результат
 * замера для UI. Только проброс: воркер не пересчитывает скорость пула и не
 * меняет экономику (charged/refunded приходят из оркестратора). В REST-ответе
 * hash-mode называется `hashmode`, в протоколе UI — `hashType`.
 */
function mapProbe(raw: unknown): WebUiProbeState {
    const p = (raw ?? {}) as Record<string, unknown>
    const source = p.source === "known" || p.source === "cache" ? p.source : "probe"
    return {
        hashType: Number(p.hashType ?? p.hashmode ?? 0),
        poolSpeed: Number(p.poolSpeed ?? 0),
        samples: Number(p.samples ?? 0),
        source,
        charged: Number(p.charged ?? 0),
        refunded: Number(p.refunded ?? 0),
        taskId: typeof p.taskId === "string" ? p.taskId : undefined,
        cachedUntil: typeof p.cachedUntil === "string" ? p.cachedUntil : undefined,
        error: typeof p.error === "string" ? p.error : undefined,
    }
}

export class OrchestratorOrdersApi implements WorkerOrdersAccess {
    private session: CustomerSession | null = null;
    private state: WebUiOrdersState = emptyState();

    constructor(
        /** Базовый HTTP URL оркестратора (без хвостового слэша). */
        private readonly baseUrl: () => string,
        /** workerId (== accountId) текущего воркера — для заработка. */
        private readonly workerId: () => string,
        /** worker API-ключ — для чтения заработка воркера. */
        private readonly workerApiKey: () => string,
    ) {}

    getState(): WebUiOrdersState {
        return { ...this.state, orders: [...this.state.orders] };
    }

    async login(username: string, password: string): Promise<WebUiOrdersState> {
        this.state = { ...this.state, loading: true, error: null };
        try {
            const res = await this.post("/api/v1/auth/login", { username, password });
            if (!res.ok) throw new Error(await this.errorMessage(res));
            const data = (await res.json()) as { token: string; accountId: string };
            this.session = {
                token: data.token,
                accountId: data.accountId,
                username,
            };
            return await this.refresh();
        } catch (err) {
            this.state = { ...this.state, loading: false, error: this.describe(err) };
            return this.getState();
        }
    }

    async register(username: string, password: string): Promise<WebUiOrdersState> {
        this.state = { ...this.state, loading: true, error: null };
        try {
            const res = await this.post("/api/v1/auth/register", { username, password });
            if (!res.ok) throw new Error(await this.errorMessage(res));
            // Регистрация выдаёт accountId/apiKey, но НЕ токен сессии —
            // сразу логинимся теми же учётными данными.
            return await this.login(username, password);
        } catch (err) {
            this.state = { ...this.state, loading: false, error: this.describe(err) };
            return this.getState();
        }
    }

    async logout(): Promise<WebUiOrdersState> {
        const token = this.session?.token;
        this.session = null;
        this.state = { ...this.state, orders: [], balance: null, reputation: null };
        if (token) {
            try {
                await fetch(`${this.base()}/api/v1/auth/logout`, {
                    method: "POST",
                    headers: { authorization: `Bearer ${token}` },
                });
            } catch {
                // logout — best-effort: сессия уже сброшена локально.
            }
        }
        return await this.refresh();
    }


    async refresh(): Promise<WebUiOrdersState> {
        this.state = { ...this.state, loading: true, error: null };
        const base = this.base();
        const workerEarnings = await this.fetchWorkerEarnings(base);
        const session = this.session;

        if (!session) {
            this.state = {
                ...emptyState(),
                workerEarnings,
                fetchedAt: Date.now(),
            };
            return this.getState();
        }

        try {
            const headers = { authorization: `Bearer ${session.token}` };
            const accountId = encodeURIComponent(session.accountId);
            const [jobsRes, balanceRes, reputationRes] = await Promise.all([
                fetch(`${base}/api/v1/jobs`, { headers }),
                fetch(`${base}/api/v1/ledger/accounts/${accountId}/balance`, { headers }),
                fetch(`${base}/api/v1/ledger/accounts/${accountId}/reputation`, { headers }),
            ]);

            if (jobsRes.status === 401 || balanceRes.status === 401) {
                this.session = null;
                this.state = {
                    ...emptyState(),
                    workerEarnings,
                    error: "Сессия истекла — войдите заново",
                    fetchedAt: Date.now(),
                };
                return this.getState();
            }

            const jobsRaw = jobsRes.ok ? ((await jobsRes.json()) as unknown[]) : [];
            const balance = balanceRes.ok
                ? ((await balanceRes.json()) as { balance?: number }).balance ?? null
                : null;
            const reputation = reputationRes.ok
                ? ((await reputationRes.json()) as WebUiReputation)
                : null;

            const orders = (Array.isArray(jobsRaw) ? jobsRaw : [])
                .map(mapJob)
                .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

            // Прогресс по активным заказам: GET /api/v1/jobs отдаёт сводки без
            // прогресса (progress: null), поэтому для pending/active добираем его
            // из GET /api/v1/jobs/:id/progress. Best-effort: заказ показывается
            // и без прогресса (сбой не ломает refresh площадки).
            await this.attachActiveProgress(base, headers, orders);

            this.state = {
                authenticated: true,
                username: session.username,
                accountId: session.accountId,
                balance,
                reputation,
                orders,
                workerEarnings,
                loading: false,
                error: null,
                fetchedAt: Date.now(),
            };
        } catch (err) {
            this.state = {
                ...this.state,
                workerEarnings,
                loading: false,
                error: this.describe(err),
                fetchedAt: Date.now(),
            };
        }
        return this.getState();
    }


    async createOrder(order: WebUiCreateOrderRequest): Promise<WebUiOrdersState> {
        if (!this.session) {
            this.state = { ...this.state, error: "Сначала войдите как заказчик" };
            return this.getState();
        }
        this.state = { ...this.state, loading: true, error: null };
        try {
            const res = await fetch(`${this.base()}/api/v1/jobs`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${this.session.token}`,
                },
                body: JSON.stringify(order),
            });
            if (!res.ok) throw new Error(await this.errorMessage(res));
            return await this.refresh();
        } catch (err) {
            this.state = { ...this.state, loading: false, error: this.describe(err) };
            return this.getState();
        }
    }

    /**
     * Переложить batch-загрузку списка хешей в оркестратор СТРИМИНГОМ.
     *
     * Файл до 1 ГиБ нельзя передать через WebSocket `orders_create`, поэтому UI
     * грузит его на локальный HTTP-эндпоинт воркера `POST /api/v1/batch`, а этот
     * метод передаёт поток тела (`request.body`) в
     * `POST /api/v1/tasks/batch` с Bearer-токеном аккаунта заказчика.
     *
     * Ответ оркестратора возвращается КАК ЕСТЬ: UI сам разбирает `201`
     * (`{taskId, hashCount, duplicatesIgnored, keyspacePerHash, price}`) или
     * ошибку (`400` с номерами строк, `413` про `BATCH_MAX_BYTES`, `503`).
     */
    async forwardBatch(request: Request): Promise<Response> {
        if (!this.session) {
            return this.jsonError(401, "Сначала войдите как заказчик");
        }
        const contentType = request.headers.get("content-type");
        if (!contentType) {
            return this.jsonError(
                400,
                "Content-Type обязателен: multipart/form-data с полем `file`",
            );
        }
        if (!request.body) {
            return this.jsonError(400, "Пустое тело запроса: ожидается файл со списком хешей");
        }
        const headers: Record<string, string> = {
            authorization: `Bearer ${this.session.token}`,
            "content-type": contentType,
        };
        // Content-Length пробрасываем, если он есть: сервер сможет отклонить
        // слишком большой файл ДО разбора тела (быстрый 413 по BATCH_MAX_BYTES).
        const contentLength = request.headers.get("content-length");
        if (contentLength) headers["content-length"] = contentLength;

        try {
            return await fetch(`${this.base()}/api/v1/tasks/batch`, {
                method: "POST",
                headers,
                body: request.body,
                // Стриминговое тело требует half-duplex в Node-совместимых
                // рантаймах; Bun принимает флаг без изменений.
                duplex: "half",
            } as RequestInit & { duplex: "half" });
        } catch (err) {
            return this.jsonError(502, this.describe(err));
        }
    }

    /**
     * Найденные пары заказа (`GET /api/v1/tasks/:id/results`) — прокси с
     * Bearer-токеном. Ответ отдаётся как есть (JSON `{hashCount, foundCount,
     * items, nextOffset}`), чтобы UI не знал токен и адрес оркестратора.
     */
    async fetchOrderResults(
        jobId: string,
        opts: { limit?: number; offset?: number } = {},
    ): Promise<Response> {
        if (!this.session) {
            return this.jsonError(401, "Сначала войдите как заказчик");
        }
        const params = new URLSearchParams();
        if (opts.limit !== undefined) params.set("limit", String(opts.limit));
        if (opts.offset !== undefined) params.set("offset", String(opts.offset));
        const query = params.toString();
        try {
            return await fetch(
                `${this.base()}/api/v1/tasks/${encodeURIComponent(jobId)}/results${
                    query ? `?${query}` : ""
                }`,
                { headers: { authorization: `Bearer ${this.session.token}` } },
            );
        } catch (err) {
            return this.jsonError(502, this.describe(err));
        }
    }

    async cancelOrder(jobId: string): Promise<WebUiOrdersState> {
        if (!this.session) {
            this.state = { ...this.state, error: "Сначала войдите как заказчик" };
            return this.getState();
        }
        this.state = { ...this.state, loading: true, error: null };
        try {
            const res = await fetch(
                `${this.base()}/api/v1/tasks/${encodeURIComponent(jobId)}/abort`,
                {
                    method: "POST",
                    headers: { authorization: `Bearer ${this.session.token}` },
                },
            );
            if (!res.ok) throw new Error(await this.errorMessage(res));
            return await this.refresh();
        } catch (err) {
            this.state = { ...this.state, loading: false, error: this.describe(err) };
            return this.getState();
        }
    }

    /**
     * ПРЕДВАРИТЕЛЬНЫЙ РАСЧЁТ стоимости заказа. Отличие от остальных операций
     * площадки: результат — НЕ состояние заказов, а отдельная оценка цены, и
     * состояние площадки не изменяется. Ошибки пробрасываются исключением (их
     * ловит WorkerWebUiServer и шлёт UI сообщение `orders_estimate` с error).
     */
    async estimateOrder(hashType: number, mask: string): Promise<WebUiOrderEstimate> {
        if (!this.session) {
            throw new Error("Сначала войдите как заказчик");
        }
        try {
            const res = await fetch(`${this.base()}/api/v1/jobs/estimate`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${this.session.token}`,
                },
                body: JSON.stringify({ hashType, mask }),
            });
            if (!res.ok) throw new Error(await this.errorMessage(res));
            // Пробрасываем ответ как есть (цена + ETA: demand/supply/etaSeconds/
            // etaSource) — без пересчёта и без изменения бизнес-логики.
            return mapEstimate(await res.json());
        } catch (err) {
            // Сетевые сбои → понятное сообщение с URL, остальное — как есть.
            throw new Error(this.describe(err));
        }
    }

    /**
     * ПЛАТНЫЙ ЗАМЕР мощности пула (`POST /api/v1/pool/probe`). Отличие от
     * остальных операций площадки: результат — не состояние заказов, а
     * отдельный замер (скорость пула + сколько списано/возвращено).
     *
     * 503 — «замер не состоялся, депозит возвращён» (нет воркеров под
     * hashmode): это НЕ транспортная ошибка, а валидный ответ с причиной и
     * `refunded`, поэтому он пробрасывается в UI как есть. Прочие ошибки
     * (400/402/403/429) — исключением (их ловит WorkerWebUiServer и шлёт UI
     * сообщение `orders_probe` с error).
     */
    async probePool(request: WebUiProbeRequest): Promise<WebUiProbeState> {
        if (!this.session) {
            throw new Error("Сначала войдите как заказчик")
        }
        try {
            // Маску передаём только если она задана: иначе оркестратор сам
            // подбирает короткую цифровую маску под целевое время пробы.
            const body: Record<string, unknown> = {
                hash: request.hashValue,
                hashmode: request.hashType,
            }
            if (request.mask && request.mask.trim().length > 0) {
                body.mask = request.mask.trim()
            }
            const res = await fetch(`${this.base()}/api/v1/pool/probe`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${this.session.token}`,
                },
                body: JSON.stringify(body),
            })
            // Тело читаем один раз: оно нужно и для ошибок (в т.ч. для
            // структурированного 503-ответа с refunded).
            const text = await res.text()
            let data: unknown = null
            try {
                data = text ? JSON.parse(text) : null
            } catch {
                data = null
            }
            if (!res.ok) {
                if (res.status === 503 && data) return mapProbe(data)
                const parsed = data as { error?: string; retryAfterMs?: number } | null
                let message =
                    parsed?.error || text || `Оркестратор ответил ${res.status}`
                // Rate-limit платных проб: подсказываем, когда повторить.
                if (
                    res.status === 429 &&
                    typeof parsed?.retryAfterMs === "number" &&
                    parsed.retryAfterMs > 0
                ) {
                    message += ` (повторите через ~${Math.ceil(parsed.retryAfterMs / 60000)} мин)`
                }
                throw new Error(message)
            }
            return mapProbe(data)
        } catch (err) {
            // Сетевые сбои → понятное сообщение с URL, остальное — как есть.
            throw new Error(this.describe(err))
        }
    }

    /**
     * Дозаполнить прогресс активных (pending/active) заказов.
     *
     * Список заказов приходит сводками без прогресса, а UI в разделе «Активные
     * заказы» показывает прогресс-бар по `order.progress`. Запросы идут
     * параллельно и только для активных заказов; сбой одного не ломает
     * остальные и не роняет refresh площадки.
     */
    private async attachActiveProgress(
        base: string,
        headers: Record<string, string>,
        orders: WebUiOrdersState["orders"],
    ): Promise<void> {
        const active = orders.filter(
            (o) => o.status === "pending" || o.status === "active",
        )
        if (active.length === 0) return
        await Promise.all(
            active.map(async (order) => {
                if (!order.id) return
                try {
                    const res = await fetch(
                        `${base}/api/v1/jobs/${encodeURIComponent(order.id)}/progress`,
                        { headers },
                    )
                    if (!res.ok) return
                    const raw = (await res.json()) as Record<string, unknown>
                    const progress = raw.progress
                    if (
                        typeof progress === "number" &&
                        Number.isFinite(progress)
                    ) {
                        order.progress = progress
                    }
                    if (Array.isArray(raw.assignedWorkers)) {
                        order.assignedWorkers = (raw.assignedWorkers as unknown[])
                            .filter((w): w is string => typeof w === "string")
                    }
                } catch {
                    // Прогресс — данные второго сорта: сбой не должен ломать
                    // обновление площадки (баланс/статусы заказов).
                }
            }),
        )
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────

    /** JSON-ответ локального прокси (ошибки транспорта/валидации). */
    private jsonError(status: number, message: string): Response {
        return new Response(JSON.stringify({ error: message }), {
            status,
            headers: { "content-type": "application/json; charset=utf-8" },
        });
    }

    private base(): string {
        return this.baseUrl().replace(/\/+$/, "");
    }

    private post(path: string, body: unknown): Promise<Response> {
        return fetch(`${this.base()}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
    }

    /** Сумма заработка воркера (только по его API-ключу). Best-effort. */
    private async fetchWorkerEarnings(base: string): Promise<number | null> {
        const workerId = this.workerId().trim();
        const apiKey = this.workerApiKey().trim();
        if (!workerId || !apiKey) return null;
        try {
            const res = await fetch(
                `${base}/api/v1/ledger/workers/${encodeURIComponent(workerId)}/earnings`,
                { headers: { "x-api-key": apiKey } },
            );
            if (!res.ok) return null;
            const data = (await res.json()) as { earnings?: Array<{ amount?: number }> };
            return (data.earnings ?? []).reduce(
                (sum, e) => sum + (Number(e.amount) || 0),
                0,
            );
        } catch {
            return null;
        }
    }

    /** Текст ошибки из JSON `{error}` или сырой текст ответа. */
    private async errorMessage(res: Response): Promise<string> {
        try {
            const text = await res.text();
            if (!text) return `Оркестратор ответил ${res.status}`;
            try {
                const parsed = JSON.parse(text) as { error?: string };
                return parsed.error || text;
            } catch {
                return text;
            }
        } catch {
            return `Оркестратор ответил ${res.status}`;
        }
    }

    /** Человекочитаемое описание сетевой ошибки с подсказкой про URL. */
    private describe(err: unknown): string {
        const message = err instanceof Error ? err.message : String(err);
        // Bun/Node кидают TypeError на сетевых сбоях; на всякий случай
        // дополнительно ловим типовые тексты разных рантаймов.
        const network =
            err instanceof TypeError ||
            /fetch failed|Failed to connect|Unable to connect|connection refused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timed out|Is the computer able/i.test(
                message,
            );
        if (network) {
            return `Нет связи с REST API оркестратора (${this.base()}). Проверьте orchHttpUrl / ORCHESTRATOR_HTTP_URL.`;
        }
        return message;
    }

}
