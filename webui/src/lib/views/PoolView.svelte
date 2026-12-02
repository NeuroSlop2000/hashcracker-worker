<script lang="ts">
    // webui/src/lib/views/PoolView.svelte
    // «Пул» — состояние сети целиком: готовые/занятые узлы, волатильность за
    // 24 ч и экономика по hashmode («сколько воркер получает за работу»).
    // Данные приходят сообщением `pool_state` (воркер проксирует
    // GET /api/v1/pool/stats); воркер ничего не пересчитывает.
    //
    // ЕДИНИЦЫ: available / busy / total / supply / средняя 24ч — в ИТЕРАЦИЯХ/с
    // («итер/с», keyspace-единицы/с), а не в хешах/с. Колонка «хеши, H/s» —
    // реальные кандидаты/с (Σ hcSpeed без multiplier); с ней сравнивается
    // бенчмарк и считается эквивалент RTX. У каждой подписи есть единица.
    //
    // УМНЫЙ ПОИСК (сверху): фильтрует строки по ВСЕМ колонкам и значениям —
    // case-insensitive подстрока; числа матчатся и в форматированном виде
    // («1.5 M итер/с», «1 500 000»), и в сыром (исходное число); совпадения
    // подсвечиваются (см. lib/search.ts, ui/Highlight.svelte).
    //
    // ЭКВИВАЛЕНТ RTX: значение показывается с адаптивной точностью
    // (`formatRtxEquivalent`, НЕ фиксированный toFixed(1)), чтобы малое
    // покрытие пула не превращалось в «0.0». Для значений меньше одной карты
    // дополнительно выводится доля одной карты в процентах — иначе масштаб
    // «0.0011 карты» неочевиден.
    //
    // ВАЖНО про «воркеры с данными»: `readyWorkers` в строке hashmode — это
    // только узлы, по которым есть метрики по ЭТОМУ hashmode, а сводка «Готово
    // узлов» = `readyNodes` (все idle-узлы, любой hashmode). Готовый узел, ещё
    // не работавший на hashmode, в строку не попадает, хотя работу возьмёт
    // (assignChunk по worker_ready не фильтрует hashmode), — поэтому в колонке
    // показываем «N из M готовых» и поясняем разницу легендой.
    //
    // МЕТРИКИ БЕЗ TTL (экономика замеров): каждый замер мощности стоил кредитов,
    // поэтому метрики хранятся персистентно и НЕ исчезают через час. Строка
    // hashmode может существовать без единого текущего воркера: в ней
    // current-поля = 0, а «послед. замер, итер/с» (`lastKnownPowerIterPerSec`) и
    // «обновлено» (`lastMeasuredAt`) заполнены. Возраст замера окрашивается
    // ТОЛЬКО статусными цветами (см. `metricAgeTone`): ≤24 ч — зелёный,
    // 24 ч–7 дн — жёлтый, >7 дн — красный, неизвестно — серый.
    import { onMount } from "svelte"
    import * as worker from "../workerStore.svelte"
    import Highlight from "../ui/Highlight.svelte"
    import Metric from "../ui/Metric.svelte"
    import Panel from "../ui/Panel.svelte"
    import StatusDot from "../ui/StatusDot.svelte"
    import {
        formatAge,
        formatCardSharePercent,
        formatInt,
        formatNumber,
        formatRate,
        formatRtxEquivalent,
        metricAgeTone,
        type MetricAgeTone,
    } from "../format"
    import { matchesQuery, numberForms } from "../search"
    import type { WebUiPoolHashmodeStats } from "../../../../shared/webUiProtocol"

    const pool = $derived(worker.state.pool)
    let query = $state("")

    /** Одна ячейка таблицы: отображаемый текст + значения для поискового индекса. */
    interface CellValue {
        text: string
        /** Числа, которые попадают в индекс в сыром и форматированном виде. */
        numbers?: number[]
        /** Дополнительные строки индекса (например «2/1», «5%»). */
        extra?: string[]
        /** Статусный цвет ячейки (только для давности замера). */
        tone?: MetricAgeTone
    }

    interface PoolColumn {
        key: string
        label: string
        title?: string
        value: (
            stats: WebUiPoolHashmodeStats,
            hashmode: number,
            /** Всего готовых узлов пула (`WebUiPoolState.readyNodes`). */
            readyNodes: number,
        ) => CellValue
    }

    /**
     * Ячейка колонки «≈RTX 4070S»: адаптивная точность (`formatRtxEquivalent`)
     * + для значений меньше одной карты — доля одной карты в процентах.
     * Пример: 0.001108 → «≈ 0.0011 × (0.11 % карты)».
     */
    function rtxCellText(cards: number | null): string {
        if (cards === null) return "—"
        const share = formatCardSharePercent(cards)
        return `${formatRtxEquivalent(cards)} ${share === null ? "" : ` (${share} % карты)`}`
    }

    /**
     * Верхний показатель «Мощность пула»: адаптивная точность + доля одной
     * карты в скобках для значений меньше одной карты.
     * Пример: 0.001108 → «≈ 0.0011 × RTX 4070 Super (0.11 % одной карты)».
     */
    function rtxMetricText(cards: number | null): string {
        if (cards === null) return "—"
        if (cards > 1) {
            const share = formatCardSharePercent(cards)
            return `${formatRtxEquivalent(cards)} карт RTX 4070 Super${
                share === null ? "" : ` (${share} % одной карты)`
            }`
        } else {
            const share = formatCardSharePercent(cards)
            return `${share}% от RTX 4070 Super`
        }
    }

    /** Колонки таблицы: ровно те значения, которые видит пользователь. */
    const columns: PoolColumn[] = [
        {
            key: "label",
            label: "алгоритм",
            value: (s) => ({ text: s.label || "—" }),
        },
        {
            key: "hashmode",
            label: "hashmode",
            value: (_s, hashmode) => ({ text: String(hashmode), numbers: [hashmode] }),
        },
        {
            key: "workers",
            label: "воркеры с данными",
            title: "узлы, по которым известна мощность на этом hashmode (реально работали; метрики хранятся бессрочно, свежесть — в колонке «обновлено»)",
            value: (s, _hashmode, readyNodes) => ({
                text: `${s.readyWorkers} / ${s.busyWorkers} (из ${readyNodes} готовых)`,
                numbers: [s.readyWorkers, s.busyWorkers, readyNodes],
                extra: [
                    `${s.readyWorkers}/${s.busyWorkers}`,
                    `${s.readyWorkers} из ${readyNodes}`,
                    `${s.readyWorkers} из ${readyNodes} готовых`,
                    `из ${readyNodes} готовых`,
                    `${readyNodes} готовых`,
                ],
            }),
        },
        {
            key: "measuredAt",
            label: "обновлено",
            title:
                "возраст последнего ИЗВЕСТНОГО замера по hashmode (включая " +
                "офлайн-воркеров). Цвет: ≤24 ч — зелёный, 24 ч–7 дн — жёлтый, " +
                ">7 дн — красный, «неизвестно» — серый",
            value: (s) => {
                const age = formatAge(s.lastMeasuredAt)
                return {
                    text: age,
                    // Сырые значения возраста (мс и ISO) — для поиска по дате.
                    numbers: s.lastMeasuredAt === null ? [] : [s.lastMeasuredAt],
                    extra:
                        s.lastMeasuredAt === null
                            ? ["обновлено", "неизвестно", "нет данных", "возраст"]
                            : [
                                  "обновлено",
                                  "последний замер",
                                  "возраст",
                                  new Date(s.lastMeasuredAt).toLocaleString("ru-RU"),
                              ],
                    tone: metricAgeTone(s.lastMeasuredAt),
                }
            },
        },
        {
            key: "lastKnown",
            label: "послед. замер, итер/с",
            title:
                "последняя известная мощность hashmode в ИТЕРАЦИЯХ/с по всем " +
                "сохранённым метрикам (включая офлайн); показывается, когда " +
                "текущих воркеров по hashmode нет. В текущие available/supply/ETA " +
                "эта величина НЕ входит",
            value: (s) => {
                const hasCurrentWorkers = s.readyWorkers + s.busyWorkers > 0
                return {
                    text: hasCurrentWorkers
                        ? "—"
                        : `${formatRate(s.lastKnownPowerIterPerSec)} итер/с`,
                    // Оба последних известных значения + хеши/с — в поисковый
                    // индекс (пользователь может искать «3 M H/s»).
                    numbers: [
                        s.lastKnownPowerIterPerSec,
                        s.lastKnownHashesPerSec,
                    ],
                    extra: [
                        "итер/с",
                        "H/s",
                        "хеши/с",
                        "последний замер",
                        "послед. замер",
                        "последняя известная мощность",
                        `${formatRate(s.lastKnownHashesPerSec)} H/s`,
                    ],
                }
            },
        },
        {
            key: "available",
            label: "available, итер/с",
            title:
                "мощность готовых воркеров в ИТЕРАЦИЯХ/с (keyspace-единицы/с: " +
                "Σ hcSpeed / multiplier); это НЕ хеши/с",
            value: (s) => ({
                text: `${formatRate(s.availablePowerIterPerSec)} итер/с`,
                numbers: [s.availablePowerIterPerSec],
                extra: ["итер/с"],
            }),
        },
        {
            key: "busy",
            label: "busy, итер/с",
            title:
                "мощность занятых воркеров в ИТЕРАЦИЯХ/с (Σ hcSpeed / multiplier); " +
                "это НЕ хеши/с",
            value: (s) => ({
                text: `${formatRate(s.busyPowerIterPerSec)} итер/с`,
                numbers: [s.busyPowerIterPerSec],
                extra: ["итер/с"],
            }),
        },
        {
            key: "total",
            label: "всего, итер/с",
            title:
                "суммарная мощность пула в ИТЕРАЦИЯХ/с (available + busy); " +
                "это НЕ хеши/с",
            value: (s) => ({
                text: `${formatRate(s.poolPowerIterPerSec)} итер/с`,
                numbers: [s.poolPowerIterPerSec],
                extra: ["итер/с"],
            }),
        },
        {
            key: "hashes",
            label: "хеши, H/s",
            title:
                "замеренная мощность в ХЕШАХ/с (H/s — реальные кандидаты/с): " +
                "Σ hcSpeed, БЕЗ деления на multiplier; с этой величиной сравнивается бенчмарк",
            value: (s) => ({
                text: `${formatRate(s.hashesPerSec)} H/s (хеши/с)`,
                numbers: [s.hashesPerSec],
                extra: ["H/s", "хеши/с", "хеши"],
            }),
        },
        {
            key: "rtx",
            label: "≈RTX 4070S",
            title:
                "мощность hashmode в эквиваленте RTX 4070 Super (карт): " +
                "Σ hcSpeed в ХЕШАХ/с (H/s) / speed_hs бенчмарка; «—» — бенчмарка нет",
            value: (s) => {
                const cards = s.rtxEquivalent
                const share = formatCardSharePercent(cards)
                return {
                    text: rtxCellText(cards),
                    // Сырые значения: и карты, и их доля в процентах — чтобы
                    // умный поиск находил и «0.0011», и «0.11».
                    numbers: cards === null ? [] : [cards, cards * 100],
                    extra:
                        cards === null
                            ? []
                            : [
                                  ...(share === null
                                      ? []
                                      : [
                                            `${share} %`,
                                            `${share}%`,
                                            `${share} % карты`,
                                            "карты",
                                            "одной карты",
                                        ]),
                                  "RTX 4070 Super",
                                  "RTX 4070S",
                                  "rtx 4070",
                                  "H/s",
                                  "хеши/с",
                              ],
                }
            },
        },
        {
            key: "average",
            label: "средняя 24ч, итер/с",
            title:
                "средняя мощность за 24 часа в ИТЕРАЦИЯХ/с (при недостатке истории — " +
                "текущая available); это НЕ хеши/с",
            value: (s) => ({
                text: `${formatRate(s.averagePowerIterPerSec24h)} итер/с`,
                numbers: [s.averagePowerIterPerSec24h],
                extra: ["итер/с"],
            }),
        },
        {
            key: "volatility",
            label: "волат. 24ч",
            title: "волатильность мощности за 24 часа",
            value: (s) => ({
                text: `${formatInt(s.powerVolatility24hPercent)} %`,
                numbers: [s.powerVolatility24hPercent],
                extra: [`${s.powerVolatility24hPercent}%`],
            }),
        },
        {
            key: "baseComplexity",
            label: "коэф. базы",
            title: "базовый бенчмарк-коэффициент сложности (SHA256 = 1.0)",
            value: (s) => ({
                text: formatNumber(s.baseComplexity),
                numbers: [s.baseComplexity],
            }),
        },
        {
            key: "marketFactor",
            label: "коэф. рынка",
            title: "текущий рыночный множитель дефицита",
            value: (s) => ({
                text: formatNumber(s.marketFactor),
                numbers: [s.marketFactor],
            }),
        },
        {
            key: "basePrice",
            label: "цена/итер. база",
            title: "доход воркера за 1 итерацию по статической базе, cr",
            value: (s) => ({
                text: `${formatNumber(s.basePricePerIteration)} cr`,
                numbers: [s.basePricePerIteration],
            }),
        },
        {
            key: "marketPrice",
            label: "цена/итер. рынок",
            title: "доход воркера за 1 итерацию с текущим дефицитом, cr",
            value: (s) => ({
                text: `${formatNumber(s.marketPricePerIteration)} cr`,
                numbers: [s.marketPricePerIteration],
            }),
        },
        {
            key: "supply",
            label: "supply, итер/с",
            title:
                "предложение по hashmode в ИТЕРАЦИЯХ/с (Σ hcSpeed / multiplier); " +
                "то же, что poolSpeed замера и множитель дефицита",
            value: (s) => ({
                text: `${formatRate(s.supply)} итер/с`,
                numbers: [s.supply],
                extra: ["итер/с"],
            }),
        },
    ]

    interface PoolRow {
        hashmode: number
        stats: WebUiPoolHashmodeStats
        cells: Array<{
            column: PoolColumn
            text: string
            search: string[]
            /** Статусный цвет ячейки (пробрасывается из CellValue.tone). */
            tone?: MetricAgeTone
        }>
        /** Поисковый индекс строки: label + hashmode + все значения. */
        index: string[]
    }

    const rows = $derived.by<PoolRow[]>(() => {
        const byHashmode = pool?.byHashmode ?? {}
        // Все idle-узлы пула (любой hashmode) — для «N из M готовых» в строке.
        const readyNodes = pool?.readyNodes ?? 0
        return Object.entries(byHashmode)
            .map(([key, stats]) => {
                const hashmode = Number.parseInt(key, 10)
                const cells = columns.map((column) => {
                    const value = column.value(stats, hashmode, readyNodes)
                    const search = [
                        value.text,
                        ...(value.numbers ?? []).flatMap(numberForms),
                        ...(value.extra ?? []),
                    ]
                    return { column, text: value.text, search, tone: value.tone }
                })
                const index = [
                    stats.label,
                    String(hashmode),
                    `hashmode ${hashmode}`,
                    ...cells.flatMap((cell) => cell.search),
                ]
                return { hashmode, stats, cells, index }
            })
            .sort((a, b) => a.hashmode - b.hashmode)
    })

    /** Строки после умного поиска (пустой запрос — все строки). */
    const filteredRows = $derived.by<PoolRow[]>(() => {
        const q = query.trim()
        if (!q) return rows
        return rows.filter((row) => row.index.some((text) => matchesQuery(text, q)))
    })

    /** Совпала ли ячейка — для подсветки (в т.ч. скрытых форм числа). */
    function cellMatches(search: string[]): boolean {
        const q = query.trim()
        return q.length > 0 && search.some((text) => matchesQuery(text, q))
    }

    /**
     * Статусный цвет ячейки. Цвет в UI зарезервирован под состояния, поэтому
     * окрашивается ТОЛЬКО давность замера (и ничего больше):
     * зелёный ≤24 ч / жёлтый 24 ч–7 дн / красный >7 дн / серый — неизвестно.
     */
    function cellToneClass(tone: MetricAgeTone | undefined): string {
        switch (tone) {
            case "success":
                return "text-green-500"
            case "warning":
                return "text-yellow-500"
            case "error":
                return "text-red-500"
            case "neutral":
                return "text-neutral-500"
            default:
                return ""
        }
    }

    const hashmodeCount = $derived(rows.length)

    // Пул обновляем при открытии раздела и периодически (каждые 15 с), пока
    // вкладка видима: состояние сети меняется без действий пользователя.
    onMount(() => {
        worker.poolRefresh()
        const timer = setInterval(() => {
            if (typeof document !== "undefined" && document.visibilityState !== "visible") return
            worker.poolRefresh()
        }, 15000)
        return () => clearInterval(timer)
    })
