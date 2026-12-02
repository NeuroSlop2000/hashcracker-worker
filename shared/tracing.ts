// shared/tracing.ts
//
// Лёгкий OpenTelemetry-совместимый трейсер БЕЗ внешних зависимостей (работает
// в Bun). Покрывает сквозные сценарии наблюдаемости:
//   задача → назначение чанка → выполнение → верификация (PoR) → выплата.
//
// Спаны:
//  - всегда пишутся в structured-логи (event="span", поля traceId/spanId/
//    parentSpanId/kind/durationMs/status + атрибуты) — видно и в логах;
//  - при заданном `OTEL_EXPORTER_OTLP_ENDPOINT` экспортируются в OTLP/JSON
//    (OpenTelemetry Collector → Jaeger) батчами.
//
// Внешний трейс связывается через W3C `traceparent` (extractTraceContext()).

import { serverLogger } from "./logger"

/** Идентификаторы W3C-совместимого трейса. */
export interface TraceContext {
    /** 32 шестнадцатеричных символа. */
    traceId: string
    /** 16 шестнадцатеричных символов (ид. родительского спана). */
    spanId: string
}

export type TraceSpanKind =
    | "SERVER"
    | "CLIENT"
    | "INTERNAL"
    | "PRODUCER"
    | "CONSUMER"

export interface TraceSpan {
    name: string
    traceId: string
    spanId: string
    parentSpanId?: string
    kind: TraceSpanKind
    startMs: number
    endMs?: number
    status: "OK" | "ERROR"
    attributes: Record<string, unknown>
}

export interface SpanExporter {
    export(spans: TraceSpan[]): void | Promise<void>
    shutdown(): void | Promise<void>
}

/** Хэндл открытого спана. */
export interface SpanHandle {
    readonly span: TraceSpan
    end(attrs?: Record<string, unknown>): void
    error(err?: unknown): void
    child(name: string, attrs?: Record<string, unknown>): SpanHandle
    context(): TraceContext
}

// ── id/encoding helpers ──

function randomHex(bytes: number): string {
    const out = new Uint8Array(bytes)
    crypto.getRandomValues(out)
    let s = ""
    for (let i = 0; i < out.length; i++) s += out[i].toString(16).padStart(2, "0")
    return s
}

/** OTLP/JSON: идентификаторы кодируются base64 (не hex). */
function toBase64(hex: string): string {
    return Buffer.from(hex, "hex").toString("base64")
}

/** OTLP/JSON: RFC3339 UTC с наносекундами. */
function otlpTimestamp(epochMs: number): string {
    const iso = new Date(epochMs).toISOString() // "...T00:00:00.123Z"
    const ns = (epochMs % 1000) * 1_000_000
    return iso.replace(/\.\d{3}Z$/, `.${String(ns).padStart(9, "0")}Z`)
}

const KIND_OTEL: Record<TraceSpanKind, number> = {
    INTERNAL: 1,
    SERVER: 2,
    CLIENT: 3,
    PRODUCER: 4,
    CONSUMER: 5,
}

function otlpAttribute(key: string, value: unknown): object {
    if (typeof value === "number") {
        return {
            key,
            value: Number.isInteger(value) ? { intValue: value } : { doubleValue: value },
        }
    }
    if (typeof value === "boolean") return { key, value: { boolValue: value } }
    return { key, value: { stringValue: String(value) } }
}

// ── Экспортеры ──

/** Пишет каждый закрытый спан в structured-лог (event="span"). */
export class LogSpanExporter implements SpanExporter {
    export(spans: TraceSpan[]): void {
        for (const s of spans) {
            const durationMs = s.endMs !== undefined ? s.endMs - s.startMs : 0
            serverLogger.info(s.name, {
                event: "span",
                traceId: s.traceId,
                spanId: s.spanId,
                parentSpanId: s.parentSpanId,
                kind: s.kind,
                status: s.status,
                durationMs: Math.round(durationMs * 100) / 100,
                ...s.attributes,
            })
        }
    }
    shutdown(): void {}
}

/** Экспортирует спаны в OTLP/JSON (HTTP) — Collector/Jaeger. */
export class OtlpJsonSpanExporter implements SpanExporter {
    private buffer: TraceSpan[] = []
    private timer: ReturnType<typeof setInterval> | null = null
    private readonly endpoint: string
    private readonly serviceName: string

    constructor(opts?: { serviceName?: string; flushIntervalMs?: number }) {
        this.endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim()
        this.serviceName = opts?.serviceName || process.env.OTEL_SERVICE_NAME || "hashcrack-server"
        const flushEveryMs = opts?.flushIntervalMs || 5000
        this.timer = setInterval(() => this.flush(), flushEveryMs)
        if (this.timer && typeof this.timer.unref === "function") this.timer.unref()
    }

    export(spans: TraceSpan[]): void {
        this.buffer.push(...spans)
        if (this.buffer.length >= 64) this.flush()
    }

