<script lang="ts">
    // webui/src/App.svelte
    // Корневой каркас локального веб-интерфейса воркера.
    //
    // Дизайн полностью новый: строгий чёрно-белый «терминальный» вид
    // (моноширинный шрифт, высокий контраст, тонкие серые рамки, UPPERCASE-
    // подписи с трекингом). Цвет зарезервирован ТОЛЬКО под статусы:
    //   🟢 зелёный  — успех / онлайн / найдено;
    //   🟡 жёлтый   — ожидание / занят / предупреждение;
    //   🔴 красный  — ошибка / офлайн / провал.
    //
    // Разделы разделены по назначению:
    //   Обзор    — сводка состояния воркера и аккаунта;
    //   Работа   — поставка мощностей (текущий чанк, прогресс, конфиг);
    //   Заказы   — площадка заказчика (баланс, создание и отслеживание заказов);
    //   Настройки — конфигурация воркера.
    import { onMount } from "svelte"
    import { start, state as workerState } from "./lib/workerStore.svelte"
    import Sidebar, { type ViewId } from "./lib/ui/Sidebar.svelte"
    import OverviewView from "./lib/views/OverviewView.svelte"
    import WorkView from "./lib/views/WorkView.svelte"
    import OrdersView from "./lib/views/OrdersView.svelte"
    import PoolView from "./lib/views/PoolView.svelte"
    import SettingsView from "./lib/views/SettingsView.svelte"

    onMount(() => start())

    let view = $state<ViewId>("overview")

    const snap = $derived(workerState.snapshot)
    const workerStatus = $derived(
        !workerState.uiConnected
            ? "Нет связи"
            : snap?.status === "busy"
              ? "Занят"
              : snap?.status === "idle"
                ? "Свободен"
                : snap?.status === "degraded"
                  ? "Ошибка GPU"
                  : "Запуск",
    )
    const activeOrders = $derived(
        workerState.orders?.orders.filter(
            (o) => o.status === "pending" || o.status === "active",
        ).length ?? 0,
    )

    const title = $derived(
        view === "overview"
            ? "Обзор"
            : view === "work"
              ? "Работа"
              : view === "orders"
                ? "Заказы"
                : view === "pool"
                  ? "Пул"
                  : "Настройки",
    )
    const subtitle = $derived(
        view === "overview"
            ? "сводка состояния воркера и аккаунта"
            : view === "work"
              ? "поставка мощностей в сеть"
              : view === "orders"
                ? "площадка заказчика"
                : view === "pool"
                  ? "мощность сети и экономика по hashmode"
                  : "конфигурация воркера",
    )
</script>

<div class="flex h-dvh flex-col overflow-hidden bg-black font-mono text-neutral-200 md:flex-row">
    <Sidebar
        active={view}
        onNavigate={(v) => (view = v)}
        connected={workerState.uiConnected}
        workerStatus={workerStatus}
        balance={workerState.orders?.balance ?? null}
        activeOrders={activeOrders}
    />

    <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header
            class="flex shrink-0 items-center justify-between border-b border-neutral-800 bg-black px-4 py-3 sm:px-6 sm:py-4"
        >
            <div class="flex flex-col gap-0.5">
                <h1 class="text-lg font-semibold uppercase tracking-[0.25em] text-neutral-50">
                    {title}
                </h1>
                <p class="text-[11px] uppercase tracking-[0.2em] text-neutral-600">{subtitle}</p>
            </div>
            <div class="flex items-center gap-4">
                {#if workerState.orders?.authenticated}
                    <div class="flex flex-col items-end gap-0.5">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-600">
                            баланс
                        </span>
                        <span class="tabular-nums text-sm font-semibold text-neutral-50">
                            {workerState.orders.balance === null
                                ? "—"
                                : `${new Intl.NumberFormat("ru-RU").format(workerState.orders.balance)} cr`}
                        </span>
                    </div>
                {/if}
                <div class="h-8 w-px bg-neutral-800"></div>
                <div class="flex flex-col items-end gap-0.5">
                    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-600">
                        соединение
                    </span>
                    <span
                        class="text-xs uppercase tracking-widest {workerState.uiConnected
                            ? 'text-green-500'
                            : 'text-red-500'}"
                    >
                        {workerState.uiConnected ? "online" : "offline"}
                    </span>
                </div>
            </div>
        </header>

        <main class="min-h-0 flex-1 overflow-y-auto bg-black p-4 pb-24 sm:p-6 md:pb-6">
            {#if view === "overview"}
                <OverviewView />
            {:else if view === "work"}
                <WorkView />
            {:else if view === "orders"}
                <OrdersView />
            {:else if view === "pool"}
                <PoolView />
            {:else}
                <SettingsView />
            {/if}
        </main>
    </div>
</div>