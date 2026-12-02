<script lang="ts">
    // webui/src/lib/ui/Panel.svelte
    // Универсальная секция «терминального» стиля: тонкая серая рамка, чёрный
    // фон, UPPERCASE-заголовок с трекингом и опциональный блок действий справа.
    // Использует утилиту Skeleton `card` (скругление из темы) + нейтральные
    // Tailwind-утилиты — никакого кастомного CSS.
    import type { Snippet } from "svelte"

    interface Props {
        title?: string
        /** Мелкий серый текст справа от заголовка (счётчик, статус). */
        meta?: string
        actions?: Snippet
        children: Snippet
        /** Убрать внутренние отступы (для таблиц во всю ширину). */
        flush?: boolean
    }

    let { title, meta, actions, children, flush = false }: Props = $props()
</script>

<section class="card border border-neutral-800 bg-neutral-950 text-neutral-200">
    {#if title || actions}
        <header
            class="flex items-center justify-between gap-3 border-b border-neutral-800 px-4 py-2.5"
        >
            <div class="flex items-baseline gap-3">
                {#if title}
                    <h2 class="text-xs font-semibold uppercase tracking-[0.2em] text-neutral-300">
                        {title}
                    </h2>
                {/if}
                {#if meta}
                    <span class="text-[11px] tabular-nums text-neutral-500">{meta}</span>
                {/if}
            </div>
            {#if actions}
                <div class="flex items-center gap-2">
                    {@render actions()}
                </div>
            {/if}
        </header>
    {/if}
    <div class={flush ? "" : "p-4"}>
        {@render children()}
    </div>
</section>
