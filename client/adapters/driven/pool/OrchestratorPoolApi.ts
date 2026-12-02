// client/adapters/driven/pool/OrchestratorPoolApi.ts
//
// Адаптер состояния пула: ходит в REST-API оркестратора
// `GET /api/v1/pool/stats` по worker API-ключу (`X-API-Key`) и отдаёт
// состояние в локальный веб-интерфейс (раздел «Пул»).
//
// Границы: воркер-процесс остаётся единственным, кто знает HTTP-адрес
// оркестратора и API-ключ. UI получает уже собранное состояние пула, причём
// поля статистики/экономики пробрасываются КАК ЕСТЬ — воркер не пересчитывает
// мощность, коэффициенты и цены.
//
// Устойчивость: сетевые ошибки НЕ пробрасываются исключением — они
// превращаются в `state.error`, чтобы воркер и UI продолжали жить.

import type {
    WebUiPoolHashmodeStats,
    WebUiPoolState,
} from "../../../../shared/webUiProtocol"
import type { WorkerPoolAccess } from "../webui/WorkerWebUiServer"

/** Пустое состояние пула. Экспортируется для UI/тестовых фолбэков. */
export function emptyPoolState(): WebUiPoolState {
    return {
        readyNodes: 0,
        busyNodes: 0,
        pausedWorkers: 0,
        nodeCountVolatility24h: 0,
        rtxEquivalentTotal: null,
        byHashmode: {},
        loading: false,
        error: null,
        fetchedAt: 0,
    }
}

/**
 * Одна запись `byHashmode` ответа оркестратора → статистика пула для UI.
 * Только проброс полей: числа приводятся к number, отсутствующие — к 0,
 * строка label/updatedAt — к строке. Никаких пересчётов экономики.
 */
function mapHashmodeStats(raw: unknown): WebUiPoolHashmodeStats {
    const s = (raw ?? {}) as Record<string, unknown>
    const num = (key: string): number => {
        const value = Number(s[key])
        return Number.isFinite(value) ? value : 0
    }
    // null — значение отсутствует/невычислимо (например, нет бенчмарка).
    const nullableNum = (key: string): number | null => {
        const raw = s[key]
        if (raw === null || raw === undefined) return null
        const value = Number(raw)
        return Number.isFinite(value) ? value : null
    }
    return {
        label: typeof s.label === "string" ? s.label : "",
        updatedAt: typeof s.updatedAt === "string" ? s.updatedAt : "",
        availablePowerIterPerSec: num("availablePowerIterPerSec"),
        busyPowerIterPerSec: num("busyPowerIterPerSec"),
        poolPowerIterPerSec: num("poolPowerIterPerSec"),
        averagePowerIterPerSec24h: num("averagePowerIterPerSec24h"),
        powerVolatility24hPercent: num("powerVolatility24hPercent"),
        readyWorkers: num("readyWorkers"),
        busyWorkers: num("busyWorkers"),
        baseComplexity: num("baseComplexity"),
        marketFactor: num("marketFactor"),
        basePricePerIteration: num("basePricePerIteration"),
        marketPricePerIteration: num("marketPricePerIteration"),
        supply: num("supply"),
        hashesPerSec: num("hashesPerSec"),
        rtxEquivalent: nullableNum("rtxEquivalent"),
        // Последний известный замер (включая офлайн-воркеров): время — мс
        // (null — неизвестно), мощности — итер/с и хеши/с. Только проброс.
        lastMeasuredAt: nullableNum("lastMeasuredAt"),
        lastKnownPowerIterPerSec: num("lastKnownPowerIterPerSec"),
        lastKnownHashesPerSec: num("lastKnownHashesPerSec"),
    }
}

/**
 * Ответ `GET /api/v1/pool/stats` → состояние пула для UI. Ключи `byHashmode`
 * (строки JSON) превращаются в числовые hashmode, значения пробрасываются
 * без изменения смысла.
 */
