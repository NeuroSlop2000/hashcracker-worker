import { createLogger, LoggerOptions, LevelName } from "logger-logs";

type LogLevel = LevelName;

/**
 * Формат вывода логов.
 *
 *  - `json`   — каждая запись — одна JSON-строка (timestamp, level, name, msg,
 *               context, pid, hostname). Читается любым лог-шиппером/агрегатором
 *               (Promtail/Loki/Grafana Logs, Dozzle, Vector, ...).
 *  - `pretty` — цветной человекочитаемый вывод для разработки.
 *  - `logfmt` — компактный `key=value` формат.
 *
 * Выбор формата: явный `LOG_FORMAT`, иначе `json` в production, `pretty` иначе.
 */
function resolveFormat(): "json" | "pretty" | "logfmt" {
    const f = (process.env.LOG_FORMAT || "").trim().toLowerCase()
    if (f === "json" || f === "pretty" || f === "logfmt") return f
    return process.env.NODE_ENV === "production" ? "json" : "pretty"
}

/**
 * Поля, значения которых МАСКИРУЮТСЯ в структурированном контексте любой записи.
 * Ключи сравниваются без учёта регистра и рекурсивно по всему context.
 * Служат страховкой от утечек паролей/хешей в структурированные поля логов
 * (в бизнес-логике пароль кладётся только в msg).
 */
const REDACT = ["password", "hashValue", "secret", "apiKey", "authorization"]

const format = resolveFormat()

// Базовая конфигурация — структурированная запись с навигационным контекстом.
const baseConfig: LoggerOptions = {
    level: (process.env.LOG_LEVEL as LogLevel) || (format === "json" ? "info" : "debug"),
    format,
    // Цвета нужны только в pretty-режиме (в JSON они испортили бы вывод).
    colors: format === "pretty",
    captureCallSite: true, // Показывает файл и строку вызова
    // Базовая структурная информация, влитая в КАЖДУЮ запись.
    context: {
        app: "hashcrack-network",
        pid: process.pid,
        host: process.env.HOSTNAME || "localhost",
    },
    // Сериализаторы: `Error` → { message, stack } (вместо [object Object]).
    serializers: {
        err: (value: unknown) =>
            value instanceof Error
                ? { message: value.message, stack: value.stack }
                : value,
    },
    redact: REDACT,
}

// Фабрика для создания логгера с именем (имя попадает в поле `name` записи).
function createPrefixedLogger(name: string) {
    return createLogger({
        ...baseConfig,
        name: name,
    })
}

// Экспортируем готовые логгеры
export const serverLogger = createPrefixedLogger(" SERVER ] [        ")
export const workerLogger = createPrefixedLogger("        ] [ WORKER ")

// Базовый логгер без имени
export const logger = createLogger(baseConfig)

/**
 * Создать дочерний (span/request-scoped) логгер с доп. контекстом.
 * Пример: `const log = childLogger({ taskId, workerId })` — каждая следующая
 * запись этого логгера автоматически несёт эти поля. Удобно для группировки
 * логов по сущности без ручной передачи полей в каждый вызов.
 */
export function childLogger(bindings: Record<string, unknown>) {
    return serverLogger.child(bindings)
}
