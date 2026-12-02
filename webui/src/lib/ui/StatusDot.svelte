<script lang="ts">
    // webui/src/lib/ui/StatusDot.svelte
    // Индикатор состояния. Тема монохромна, поэтому ЦВЕТ используется ТОЛЬКО
    // здесь и только для статуса (правило проекта: жёлтый/зелёный/красный
    // зарезервированы под состояния). Цвета берём из стандартной палитры
    // Tailwind, а не из темы Skeleton — так статус остаётся единственным
    // источником цвета, а вся остальная тема строго чёрно-белая.
    type Tone = "success" | "warning" | "error" | "neutral"

    interface Props {
        tone?: Tone
        /** Пульсирующий индикатор (активная работа). */
        pulse?: boolean
        /** Подпись рядом с точкой. */
        label?: string
        size?: "sm" | "md"
    }

    let { tone = "neutral", pulse = false, label, size = "md" }: Props = $props()

    const dotClass: Record<Tone, string> = {
        success: "bg-green-500",
        warning: "bg-yellow-500",
        error: "bg-red-500",
        neutral: "bg-neutral-500",
    }
    const textClass: Record<Tone, string> = {
        success: "text-green-500",
        warning: "text-yellow-500",
        error: "text-red-500",
        neutral: "text-neutral-400",
    }
</script>

<span class="inline-flex items-center gap-2">
    <span class="relative inline-flex items-center justify-center">
        {#if pulse}
            <span
                class="absolute inline-flex h-full w-full animate-ping rounded-full opacity-40 {dotClass[tone]}"
            ></span>
        {/if}
        <span
            class="{size === 'sm' ? 'size-2' : 'size-2.5'} rounded-full {dotClass[tone]}"
        ></span>
    </span>
    {#if label}
        <span class="text-xs uppercase tracking-widest {textClass[tone]}">{label}</span>
    {/if}
</span>
