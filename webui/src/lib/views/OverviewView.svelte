<script lang="ts">
    // webui/src/lib/views/OverviewView.svelte
    // «Обзор» — сводка состояния воркера и аккаунта. Строго монохромно, крупные
    // табличные числа, тонкие серые рамки. Цвет — только у статусных точек.
    import { state } from "../workerStore.svelte"
    import Metric from "../ui/Metric.svelte"
    import Panel from "../ui/Panel.svelte"
    import StatusDot from "../ui/StatusDot.svelte"
    import { formatInt, formatRate, formatTime } from "../format"

    const orders = $derived(state.orders)
    const snap = $derived(state.snapshot)
    const progress = $derived(state.liveProgress)

    const workerStatusLabel = $derived(
        !state.uiConnected
            ? "Нет связи"
            : snap?.status === "busy"
              ? "Занят"
              : snap?.status === "idle"
                ? "Свободен"
                : snap?.status === "degraded"
                  ? "Ошибка GPU"
                  : "Запуск",
    )
    const workerTone = $derived<"success" | "warning" | "error" | "neutral">(
        !state.uiConnected
            ? "error"
            : snap?.status === "busy"
              ? "warning"
              : snap?.status === "idle"
                ? "success"
                : snap?.status === "degraded"
                  ? "error"
                  : "neutral",
    )
</script>
<div class="flex flex-col gap-4">
    <div class="grid grid-cols-2 gap-px bg-neutral-800 lg:grid-cols-4">
        <Metric
            label="Баланс"
            value={orders?.balance === null || orders?.balance === undefined
                ? "—"
                : `${formatInt(orders.balance)} cr`}
            hint={orders?.authenticated ? `@${orders.username ?? "аккаунт"}` : "не выполнен вход"}
        />
        <Metric
            label="Заработано всего"
            value={orders?.workerEarnings === null || orders?.workerEarnings === undefined
                ? "—"
                : `${formatInt(orders.workerEarnings)} cr`}
            hint="входит в баланс"
        />
        <Metric
            label="Активных заказов"
            value={formatInt(
                orders?.orders.filter((o) => o.status === "pending" || o.status === "active")
                    .length ?? 0,
            )}
            hint={`всего ${formatInt(orders?.orders.length ?? 0)}`}
        />
        <Metric
            label="Репутация"
            value={orders?.reputation ? formatInt(orders.reputation.score) : "—"}
            hint={orders?.reputation
                ? `создано ${formatInt(orders.reputation.tasksCreated)} · выполнено ${formatInt(orders.reputation.tasksCompleted)}`
                : "нет данных"}
        />
    </div>

    <div class="grid gap-4 lg:grid-cols-2">
        <Panel title="Состояние воркера" meta="live">
            <div class="flex flex-col gap-3">
                <div class="flex items-center justify-between">
                    <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Статус</span>
                    <StatusDot tone={workerTone} pulse={workerTone === "warning"} label={workerStatusLabel} />
                </div>
                <div class="flex items-center justify-between">
                    <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Приём чанков</span>
                    <span class="text-sm {state.acceptingChunks ? 'text-green-500' : 'text-red-500'}">
                        {state.acceptingChunks ? "ВКЛ" : "ВЫКЛ"}
                    </span>
                </div>
                <div class="flex items-center justify-between">
                    <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">В рабочем окне</span>
                    <span class="text-sm {state.inSchedule ? 'text-green-500' : 'text-yellow-500'}">
                        {state.inSchedule ? "ДА" : "НЕТ"}
                    </span>
                </div>
                <div class="flex items-center justify-between">
                    <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Соединение UI</span>
                    <StatusDot tone={state.uiConnected ? "success" : "error"} label={state.uiConnected ? "online" : "offline"} size="sm" />
                </div>
            </div>
        </Panel>

        <Panel title="Текущий чанк" meta={progress ? "в работе" : "нет"}>
            {#if snap?.chunk}
                <div class="flex flex-col gap-3">
                    <div class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Задача</span>
                        <span class="truncate text-sm text-neutral-200">{snap.chunk.taskId}</span>
                    </div>
                    <div class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Хеш</span>
                        <span class="truncate text-sm text-neutral-200">{snap.chunk.hashValue}</span>
                    </div>
                    <div class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Маска</span>
                        <span class="truncate text-sm text-neutral-200">{snap.chunk.mask}</span>
                    </div>
                    {#if progress}
                        <div class="flex items-center justify-between text-xs text-neutral-500">
                            <span>Скорость, H/s (хеши/с)</span>
                            <span class="tabular-nums text-neutral-200">{formatRate(progress.hcSpeed)} H/s (хеши/с)</span>
                        </div>
                        <div class="flex items-center justify-between text-xs text-neutral-500">
                            <span>Позиция</span>
                            <span class="tabular-nums text-neutral-200">{formatInt(progress.position)}</span>
                        </div>
                    {/if}
                </div>
            {:else}
                <p class="text-sm text-neutral-500">Чанк не назначен. Воркер ожидает работу.</p>
            {/if}
        </Panel>
    </div>

    <Panel title="Последние события" meta="live">
        <div class="flex flex-col divide-y divide-neutral-800">
            {#if state.lastFound}
                <div class="flex items-center justify-between py-2">
                    <div class="flex items-center gap-2">
                        <StatusDot tone="success" size="sm" />
                        <span class="text-xs uppercase tracking-widest text-neutral-400">Пароль найден</span>
                    </div>
                    <span class="tabular-nums text-xs text-neutral-500">{formatTime(state.lastFound.at)}</span>
                </div>
            {/if}
            {#if state.lastError}
                <div class="flex items-center justify-between py-2">
                    <div class="flex items-center gap-2">
                        <StatusDot tone="error" size="sm" />
                        <span class="text-xs uppercase tracking-widest text-neutral-400">{state.lastError.kind}</span>
                    </div>
                    <span class="tabular-nums text-xs text-neutral-500">{formatTime(state.lastError.at)}</span>
                </div>
            {/if}
            {#if !state.lastFound && !state.lastError}
                <p class="py-2 text-sm text-neutral-500">Пока нет событий.</p>
            {/if}
        </div>
    </Panel>
</div>


