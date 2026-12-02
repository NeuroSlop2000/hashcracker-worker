<script lang="ts">
    // webui/src/lib/views/WorkView.svelte
    // «Работа» — поставка мощностей. Компактный терминальный виджет.
    import { Progress } from "@skeletonlabs/skeleton-svelte"
    import { state as workerState, requestTest, sendConfig } from "../workerStore.svelte"
    import Metric from "../ui/Metric.svelte"
    import Panel from "../ui/Panel.svelte"
    import StatusDot from "../ui/StatusDot.svelte"
    import { formatDuration, formatInt, formatRate, formatTime } from "../format"

    const snap = $derived(workerState.snapshot)
    const progress = $derived(workerState.liveProgress)
    const cfg = $derived(workerState.config)

    // Дефолты локального теста совпадают с дефолтами воркера: MD5("hello") и
    // маска ?d?d?d (1000 итераций). Пустой хеш → воркер подставит MD5("hello"),
    // который в цифровую маску НЕ входит (штатно «не найден»).
    let testHash = $state("")
    let testMask = $state("?d?d?d")

    const workerStatusLabel = $derived(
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
    const workerTone = $derived<"success" | "warning" | "error" | "neutral">(
        !workerState.uiConnected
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
        <Metric label="Статус" value={workerStatusLabel} compact />
        <Metric
            label="Скорость, H/s (хеши/с)"
            value={progress ? `${formatRate(progress.hcSpeed)} H/s (хеши/с)` : "—"}
            hint="мгновенная скорость hashcat в реальных кандидатах/с (хеши/с)"
        />
        <Metric
            label="Позиция"
            value={progress ? formatInt(progress.position) : "—"}
            hint="итераций"
        />
        <Metric
            label="Температура"
            value={progress ? `${Math.round(progress.temperature)}°C` : "—"}
            hint="GPU"
        />
    </div>

    <Panel title="Текущий чанк" meta={snap?.chunk ? "в работе" : "ожидание"}>
        {#if snap?.chunk}
            <div class="flex flex-col gap-4">
                <div class="grid gap-3 sm:grid-cols-2">
                    <div class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Задача</span>
                        <span class="truncate text-sm text-neutral-200">{snap.chunk.taskId}</span>
                    </div>
                    <div class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Маска</span>
                        <span class="truncate text-sm text-neutral-200">{snap.chunk.mask}</span>
                    </div>
                </div>
                {#if progress}
                    <Progress value={progress.percentage} max={100} class="w-full">
                        <div class="flex items-center justify-between">
                            <Progress.Label class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                                Прогресс чанка
                            </Progress.Label>
                            <Progress.ValueText class="text-xs tabular-nums text-neutral-300" />
                        </div>
                        <Progress.Track class="mt-1 h-1.5 w-full overflow-hidden bg-neutral-800">
                            <Progress.Range class="bg-neutral-100" />
                        </Progress.Track>
                    </Progress>
                {/if}
            </div>
        {:else}
            <p class="text-sm text-neutral-500">
                Чанк не назначен. Воркер ожидает работу от оркестратора.
            </p>
        {/if}
    </Panel>
    <Panel title="Проверка конфигурации" meta={workerState.testRun?.status ?? "idle"}>
        <div class="flex flex-col gap-3">
            <p class="text-xs text-neutral-500">
                Локальный мини-прогон hashcat на воркере (~1000 итераций): оркестратор не
                участвует, задачи и депозиты не создаются.
            </p>
            <div class="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <label class="flex flex-col gap-1">
                    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Хеш</span>
                    <input
                        type="text"
                        bind:value={testHash}
                        placeholder="5f4dcc3b5aa765d61d8327deb882cf99"
                        class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                    />
                </label>
                <label class="flex flex-col gap-1">
                    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Маска</span>
                    <input
                        type="text"
                        bind:value={testMask}
                        class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                    />
                </label>
                <button
                    type="button"
                    onclick={() =>
                        requestTest({
                            hashValue: testHash.trim(),
                            mask: testMask.trim(),
                        })}
                    class="self-end border border-neutral-100 bg-neutral-100 px-3 py-1.5 text-xs font-semibold uppercase tracking-widest text-neutral-950 transition-colors hover:bg-neutral-300"
                >
                    Запустить
                </button>
            </div>
            {#if workerState.testError}
                <div class="flex items-center gap-2 border border-red-900 bg-red-950/40 px-3 py-2">
                    <StatusDot tone="error" size="sm" />
                    <span class="text-xs text-red-400">{workerState.testError}</span>
                </div>
            {:else if workerState.testRun?.message}
                <div
                    class="flex items-center gap-2 border px-3 py-2 {workerState.testRun.status === 'ok'
                        ? 'border-green-900 bg-green-950/40'
                        : 'border-neutral-800 bg-neutral-900'}"
                >
                    <StatusDot
                        tone={workerState.testRun.status === "ok"
                            ? "success"
                            : workerState.testRun.status === "error"
                              ? "error"
                              : "warning"}
                        size="sm"
                    />
                    <span
                        class="text-xs {workerState.testRun.status === 'ok'
                            ? 'text-green-400'
                            : workerState.testRun.status === 'error'
                              ? 'text-red-400'
                              : 'text-neutral-300'}"
                    >
                        {workerState.testRun.message}
                    </span>
                </div>
            {/if}
        </div>
    </Panel>


    <div class="grid gap-4 lg:grid-cols-2">
        <Panel title="Конфигурация" meta={cfg ? `v${cfg.version}` : "—"}>
            {#if cfg}
                <div class="flex flex-col gap-3">
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Приём чанков</span>
                        <button
                            type="button"
                            onclick={() => sendConfig({ enabled: !workerState.acceptingChunks })}
                            class="border px-2 py-1 text-xs uppercase tracking-widest transition-colors {workerState.acceptingChunks
                                ? 'border-neutral-700 text-neutral-300 hover:border-neutral-500'
                                : 'border-green-700 bg-green-950/40 text-green-400'}"
                        >
                            {workerState.acceptingChunks ? "Пауза" : "Возобновить"}
                        </button>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Оркестратор</span>
                        <span class="max-w-[60%] truncate text-xs text-neutral-300">{cfg.wsServerUrl}</span>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Профиль нагрузки</span>
                        <span class="text-xs tabular-nums text-neutral-300">{cfg.hashcat.workloadProfile ?? "авто"}</span>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">
                            Устройства (-d)
                        </span>
                        <span class="text-xs text-neutral-300">
                            {cfg.hashcat.deviceIds.length === 0
                                ? "все (авто)"
                                : cfg.hashcat.deviceIds.join(", ")}
                        </span>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">
                            Тип устройств (-D)
                        </span>
                        <span class="text-xs text-neutral-300">
                            {cfg.hashcat.deviceTypes.length === 0
                                ? "авто"
                                : cfg.hashcat.deviceTypes.join(", ")}
                        </span>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Расписание</span>
                        <span class="text-xs {cfg.schedule.enabled ? 'text-neutral-300' : 'text-neutral-600'}">
                            {cfg.schedule.enabled ? "включено" : "выключено"}
                        </span>
                    </div>
                </div>
            {:else}
                <p class="text-sm text-neutral-500">Конфигурация не загружена.</p>
            {/if}
        </Panel>

        <Panel title="Последние результаты" meta="live">
            <div class="flex flex-col divide-y divide-neutral-800">
                {#if workerState.lastFound}
                    <div class="flex flex-col gap-1 py-2">
                        <div class="flex items-center justify-between">
                            <span class="text-xs uppercase tracking-widest text-green-500">Пароль найден</span>
                            <span class="tabular-nums text-xs text-neutral-500">{formatTime(workerState.lastFound.at)}</span>
                        </div>
                        <span class="truncate font-mono text-sm text-neutral-100">{workerState.lastFound.password}</span>
                    </div>
                {/if}
                {#if workerState.lastError}
                    <div class="flex flex-col gap-1 py-2">
                        <div class="flex items-center justify-between">
                            <span class="text-xs uppercase tracking-widest text-red-500">{workerState.lastError.kind}</span>
                            <span class="tabular-nums text-xs text-neutral-500">{formatTime(workerState.lastError.at)}</span>
                        </div>
                        <span class="text-xs text-neutral-400">{workerState.lastError.message}</span>
                    </div>
                {/if}
                {#if !workerState.lastFound && !workerState.lastError}
                    <p class="py-2 text-sm text-neutral-500">Пока нет результатов.</p>
                {/if}
            </div>
        </Panel>
    </div>
</div>
