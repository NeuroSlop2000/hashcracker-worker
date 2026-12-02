<script lang="ts">
    // webui/src/lib/ui/Sidebar.svelte
    // Навигация на компонентах Skeleton v5.
    //  - Десктоп: вертикальный сайдбар (layout="sidebar").
    //  - Мобильные экраны: горизонтальная панель внизу (layout="bar") —
    //    штатный режим Skeleton v5, переключается по ширине экрана.
    // Строго монохромно: фон/текст — нейтральные градации серого, активный
    // пункт инвертирован (белый фон / чёрный текст). Цветных акцентов нет.
    import { Navigation } from "@skeletonlabs/skeleton-svelte"
    import StatusDot from "./StatusDot.svelte"

    export type ViewId = "overview" | "work" | "orders" | "pool" | "settings"

    interface Props {
        active: ViewId
        onNavigate: (view: ViewId) => void
        /** true — WebSocket с воркером активен. */
        connected: boolean
        /** Статус воркера одной строкой (Свободен/Занят/...). */
        workerStatus: string
        /** Баланс кредитов аккаунта (null — неизвестно). */
        balance: number | null
        /** Число активных заказов для бейджа. */
        activeOrders: number
    }

    let {
        active,
        onNavigate,
        connected,
        workerStatus,
        balance,
        activeOrders,
    }: Props = $props()

    // Адаптив: < 768px — нижняя горизонтальная панель (layout="bar").
    let isMobile = $state(false)
    $effect(() => {
        if (typeof window === "undefined") return
        const mq = window.matchMedia("(max-width: 767px)")
        const update = () => (isMobile = mq.matches)
        update()
        mq.addEventListener("change", update)
        return () => mq.removeEventListener("change", update)
    })

    const layout = $derived(isMobile ? "bar" : "sidebar")

    interface NavItem {
        id: ViewId
        label: string
        hint: string
        badge?: number
    }

    const items: NavItem[] = $derived([
        { id: "overview", label: "Обзор", hint: "Состояние воркера" },
        { id: "work", label: "Работа", hint: "Поставка мощностей" },
        { id: "orders", label: "Заказы", hint: "Потребление сети", badge: activeOrders },
        { id: "pool", label: "Пул", hint: "Мощность и экономика" },
        { id: "settings", label: "Настройки", hint: "Конфигурация" },
    ])
</script>

<Navigation
    {layout}
    class={isMobile
        ? "fixed inset-x-0 bottom-0 z-50 w-full border-t border-neutral-800 bg-neutral-950"
        : "flex h-dvh w-64 shrink-0 flex-col border-r border-neutral-800 bg-neutral-950"}
>
    {#if !isMobile}
        <Navigation.Header>
            <div class="flex flex-col gap-1">
                <div class="flex items-center gap-2">
                    <span class="text-sm font-semibold uppercase tracking-[0.25em] text-neutral-100">
                        HASHCAT
                    </span>
                    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-600">
                        worker
                    </span>
                </div>
                <div class="flex items-center gap-2">
                    <StatusDot
                        tone={connected
                            ? workerStatus === "Занят"
                                ? "warning"
                                : "success"
                            : "error"}
                        pulse={connected && workerStatus === "Занят"}
                        label={connected ? workerStatus : "нет связи"}
                        size="sm"
                    />
                </div>
            </div>
        </Navigation.Header>
    {/if}

    <Navigation.Menu class={isMobile ? "" : "flex flex-col gap-1"}>
        {#if !isMobile}
            <Navigation.Label
                class="px-2 pt-2 text-[10px] uppercase tracking-[0.2em] text-neutral-600"
            >
                Разделы
            </Navigation.Label>
        {/if}
        {#each items as item (item.id)}
            <Navigation.Trigger
                type="button"
                onclick={() => onNavigate(item.id)}
                aria-current={active === item.id ? "page" : undefined}
                aria-label={item.label}
                title={isMobile ? item.label : undefined}
                class={isMobile
                    ? `relative flex flex-1 flex-col items-center justify-center gap-1 border border-transparent px-1 py-2 text-[10px] transition-colors ${
                          active === item.id
                              ? "bg-neutral-100 font-semibold text-neutral-950"
                              : "text-neutral-400 active:text-neutral-100"
                      }`
                    : `flex w-full items-center justify-between gap-2 border border-transparent px-2 py-2 text-left text-sm transition-colors ${
                          active === item.id
                              ? "border-neutral-100 bg-neutral-100 font-semibold text-neutral-950"
                              : "text-neutral-400 hover:border-neutral-700 hover:text-neutral-100"
                      }`}
            >
                <span class={isMobile ? "flex flex-col items-center" : "flex flex-col"}>
                    <span class="uppercase tracking-widest">{item.label}</span>
                    {#if !isMobile}
                        <span class="text-[10px] text-neutral-600">{item.hint}</span>
                    {/if}
                </span>
                {#if item.badge && item.badge > 0}
                    <span
                        class="tabular-nums border px-1.5 py-0.5 text-[10px] {isMobile
                            ? 'absolute right-1 top-1 leading-none'
                            : ''} {active === item.id
                            ? 'border-neutral-900 text-neutral-900'
                            : 'border-neutral-700 text-neutral-400'}"
                    >
                        {item.badge}
                    </span>
                {/if}
            </Navigation.Trigger>
        {/each}
    </Navigation.Menu>

    {#if !isMobile}
        <Navigation.Footer>
            <div class="flex w-full flex-col gap-2 border-t border-neutral-800 pt-3">
                <div
                    class="flex items-center justify-between text-[10px] uppercase tracking-[0.2em] text-neutral-600"
                >
                    <span>Баланс</span>
                    <span class="tabular-nums text-neutral-300">
                        {balance === null ? "—" : `${balance} cr`}
                    </span>
                </div>
                <div class="text-[10px] uppercase tracking-[0.2em] text-neutral-700">
                    локальный интерфейс
                </div>
            </div>
        </Navigation.Footer>
    {/if}
</Navigation>
