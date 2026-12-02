<script lang="ts">
    // webui/src/lib/ui/Metric.svelte
    // Метрический тайл «терминального» стиля: маленькая UPPERCASE-подпись,
    // крупное табличное число, необязательная строка-комментарий. Строго
    // монохромно — цвет сюда НЕ передаётся (цвет только у StatusDot).
    interface Props {
        label: string
        value: string
        hint?: string
        /** Уменьшить значение (длинные строки). */
        compact?: boolean
    }

    let { label, value, hint, compact = false }: Props = $props()
</script>

<div
    class="flex flex-col gap-1 border border-neutral-800 bg-neutral-950 px-4 py-3"
    title={hint}
>
    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">{label}</span>
    <span
        class="tabular-nums leading-none text-neutral-50 {compact
            ? 'text-lg'
            : 'text-3xl font-semibold'}"
    >
        {value}
    </span>
    {#if hint}
        <span class="text-[11px] text-neutral-600">{hint}</span>
    {/if}
</div>