export function mapPoolStats(raw: unknown): Omit<
    WebUiPoolState,
    "loading" | "error" | "fetchedAt"
> {
    const r = (raw ?? {}) as Record<string, unknown>
    const byHashmodeRaw =
        r.byHashmode && typeof r.byHashmode === "object"
            ? (r.byHashmode as Record<string, unknown>)
            : {}
    const byHashmode: Record<number, WebUiPoolHashmodeStats> = {}
    for (const [key, value] of Object.entries(byHashmodeRaw)) {
        const hashmode = Number.parseInt(key, 10)
        if (!Number.isFinite(hashmode)) continue
        byHashmode[hashmode] = mapHashmodeStats(value)
    }
    const num = (key: string): number => {
        const value = Number(r[key])
        return Number.isFinite(value) ? value : 0
    }
    // null — среднее не вычислимо (нет измеримых hashmode).
    const nullableNum = (key: string): number | null => {
        const raw = r[key]
        if (raw === null || raw === undefined) return null
        const value = Number(raw)
        return Number.isFinite(value) ? value : null
    }
    return {
        readyNodes: num("readyNodes"),
        busyNodes: num("busyNodes"),
        // Подключённые, но на паузе (не входят в readyNodes/available/supply).
        pausedWorkers: num("pausedWorkers"),
        nodeCountVolatility24h: num("nodeCountVolatility24h"),
        rtxEquivalentTotal: nullableNum("rtxEquivalentTotal"),
        byHashmode,
    }
}

export class OrchestratorPoolApi implements WorkerPoolAccess {
    private state: WebUiPoolState = emptyPoolState()

    constructor(
        /** Базовый HTTP URL оркестратора (без хвостового слэша). */
        private readonly baseUrl: () => string,
        /** worker API-ключ (X-API-Key) — им воркер читает статистику пула. */
        private readonly workerApiKey: () => string,
    ) {}

    getState(): WebUiPoolState {
        return {
            ...this.state,
            byHashmode: { ...this.state.byHashmode },
        }
    }

    async refresh(): Promise<WebUiPoolState> {
        this.state = { ...this.state, loading: true, error: null }
        const apiKey = this.workerApiKey().trim()
        if (!apiKey) {
            this.state = {
                ...this.state,
                loading: false,
                error: "Нет worker API-ключа — статистика пула недоступна.",
                fetchedAt: Date.now(),
            }
            return this.getState()
        }
        try {
            const res = await fetch(`${this.base()}/api/v1/pool/stats`, {
                headers: { "x-api-key": apiKey },
            })
            if (!res.ok) {
                throw new Error(await this.errorMessage(res))
            }
            this.state = {
                ...mapPoolStats(await res.json()),
                loading: false,
                error: null,
                fetchedAt: Date.now(),
            }
        } catch (err) {
            this.state = {
                ...this.state,
                loading: false,
                error: this.describe(err),
                fetchedAt: Date.now(),
            }
        }
        return this.getState()
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────

    private base(): string {
        return this.baseUrl().replace(/\/+$/, "")
    }

    /** Текст ошибки из JSON `{error}` или сырой текст ответа. */
    private async errorMessage(res: Response): Promise<string> {
        try {
            const text = await res.text()
            if (!text) return `Оркестратор ответил ${res.status}`
            try {
                const parsed = JSON.parse(text) as { error?: string }
                return parsed.error || text
            } catch {
                return text
            }
        } catch {
            return `Оркестратор ответил ${res.status}`
        }
    }

    /** Человекочитаемое описание сетевой ошибки с подсказкой про URL. */
    private describe(err: unknown): string {
        const message = err instanceof Error ? err.message : String(err)
        const network =
            err instanceof TypeError ||
            /fetch failed|Failed to connect|Unable to connect|connection refused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timed out|Is the computer able/i.test(
                message,
            )
        if (network) {
            return `Нет связи с REST API оркестратора (${this.base()}). Проверьте orchHttpUrl / ORCHESTRATOR_HTTP_URL.`
        }
        return message
    }
}
