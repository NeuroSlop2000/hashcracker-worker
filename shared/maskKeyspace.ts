// shared/maskKeyspace.ts
//
// ── АНАЛИТИЧЕСКИЙ РАСЧЁТ ЧИСЛА КАНДИДАТОВ ПО МАСКЕ hashcat (`-a 3`) ──
//
// ── ДВЕ РАЗНЫЕ ВЕЛИЧИНЫ (не путать!) ──
//
//   1. keyspaceLoops (ЦИКЛЫ hashcat) — ровно то, что печатает
//      `hashcat --keyspace`. В ЭТИХ единицах работают `--skip`/`--limit`, а
//      значит и нарезка чанков (chunk.skip / chunk.limit).
//
//   2. totalCandidates (КАНДИДАТЫ) — аналитический продукт размеров чарсетов
//      маски (реальные проверяемые строки). Используется ТОЛЬКО для цены,
//      ETA, RTX-эквивалента и статистики.
//
//   3. loopSize = totalCandidates / keyspaceLoops — сколько КАНДИДАТОВ
//      приходится на один ЦИКЛ. Вычисляется делением, а НЕ «угадывается» как
//      размер первой позиции: hashcat выбирает размер цикла по оптимизации
//      ядра. Проверено на реальном hashcat 6.2.6 / 7.1.2:
//
//      маска       --keyspace   кандидатов   loopSize
//      ?d          1            10           10
//      ?d?d        10           100          10
//      ?l?l        26           676          26
//      ?a?a        95           9025         95
//      ?u?d?d?d    1000         26000        26
//      ?d^6        10000        1000000      100    ← НЕ размер первой позиции (10)
//      ?d^8        100000       100000000    1000   ← НЕ размер первой позиции (10)
//
// ИНВАРИАНТЫ (нарушать нельзя — на них держится нарезка чанков):
//   1. `hashcat --skip/--limit` считаются В ЦИКЛАХ. Чанк `skip..skip+limit`
//      покрывает ЦИКЛЫ, а не кандидатов. Поэтому сумма limit по всем чанкам
//      обязана равняться `--keyspace`, skip идёт `0..keyspace-1` без дыр, и
//      НИКОГДА не отправляется `skip + limit > keyspace` (hashcat отвечает
//      exit 2 «Restore value is greater than keyspace»).
//   2. Кандидаты (`totalCandidates`) — аналитический продукт чарсетов. Только
//      они входят в цену/депозит (taskDepositCost), ETA, RTX и статистику.
//   3. Размеры встроенных чарсетов: ?d=10, ?l=26, ?u=26, ?s=33, ?a=95,
//      ?b=256. Дополнительно hashcat поддерживает hex-чарсеты ?h=16 / ?H=16.
//   4. `??` — ЛИТЕРАЛЬНЫЙ знак вопроса (одна позиция, один символ). Другие
//      пары `?X` с неизвестным X — не наша семантика: возвращаем null.
//   5. Любой обычный символ (включая обратный слэш `\`) — литерал, 1 символ.
//      В масках hashcat обратный слэш НЕ является escape-символом (для `?`
//      escape — это `??`), поэтому `\?` — литерал `\` + синтаксическая ошибка
//      на одиночном `?` → null.
//   6. Кастомные чарсеты `?1..?4` поддерживаются ТОЛЬКО если переданы их
//      определения (`customCharsets`). В этом проекте кастомных чарсетов в
//      конфиге нет, поэтому по умолчанию маска с `?1..?4` → null
//      («не поддерживается»), а калькулятор keyspace сообщает понятную ошибку.
//   7. Переполнение (результат больше Number.MAX_SAFE_INTEGER) → null: такие
//      keyspace нельзя безопасно резать на чанки и сравнивать как целые.
//
// Модуль ЧИСТЫЙ: никакого I/O, hashcat не запускается. Один и тот же результат
// для одной и той же маски на сервере, воркере и тестах.

/** Размеры встроенных чарсетов hashcat (число символов в наборе). */
export const HASHCAT_CHARSET_SIZES: Readonly<Record<string, number>> =
    Object.freeze({
        "?d": 10, // digits          0-9
        "?l": 26, // lowercase       a-z
        "?u": 26, // uppercase       A-Z
        "?s": 33, // special         пробел + пунктуация ASCII
        "?a": 95, // all printable   ?l + ?u + ?d + ?s
        "?b": 256, // binary         0x00-0xff
        "?h": 16, // hex lowercase  0-9a-f
        "?H": 16, // hex uppercase  0-9A-F
    })

/**
 * Определения кастомных чарсетов hashcat `-1..-4` (значения флагов, например
 * `["?l?d", null, null, null]`). `null`/`undefined` — чарсет не задан.
 *
 * В текущем проекте источник таких определений отсутствует (маски с `?1..?4`
 * не поддерживаются на уровне API/конфига), поэтому сервер передаёт пустой
 * объект и получает null для таких масок. Параметр существует, чтобы
 * аналитика была готова к подключению кастомных чарсетов без переписывания.
 */
export interface MaskKeyspaceOptions {
    customCharsets?: ReadonlyArray<string | null | undefined>
}

/** Результат разбора маски. */
export interface MaskAnalysis {
    /** Число позиций маски (длина пароля/кандидата). */
    positions: number
    /** Сколько РЕАЛЬНЫХ кандидатов перебирает маска. */
    candidateCount: number
    /**
     * Размер чарсета ПЕРВОЙ позиции (справочно). НЕ равен размеру цикла
     * hashcat для длинных масок: loopSize = candidateCount / --keyspace
     * вычисляется в `computeLoopSize`, а не угадывается по этой величине.
     * Для литерала в первой позиции равен 1.
     */
    firstCharsetSize: number
}

