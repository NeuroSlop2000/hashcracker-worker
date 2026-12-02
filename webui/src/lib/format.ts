// webui/src/lib/format.ts
// Вспомогательные форматтеры и метаданные статусов для дашборда воркера.
//
// Тема UI — строгая чёрно-белая (градации серого): базовые поверхности и текст
// монохромны. ЦВЕТНЫЕ акценты зарезервированы ТОЛЬКО под статусы:
//   🟢 зелёный  — успех / онлайн / найдено / завершено;
//   🟡 жёлтый   — ожидание / занят / переподключение / предупреждение;
//   🔴 красный  — ошибка / офлайн / провал / деградация.
// Никаких других цветовых акцентов в интерфейсе нет.

import type {
    WebUiOrderStatus,
    WebUiWorkerStatus,
} from "../../../shared/webUiProtocol"

/** Си-подобное форматирование больших чисел: 1500 → "1 500". */
export function formatInt(value: number): string {
    return new Intl.NumberFormat("ru-RU").format(Math.round(value))
}

/**
 * Размер в байтах в человекочитаемом виде: 512 → "512 Б", 1536 → "1.5 КБ",
 * 1073741824 → "1 ГБ". Используется для выбранного файла со списком хешей
 * (batch-загрузка), чтобы до отправки было видно его размер.
 */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "—"
    if (bytes < 1024) return `${Math.round(bytes)} Б`
    const units = ["КБ", "МБ", "ГБ", "ТБ"]
    let value = bytes / 1024
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit++
    }
    const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2
    return `${value.toFixed(digits).replace(/\.0+$/, "")} ${units[unit]}`
}

/** Форматирование скорости (значений в секундах) в международных единицах: K, M, G, T. */
export function formatRate(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return "0"
    const units = ["", "K", "M", "G", "T", "P"]
    const log = Math.min(units.length - 1, Math.floor(Math.log10(value) / 3))
    const scaled = value / Math.pow(10, log * 3)
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2
    return `${scaled.toFixed(digits)} ${units[log]}`
}

/**
 * Компактное число без потери значимости: крупные — с разделителями разрядов
 * ("1 500 000"), дробные — до 6 знаков без хвостовых нулей ("0.140237",
 * "2.5"). Используется для коэффициентов и цен за итерацию в разделе «Пул».
 */
export function formatNumber(value: number): string {
    if (!Number.isFinite(value)) return "—"
    const abs = Math.abs(value)
    if (abs >= 1000) return formatInt(value)
    if (abs > 0 && abs < 0.001) return value.toPrecision(3)
    return String(Number(value.toFixed(6)))
}

/**
 * Эквивалент RTX 4070 Super (количество карт) с адаптивной точностью по
 * значимым цифрам: 123 → "123", 12.34 → "12.3", 1.834 → "1.83",
 * 0.01234 → "0.012", 0.001108 → "0.0011".
 *
 * НИКОГДА не отдаёт «0.0» для ненулевого значения: малое, но реальное
 * покрытие пула (например 0.11 % одной карты) должно оставаться видимым,
 * а не схлопываться в ноль из-за фиксированного `toFixed(1)`.
 * null/NaN/Infinity → «—» (бенчмарка нет / значение неизвестно), 0 → «0».
 */
export function formatRtxEquivalent(value: number | null): string {
    if (value === null || !Number.isFinite(value)) return "—"
    if (value === 0) return "0"
    const abs = Math.abs(value)
    if (abs >= 100) return value.toFixed(0)
    if (abs >= 10) return value.toFixed(1)
    if (abs >= 1) return value.toFixed(2)
    if (abs >= 0.01) return value.toFixed(3)
    // Меньше 0.01 карты — две значимые цифры («0.0011», «0.00042»).
    return value.toPrecision(2)
}

/**
 * Доля одной карты в процентах для значений в интервале (0, 1) карты —
 * чтобы масштаб «0.0011 карты» был очевиден: 0.001108 → «0.11».
 * null — доля не нужна (0 или ≥ 1 карты) либо значение неизвестно.
 */
export function formatCardSharePercent(cards: number | null): string | null {
    if (cards === null || !Number.isFinite(cards) || cards <= 0 || cards >= 1) {
        return null
    }
    const percent = cards * 100
    const text =
        percent >= 10
            ? percent.toFixed(1)
            : percent >= 1
              ? percent.toFixed(2)
              : percent.toPrecision(2)
    // Без хвостовых нулей: «10.0» → «10», «0.0050» → «0.005».
    return text.includes("e") ? text : text.replace(/\.?0+$/, "")
}