</script>

<div class="flex flex-col gap-4">
    {#if pool?.error}
        <div class="flex items-center gap-2 border border-red-900 bg-red-950/40 px-3 py-2">
            <StatusDot tone="error" size="sm" />
            <span class="text-xs text-red-400">{pool.error}</span>
        </div>
    {/if}

    <div class="grid grid-cols-2 gap-px bg-neutral-800 lg:grid-cols-6">
        <Metric
            label="Мощность пула"
            value={pool ? rtxMetricText(pool.rtxEquivalentTotal) : "—"}
            //hint="по каждому hashmode замеренная мощность (Σ hcSpeed, хеши/с) сравнивается со speed_hs RTX 4070 Super, затем берётся среднее по hashmode; «—» — нет измеримых hashmode"
            
            compact
        />
        <Metric
            label="Готово узлов"
            value={pool ? formatInt(pool.readyNodes) : "—"}
            hint="свободны и принимают работу; узлы на паузе сюда НЕ входят"
        />
        <Metric
            label="Занято узлов"
            value={pool ? formatInt(pool.busyNodes) : "—"}
            hint="выполняют работу"
        />
        <Metric
            label="На паузе"
            value={pool ? formatInt(pool.pausedWorkers) : "—"}
            hint="подключены, но не принимают работу (пауза / вне расписания)"
        />
        <Metric
            label="Волатильность 24ч"
            value={pool
                ? `${(pool.nodeCountVolatility24h * 100).toFixed(1).replace(/\.0$/, "")} %`
                : "—"}
            hint="коэффициент вариации узлов"
        />
        <Metric
            label="Hashmode"
            value={pool ? formatInt(hashmodeCount) : "—"}
            hint="hashmode, по которым есть сохранённые замеры (хранятся бессрочно)"
        />
    </div>

    <Panel
        title="Экономика по hashmode"
        meta={`${filteredRows.length} / ${rows.length}`}
        flush
    >
        <div class="flex flex-col gap-2 border-b border-neutral-800 px-4 py-3">
            <label class="flex flex-col gap-1">
                <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                    Поиск по всем колонкам
                </span>
                <input
                    type="text"
                    bind:value={query}
                    placeholder="алгоритм, hashmode или число: 1.5 M итер/с, 1 500 000…"
                    class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                />
            </label>
            <div class="flex items-center justify-between gap-2">
                <span class="text-[10px] text-neutral-600">
                    числа матчатся и в сыром, и в форматированном виде
                </span>
                <span class="tabular-nums text-[10px] text-neutral-600">
                    {#if pool?.loading}
                        обновляем…
                    {:else if query.trim()}
                        найдено {filteredRows.length} из {rows.length}
                    {:else if pool?.fetchedAt}
                        обновлено {new Date(pool.fetchedAt).toLocaleTimeString("ru-RU")}
                    {:else}
                        нет данных
                    {/if}
                </span>
            </div>
        </div>

        {#if rows.length === 0}
            <p class="px-4 py-6 text-sm text-neutral-500">
                Пока нет данных о мощности пула — воркеры ещё не сообщали метрики по
                hashmode.
            </p>
        {:else if filteredRows.length === 0}
            <p class="px-4 py-6 text-sm text-neutral-500">
                По запросу «{query.trim()}» ничего не найдено.
            </p>
        {:else}
            <div class="overflow-x-auto">
                <table
                    class="w-full border-collapse text-left font-mono text-[11px] tabular-nums"
                >
                    <thead>
                        <tr class="border-b border-neutral-800">
                            {#each columns as column (column.key)}
                                <th
                                    class="whitespace-nowrap px-2 py-2 text-[10px] font-semibold uppercase tracking-[0.15em] text-neutral-500"
                                    title={column.title}
                                >
                                    {column.label}
                                </th>
                            {/each}
                        </tr>
                    </thead>
                    <tbody>
                        {#each filteredRows as row (row.hashmode)}
                            <tr
                                class="border-b border-neutral-900 transition-colors last:border-b-0 hover:bg-neutral-900/40"
                            >
                                {#each row.cells as cell (cell.column.key)}
                                    <td
                                        class="whitespace-nowrap px-2 py-1.5 {cell.column
                                            .key === 'label'
                                            ? 'text-neutral-100'
                                            : cell.tone
                                              ? cellToneClass(cell.tone)
                                              : 'text-neutral-300'}"
                                    >
                                        <Highlight
                                            text={cell.text}
                                            {query}
                                            force={cellMatches(cell.search)}
                                        />
                                    </td>
                                {/each}
                            </tr>
                        {/each}
                    </tbody>
                </table>
            </div>
        {/if}

        <div
            class="border-t border-neutral-800 px-4 py-3 text-[10px] leading-relaxed text-neutral-500"
        >
            <p>
                <span class="uppercase tracking-[0.15em] text-neutral-400">Легенда.</span>
                Готовые узлы без замеров на hashmode в таблицу не попадают, но работу возьмут;
                их скорость появится после первого чанка.
            </p>
            <p class="mt-1">
                <span class="text-neutral-400">Замеры.</span>
                Метрики мощности хранятся <strong>бессрочно</strong> (замеры стоят кредитов),
                поэтому строка hashmode остаётся видимой и без текущих воркеров. Колонка
                «обновлено» — возраст последнего известного замера: <span class="text-green-500"
                    >≤ 24 ч — свежо</span
                >, <span class="text-yellow-500">24 ч–7 дн — устаревает</span>,
                <span class="text-red-500">> 7 дн — древнее</span>,
                <span class="text-neutral-500">«неизвестно» — серый</span>. «послед. замер,
                итер/с» — последняя известная мощность по всем сохранённым метрикам (включая
                офлайн); в текущие available/supply/ETA она не входит.
            </p>
            <p class="mt-1">
                <span class="text-neutral-400">Единицы.</span>
                «итер/с» — итерации keyspace в секунду (keyspace-единицы/с,
                <code>hcSpeed / multiplier</code>); «H/s (хеши/с)» — реальные кандидаты/с
                (<code>hcSpeed</code>); «≈RTX 4070S» — карты в эквиваленте бенчмарка.
                Это разные величины: <code>H/s = итер/с × multiplier</code>.
            </p>
            <p class="mt-1">
                <span class="text-neutral-400">Масштаб.</span>
                Для значений меньше одной карты в скобках показана доля одной карты в
                процентах; точность адаптивная, поэтому ненулевое покрытие не округляется до
                «0.0».
            </p>
            {#if pool}
                <p class="mt-1 tabular-nums">
                    Сейчас готово {formatInt(pool.readyNodes)} узлов (любой hashmode). В колонке
                    «воркеры с данными» формат «N из M готовых»: N — узлы с замерами на этом
                    hashmode (метрики хранятся бессрочно), M — все готовые узлы пула.
                </p>
            {/if}
        </div>
    </Panel>
</div>
