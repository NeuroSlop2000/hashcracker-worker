// webui/src/lib/search.ts
//
// УМНЫЙ ПОИСК по таблицам дашборда (раздел «Пул»).
//
// Требование: поле поиска фильтрует строки ПО ВСЕМ колонкам и значениям —
// case-insensitive подстрока. Числа матчатся и в ФОРМАТИРОВАННОМ виде
// («1.5 MH/s», «1 500 000»), и в СЫРОМ (исходное число). Для этого на каждую
// строку строится поисковый индекс: label + hashmode + все числа в сыром и
// форматированном виде (см. `numberForms`), а сравнение идёт по
// канонизированной форме (нижний регистр, без пробелов, без хвостовых нулей
// в дробной части) — так «1.5 MH/s» находит «1.50 M H/s».
//
// Подсветка: `findMatchRange` возвращает диапазон в ИСХОДНОЙ строке (даже
// если совпадение найдено по канонической форме — индексы переводятся обратно
// через карту), `highlightSegments` режет текст на подсвеченные/обычные части.

import { formatInt } from "./format"

/** Каноническая форма строки + карта «символ канона → индекс в оригинале». */
interface Compact {
    value: string
    map: number[]
}

/**
 * Нижний регистр, без пробелов, без хвостовых нулей в дробной части.
 * `map[i]` — индекс символа канона в исходной строке (для подсветки).
 */
function compactWithMap(text: string): Compact {
    const chars: string[] = []
    const map: number[] = []
    for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (/\s/.test(ch)) continue
        chars.push(ch.toLowerCase())
        map.push(i)
    }

    // Убираем хвостовые нули дробных чисел: "1.50" → "1.5", "2.000" → "2".
    const joined = chars.join("")
    const drop = new Set<number>()
    const decimal = /\.(\d+)/g
    let match: RegExpExecArray | null
    while ((match = decimal.exec(joined)) !== null) {
        const fractionStart = match.index + 1
        const fraction = match[1]
        let end = fractionStart + fraction.length
        while (end > fractionStart + 1 && joined[end - 1] === "0") end--
        for (let i = end; i < fractionStart + fraction.length; i++) drop.add(i)
        // Дробная часть целиком из нулей — убираем и точку ("2.000" → "2").
        if (end === fractionStart + 1 && joined[fractionStart] === "0") {
            drop.add(match.index)
            drop.add(fractionStart)
        }
    }

    const value: string[] = []
    const cleanedMap: number[] = []
    for (let i = 0; i < chars.length; i++) {
        if (drop.has(i)) continue
        value.push(chars[i])
        cleanedMap.push(map[i])
    }
    return { value: value.join(""), map: cleanedMap }
}

/**
 * Найти запрос в строке: сначала обычная case-insensitive подстрока, затем —
 * канонизированная (пробелы/регистр/хвостовые нули не важны). Возвращает
 * диапазон [start, end) в ИСХОДНОЙ строке либо null.
 */
export function findMatchRange(text: string, query: string): [number, number] | null {
    const q = query.trim()
    if (!q || !text) return null

    const direct = text.toLowerCase().indexOf(q.toLowerCase())
    if (direct >= 0) return [direct, direct + q.length]

    const compactQuery = compactWithMap(q).value
    if (!compactQuery) return null
    const compactText = compactWithMap(text)
    const index = compactText.value.indexOf(compactQuery)
    if (index < 0) return null
    const start = compactText.map[index]
    const end = compactText.map[index + compactQuery.length - 1] + 1
    return [start, end]
}

/** true — строка содержит запрос (по правилам `findMatchRange`). */
export function matchesQuery(text: string, query: string): boolean {
    return findMatchRange(text, query) !== null
}

export interface HighlightSegment {
    text: string
    match: boolean
}

/** Разбить текст на сегменты для подсветки (пустой запрос — один обычный сегмент). */
export function highlightSegments(text: string, query: string): HighlightSegment[] {
    const range = findMatchRange(text, query)
    if (!range) return [{ text, match: false }]
    const [start, end] = range
    const segments: HighlightSegment[] = []
    if (start > 0) segments.push({ text: text.slice(0, start), match: false })
    segments.push({ text: text.slice(start, end), match: true })
    if (end < text.length) segments.push({ text: text.slice(end), match: false })
    return segments
}

/**
 * Формы одного числа для поискового индекса: сырое число, разряды
 * («1 500 000») и «скоростные» формы с единицами («1.5 M», «1.5 M H/s»,
 * «1500000 H/s») в 0/1/2 знаках после точки.
 */
export function numberForms(value: number): string[] {
    if (!Number.isFinite(value)) return []
    const forms = new Set<string>()
    forms.add(String(value))
    forms.add(formatInt(value))

    // Дробные формы: для нецелых не округляем до целого (иначе «1.5 M»
    // ложно совпадало бы с «2 M»).
    const baseDigits = Number.isInteger(value) ? [0, 1, 2] : [1, 2, 6]
    for (const digits of baseDigits) {
        const fixed = value.toFixed(digits)
        forms.add(fixed)
        forms.add(`${fixed} H/s`)
        forms.add(`${fixed}H/s`)
        forms.add(`${fixed} %`)
        forms.add(`${fixed}%`)
    }

    const units = ["", "K", "M", "G", "T", "P"]
    const abs = Math.abs(value)
    if (abs >= 1000) {
        const log = Math.min(units.length - 1, Math.floor(Math.log10(abs) / 3))
        const scaled = value / Math.pow(10, log * 3)
        const unit = units[log]
        const scaledDigits = Number.isInteger(scaled) ? [0, 1, 2] : [1, 2]
        for (const digits of scaledDigits) {
            const s = scaled.toFixed(digits)
            for (const u of [`${unit}`, `${unit} H/s`, `${unit}H/s`, ` ${unit} H/s`]) {
                forms.add(`${s} ${u}`.trim())
                forms.add(`${s}${u}`.trim())
            }
        }
    }
    return [...forms]
}