/**
 * Возраст замера относительно текущего момента: «только что», «5 мин назад»,
 * «3 ч назад», «2 дн назад». Нужен, чтобы по последним известным замерам
 * можно было оценить, насколько им ещё можно доверять.
 *
 * `updatedAt` — мс Unix epoch; 0/null/некорректное — «неизвестно» (запись
 * старого формата, время замера не сохранилось).
 */
export function formatAge(
    updatedAt: number | null | undefined,
    now: number = Date.now(),
): string {
    if (
        updatedAt === null ||
        updatedAt === undefined ||
        !Number.isFinite(updatedAt) ||
        updatedAt <= 0
    ) {
        return "неизвестно"
    }
    const ageMs = Math.max(0, now - updatedAt)
    const minutes = Math.floor(ageMs / 60_000)
    if (minutes < 1) return "только что"
    if (minutes < 60) return `${minutes} мин назад`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours} ч назад`
    const days = Math.floor(hours / 24)
    return `${days} дн назад`
}

/** Тон давности метрики: только статусные цвета (см. StatusDot). */
export type MetricAgeTone = "success" | "warning" | "error" | "neutral"

/** Порог «свежо»: до 24 часов включительно. */
export const METRIC_FRESH_MS = 24 * 60 * 60 * 1000
/** Порог «устаревает»: от 24 часов до 7 дней включительно. */
export const METRIC_STALE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Цвет давности замера (правило проекта: цвет — только для статусов):
 *   ≤ 24 ч   — success (зелёный, замер свежий);
 *   24 ч–7 дн — warning (жёлтый, устаревает);
 *   > 7 дн   — error (красный, древний);
 *   неизвестно (0/null) — neutral (серый).
 */
export function metricAgeTone(
    updatedAt: number | null | undefined,
    now: number = Date.now(),
): MetricAgeTone {
    if (
        updatedAt === null ||
        updatedAt === undefined ||
        !Number.isFinite(updatedAt) ||
        updatedAt <= 0
    ) {
        return "neutral"
    }
    const ageMs = Math.max(0, now - updatedAt)
    if (ageMs <= METRIC_FRESH_MS) return "success"
    if (ageMs <= METRIC_STALE_MS) return "warning"
    return "error"
}

/** Время выполнения в компактном виде: 90 → "1 мин 30 с", 5000 → "1 ч 23 мин". */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return "—"
    const totalSec = Math.floor(ms / 1000)
    const h = Math.floor(totalSec / 3600)
    const m = Math.floor((totalSec % 3600) / 60)
    const s = totalSec % 60
    if (h > 0) return `${h} ч ${m} мин`
    if (m > 0) return `${m} мин ${s} с`
    return `${s} с`
}

/**
 * Оценка времени (ETA) в человекочитаемом виде: 7 → "~7 с", 90 → "~2 мин",
 * 10800 → "~3 ч", 129600 → "~1.5 дн". Значение приблизительное (это прогноз
 * по фактическим скоростям пула), поэтому всегда с префиксом «~».
 * Для null/некорректного значения — прочерк (ETA невычислима).
 */
export function formatEta(seconds: number | null): string {
    if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—"
    if (seconds < 60) return `~${Math.max(1, Math.round(seconds))} с`
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `~${minutes} мин`
    const hours = Math.round(minutes / 60)
    if (hours < 24) return `~${hours} ч`
    const days = hours / 24
    // До 10 дней — одна десятая (1.5 дн), дальше — целые дни.
    const value = days < 10 ? days.toFixed(1).replace(/\.0$/, "") : String(Math.round(days))
    return `~${value} дн`
}

/** Метка времени в локальном времени. */
export function formatTime(ts: number): string {
    if (!Number.isFinite(ts) || ts <= 0) return "—"
    return new Date(ts).toLocaleTimeString("ru-RU")
}

export interface StatusMeta {
    label: string
    /** Skeleton v5 preset-класс бейджа (цветовая утилита). */
    badgeClass: string
}

/** Человекочитаемое состояние воркера + Skeleton v5 preset-класс бейджа. */
export function statusMeta(status: WebUiWorkerStatus | undefined): StatusMeta {
    switch (status) {
        case "busy":
            return { label: "Занят", badgeClass: "preset-filled-primary-500" }
        case "degraded":
            return { label: "Ошибка GPU", badgeClass: "preset-filled-error-500" }
        case "idle":
            return { label: "Свободен", badgeClass: "preset-filled-success-500" }
        case "starting":
        default:
            return { label: "Запуск", badgeClass: "preset-filled-surface-800-200" }
    }
}