    async flush(): Promise<void> {
        if (this.buffer.length === 0) return
        const batch = this.buffer
        this.buffer = []
        try {
            await fetch(`${this.endpoint}/v1/traces`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    resourceSpans: [
                        {
                            resource: {
                                attributes: [
                                    { key: "service.name", value: { stringValue: this.serviceName } },
                                ],
                            },
                            spans: batch.map((s) => this.toOtlpSpan(s)),
                        },
                    ],
                }),
            })
        } catch (err) {
            serverLogger.warn(
                `[OTEL] Failed to export ${batch.length} span(s): ${err instanceof Error ? err.message : String(err)}`,
            )
        }
    }

    private toOtlpSpan(s: TraceSpan): object {
        const span: Record<string, unknown> = {
            traceId: toBase64(s.traceId),
            spanId: toBase64(s.spanId),
            name: s.name,
            kind: KIND_OTEL[s.kind],
            startTime: otlpTimestamp(s.startMs),
            endTime: otlpTimestamp(s.endMs ?? s.startMs),
            attributes: [
                otlpAttribute("hcn.pid", process.pid),
                ...Object.entries(s.attributes).map(([k, v]) => otlpAttribute(k, v)),
            ],
        }
        if (s.parentSpanId) span.parentSpanId = toBase64(s.parentSpanId)
        if (s.status === "ERROR") span.status = { statusCode: 2, message: "" }
        return span
    }

    async shutdown(): Promise<void> {
        if (this.timer) {
            clearInterval(this.timer)
            this.timer = null
        }
        await this.flush()
    }
}
// ── Tracer ──

export interface TracerOptions {
    serviceName?: string
    exporters?: SpanExporter[]
}

export class Tracer {
    private readonly exporters: SpanExporter[]

    constructor(opts?: TracerOptions) {
        if (opts?.exporters && opts.exporters.length > 0) {
            this.exporters = opts.exporters
        } else {
            const list: SpanExporter[] = [new LogSpanExporter()]
            const otelEndpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim()
            if (otelEndpoint) {
                list.push(new OtlpJsonSpanExporter({ serviceName: opts?.serviceName }))
            }
            this.exporters = list
        }
    }

    /**
     * Открыть спан. `parent` — необязательный родительский контекст.
     * Без родителя спан становится КОРНЕМ нового трейса (traceId генерируется).
     */
    startSpan(
        name: string,
        attrs?: Record<string, unknown>,
        parent?: TraceContext | null,
    ): SpanHandle {
        const traceId = parent ? parent.traceId : randomHex(16)
        const parentSpanId = parent ? parent.spanId : undefined
        const spanId = randomHex(8)
        const span: TraceSpan = {
            name,
            traceId,
            spanId,
            parentSpanId,
            kind: parent ? "INTERNAL" : "SERVER",
            startMs: Date.now(),
            status: "OK",
            attributes: { ...(attrs ?? {}) },
        }
        let closed = false
        const tracer = this
        const deliver = () => {
            if (tracer.exporters.length === 0) return
            for (const e of tracer.exporters) {
                try {
                    e.export([span])
                } catch {
                    // Экспортёр не должен валить бизнес-логику.
                }
            }
        }
        const handle: SpanHandle = {
            span,
            end(extra?: Record<string, unknown>) {
                if (closed) return
                closed = true
                if (extra) Object.assign(span.attributes, extra)
                span.endMs = Date.now()
                deliver()
            },
            error(err?: unknown) {
                if (closed) return
                closed = true
                span.status = "ERROR"
                span.endMs = Date.now()
                if (err instanceof Error) span.attributes.errorMessage = err.message
                else if (err !== undefined) span.attributes.error = String(err)
                deliver()
            },
            child(childName: string, childAttrs?: Record<string, unknown>): SpanHandle {
                return tracer.startSpan(childName, childAttrs, {
                    traceId: span.traceId,
                    spanId: span.spanId,
                })
            },
            context(): TraceContext {
                return { traceId: span.traceId, spanId: span.spanId }
            },
        }
        return handle
    }

    async shutdown(): Promise<void> {
        for (const e of this.exporters) {
            try {
                await e.shutdown()
            } catch {
                // игнорируем ошибки при завершении
            }
        }
    }
}

/** No-op трейсер/спан для конструкторов без наблюдаемости и тестов. */
export const noopTracer = new Tracer({ exporters: [] })
export const noopSpan: SpanHandle = {
    span: {
        name: "noop",
        traceId: "0".repeat(32),
        spanId: "0".repeat(16),
        kind: "INTERNAL",
        startMs: 0,
        status: "OK",
        attributes: {},
    },
    end() {},
    error() {},
    child(name: string, attrs?: Record<string, unknown>): SpanHandle {
        return noopSpan
    },
    context(): TraceContext {
        return { traceId: "0".repeat(32), spanId: "0".repeat(16) }
    },
}

/**
 * Извлечь родительский контекст из W3C `traceparent`
 * (`00-<traceId32hex>-<spanId16hex>-<flags>`) — для связи внешних трейсов.
 */
export function extractTraceContext(traceparent?: string | null): TraceContext | null {
    if (!traceparent) return null
    const parts = traceparent.trim().split("-")
    if (parts.length !== 4) return null
    const traceId = parts[1]
    const spanId = parts[2]
    if (!/^[0-9a-f]{32}$/i.test(traceId)) return null
    if (!/^[0-9a-f]{16}$/i.test(spanId)) return null
    return { traceId: traceId.toLowerCase(), spanId: spanId.toLowerCase() }
}