/**
 * Разобрать ОДНО определение кастомного чарсета в число символов.
 * Поддерживаются встроенные наборы (?d/?l/?u/?s/?a/?b/?h/?H), `??` (литерал
 * `?`) и обычные литералы (каждый — 1 символ). Вложенные `?1..?4` и любые
 * неизвестные `?X` не поддерживаются → null.
 */
function customCharsetSize(definition: string): number | null {
    if (typeof definition !== "string" || definition.length === 0) return null

    let size = 0
    for (let i = 0; i < definition.length; ) {
        if (definition[i] !== "?") {
            size += 1
            i += 1
            continue
        }
        if (i + 1 >= definition.length) return null // висячий '?'
        const token = definition.slice(i, i + 2)
        if (token === "??") {
            size += 1
            i += 2
            continue
        }
        const builtin = HASHCAT_CHARSET_SIZES[token]
        if (builtin === undefined) return null // ?1..?4 / ?x — не поддержано
        size += builtin
        i += 2
    }
    return size > 0 ? size : null
}

/** Разобрать кастомные чарсеты в массив размеров (null — не задан/невалиден). */
function resolveCustomCharsets(
    options: MaskKeyspaceOptions,
): Array<number | null> {
    const defs = options.customCharsets ?? []
    return [0, 1, 2, 3].map((i) => {
        const def = defs[i]
        return def === null || def === undefined
            ? null
            : customCharsetSize(def)
    })
}

/**
 * Разобрать маску hashcat и посчитать РЕАЛЬНОЕ число кандидатов.
 *
 * @returns `null` — маска невалидна/неподдерживаема (неизвестный плейсхолдер,
 *          незакрытый `?`, не задан кастомный чарсет, переполнение). Вызывающий
 *          код обязан ЯВНО обработать null (калькулятор keyspace сообщает
 *          понятную ошибку: кандидатов нельзя угадывать по `--keyspace`).
 */
export function analyzeMask(
    mask: string,
    options: MaskKeyspaceOptions = {},
): MaskAnalysis | null {
    if (typeof mask !== "string" || mask.length === 0) return null

    const custom = resolveCustomCharsets(options)
    const sizes: number[] = []

    for (let i = 0; i < mask.length; ) {
        if (mask[i] !== "?") {
            // Литеральный символ (в т.ч. обратный слэш) — ровно 1 вариант.
            sizes.push(1)
            i += 1
            continue
        }

        if (i + 1 >= mask.length) return null // висячий '?' — syntax error hashcat
        const token = mask.slice(i, i + 2)

        if (token === "??") {
            // ЛИТЕРАЛЬНЫЙ знак вопроса: одна фиксированная позиция.
            sizes.push(1)
            i += 2
            continue
        }

        // Кастомные чарсеты ?1..?4 — только при наличии определения.
        if (token[1] >= "1" && token[1] <= "4") {
            const size = custom[Number(token[1]) - 1]
            if (size === null || size === undefined) return null
            sizes.push(size)
            i += 2
            continue
        }

        const builtin = HASHCAT_CHARSET_SIZES[token]
        if (builtin === undefined) return null // неизвестный ?X
        sizes.push(builtin)
        i += 2
    }

    if (sizes.length === 0) return null

    let candidateCount = 1
    for (const size of sizes) {
        candidateCount *= size
        // Переполнение / потеря точности → не поддерживаем (null), а не врём
        // числом, которое нельзя корректно резать на чанки.
        if (!Number.isSafeInteger(candidateCount) || candidateCount <= 0) {
            return null
        }
    }

    return {
        positions: sizes.length,
        candidateCount,
        firstCharsetSize: sizes[0],
    }
}

/** Число реальных кандидатов по маске (null — не поддерживается). */
export function maskCandidateCount(
    mask: string,
    options: MaskKeyspaceOptions = {},
): number | null {
    return analyzeMask(mask, options)?.candidateCount ?? null
}

/**
 * Псевдоним `maskCandidateCount` для читаемости на местах вызова:
 * «посчитать keyspace (кандидатов) по маске».
 */
export function calculateMaskKeyspace(
    mask: string,
    options: MaskKeyspaceOptions = {},
): number | null {
    return maskCandidateCount(mask, options)
}

/**
 * Размер чарсета ПЕРВОЙ позиции маски. Справочное значение аналитики
 * (НЕ множитель перевода `--keyspace` → кандидаты: размер цикла hashcat может
 * отличаться, см. `computeLoopSize`). null — маска не поддерживается.
 */
export function maskFirstCharsetSize(
    mask: string,
    options: MaskKeyspaceOptions = {},
): number | null {
    return analyzeMask(mask, options)?.firstCharsetSize ?? null
}

/**
 * Размер ЦИКЛА hashcat в КАНДИДАТАХ: `totalCandidates / keyspaceLoops`.
 *
 * Именно столько кандидатов покрывает один юнит `--skip/--limit`.
 * Вычисляется делением, а НЕ берётся из размера первой позиции: для `?d^6`
 * hashcat даёт loopSize 100, а не 10 (см. таблицу в шапке файла).
 *
 * @returns целое положительное число или `null`, если деление не даёт целого
 *          (вызывающий код обязан предупредить: нарезка всё равно идёт по
 *          циклам, а цена — по кандидатам).
 */
export function computeLoopSize(
    candidates: number,
    loops: number,
): number | null {
    if (!Number.isSafeInteger(candidates) || candidates <= 0) return null
    if (!Number.isSafeInteger(loops) || loops <= 0) return null
    if (candidates % loops !== 0) return null
    const loopSize = candidates / loops
    return Number.isSafeInteger(loopSize) && loopSize > 0 ? loopSize : null
}
