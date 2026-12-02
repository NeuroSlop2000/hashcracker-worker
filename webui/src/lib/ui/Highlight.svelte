<script lang="ts">
    // webui/src/lib/ui/Highlight.svelte
    // Подсветка совпадений умного поиска в тексте ячейки. Монохромно:
    // совпадение — инвертированный (белый фон / чёрный текст) фрагмент.
    // `force` — вся ячейка подсвечивается, если строка строки-таблицы совпала
    // по поисковому индексу, но в отображаемом тексте этой ячейки прямого
    // совпадения нет (например, запрос совпал с сырым числом, а показано
    // форматированное значение).
    import { highlightSegments } from "../search"

    interface Props {
        text: string
        query: string
        force?: boolean
    }

    let { text, query, force = false }: Props = $props()

    const segments = $derived(
        force && !highlightSegments(text, query).some((s) => s.match)
            ? [{ text, match: true }]
            : highlightSegments(text, query),
    )
</script>

{#each segments as segment, index (index)}<span
        class={segment.match ? "bg-neutral-100 text-neutral-950" : ""}>{segment.text}</span
    >{/each}
