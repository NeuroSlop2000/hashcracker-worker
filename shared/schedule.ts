// shared/schedule.ts
//
// Расписание работы воркера: чистая логика «находится ли воркер сейчас в рабочем
// окне». Не выполняет ввод-вывод. Типы/дефолты/валидация расписания — в
// `shared/workerConfig.ts` (поле `schedule`).
//
// Соглашение о нумерации дней недели в массиве `schedule.days`:
//   0 = Понедельник, 1 = Вторник, …, 6 = Воскресенье.

import type { WorkerScheduleConfig } from "./workerConfig"

/**
 * Индекс дня недели в массиве `days` (0=Пн … 6=Вс) из JS-даты
 * (в JS `getDay()` вернёт 0=Вс … 6=Сб).
 */
export function weekdayIndex(now: Date): number {
    // Сдвиг на 6: Воскресенье (0) → 6, Понедельник (1) → 0, …, Суббота (6) → 5.
    return (now.getDay() + 6) % 7
}

/** Перевести "HH:MM" в минуты от полуночи (0..1440). Невалидное/пустое → 0. */
export function timeToMinutes(t: string): number {
    const m = /^(\d{1,2}):(\d{2})$/.exec((t ?? "").trim())
    if (!m) return 0
    const h = Number(m[1])
    const min = Number(m[2])
    if (h > 24 || min > 59) return 0
    return h * 60 + min
}

/**
 * Находится ли воркер прямо сейчас в рабочем окне по расписанию.
 * Если расписание выключено (`enabled: false`) — всегда `true` (работает всегда).
 * День с `from === to` считается нерабочим. Поддерживаются ночные смены,
 * когда окно пересекает полночь (например 22:00–06:00).
 */
export function isWithinSchedule(schedule: WorkerScheduleConfig, now: Date = new Date()): boolean {
    if (!schedule.enabled) return true
    const day = schedule.days[weekdayIndex(now)]
    if (!day) return true
    const from = timeToMinutes(day.from)
    const to = timeToMinutes(day.to)
    if (from === to) return false // день «не работает»
    const cur = now.getHours() * 60 + now.getMinutes()
    if (to > from) return cur >= from && cur < to
    // Ночная смена, окно пересекает полночь.
    return cur >= from || cur < to
}