<script lang="ts">
    // webui/src/lib/views/SettingsView.svelte
    // «Настройки» — конфигурация воркера: параметры hashcat, расписание, сеть.
    // Строго монохромно, цвет — только у статусов.
    import { state as workerState, sendConfig } from "../workerStore.svelte"
    import Panel from "../ui/Panel.svelte"
    import StatusDot from "../ui/StatusDot.svelte"
    import DevicePicker from "../ui/DevicePicker.svelte"

    const cfg = $derived(workerState.config)

    /** Названия дней недели (индекс 0=Пн … 6=Вс). */
    const DAY_NAMES = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"]

    let wsUrl = $state("")
    let orchHttpUrl = $state("")
    let workloadProfile = $state("")
    let extraArgs = $state("")
    let scheduleEnabled = $state(false)
    let scheduleDays = $state<{ from: string; to: string }[]>(emptyDays())

    /** 7 пустых (нерабочих) дней: from === to. */
    function emptyDays(): { from: string; to: string }[] {
        return Array.from({ length: 7 }, () => ({ from: "00:00", to: "00:00" }))
    }

    /** Привести строку времени к "HH:MM"; невалидное → "00:00". */
    function normTime(raw: string): string {
        const m = /^(\d{1,2}):(\d{2})$/.exec((raw ?? "").trim())
        if (!m) return "00:00"
        const h = Math.min(24, Number(m[1]))
        return `${String(h).padStart(2, "0")}:${m[2]}`
    }

    /** Гарантировать ровно 7 записей расписания с валидным "HH:MM". */
    function normalizeDays(days?: { from: string; to: string }[] | null) {
        const out: { from: string; to: string }[] = []
        for (let i = 0; i < 7; i++) {
            const d = days?.[i]
            out.push({
                from: normTime(d?.from ?? "00:00"),
                to: normTime(d?.to ?? "00:00"),
            })
        }
        return out
    }

    /** Все дни «выключены» (from === to). */
    function allDaysOff(days: { from: string; to: string }[]): boolean {
        return days.every((d) => d.from === d.to)
    }

    // Инициализация локальных полей из конфигурации (только при первом появлении).
    let initialised = $state(false)
    $effect(() => {
        if (cfg && !initialised) {
            wsUrl = cfg.wsServerUrl ?? ""
            orchHttpUrl = cfg.orchHttpUrl ?? ""
            workloadProfile =
                cfg.hashcat.workloadProfile === null ||
                cfg.hashcat.workloadProfile === undefined
                    ? ""
                    : String(cfg.hashcat.workloadProfile)
            extraArgs = (cfg.hashcat.extraArgs ?? []).join(" ")
            scheduleEnabled = cfg.schedule.enabled
            scheduleDays = normalizeDays(cfg.schedule.days)
            initialised = true
        }
    })

    /** Отправить расписание воркеру (применяется сразу, без перезапуска). */
    function applySchedule(enabled: boolean = scheduleEnabled) {
        scheduleDays = normalizeDays(scheduleDays)
        sendConfig({ schedule: { enabled, days: scheduleDays } })
    }

    /**
     * Переключить галочку «работать по расписанию».
     * Если включаем, а все дни нерабочие (00:00–00:00) — подставляем
     * рабочие часы Пн–Пт 09:00–18:00, иначе включённое расписание означало бы
     * «никогда не работать» и выглядело бы как «ничего не происходит».
     */
    function toggleSchedule() {
        const next = !scheduleEnabled
        if (next && allDaysOff(scheduleDays)) {
            scheduleDays = scheduleDays.map((_, i) =>
                i < 5 ? { from: "09:00", to: "18:00" } : { from: "00:00", to: "00:00" },
            )
        }
        scheduleEnabled = next
        applySchedule(next)
    }

    /** Изменить время дня и применить расписание сразу. */
    function setDay(index: number, field: "from" | "to", value: string) {
        scheduleDays = scheduleDays.map((d, i) =>
            i === index ? { ...d, [field]: normTime(value) } : d,
        )
        applySchedule()
    }

    function save() {
        const patch: Record<string, unknown> = {}
        if (wsUrl.trim() && wsUrl.trim() !== cfg?.wsServerUrl) {
            patch.wsServerUrl = wsUrl.trim()
        }
        if (orchHttpUrl.trim() !== (cfg?.orchHttpUrl ?? "")) {
            patch.orchHttpUrl = orchHttpUrl.trim()
        }
        const profileNum = workloadProfile.trim() === "" ? null : Number(workloadProfile)
        if (profileNum !== null && Number.isFinite(profileNum)) {
            patch.hashcat = { ...(patch.hashcat as object), workloadProfile: profileNum }
        } else if (workloadProfile.trim() === "") {
            patch.hashcat = { ...(patch.hashcat as object), workloadProfile: null }
        }
        const args = extraArgs.trim() === "" ? [] : extraArgs.trim().split(/\s+/)
        patch.hashcat = { ...(patch.hashcat as object), extraArgs: args }
        patch.schedule = { enabled: scheduleEnabled, days: normalizeDays(scheduleDays) }
        sendConfig(patch as never)
    }
</script>

<div class="flex flex-col gap-4">
    {#if workerState.configError}
        <div class="flex items-center gap-2 border border-red-900 bg-red-950/40 px-3 py-2">
            <StatusDot tone="error" size="sm" />
            <span class="text-xs text-red-400">{workerState.configError}</span>
        </div>
    {/if}

    <Panel title="Соединение" meta={workerState.uiConnected ? "online" : "offline"}>
        <div class="flex flex-col gap-3">
            <div class="flex items-center justify-between">
                <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">WebSocket</span>
                <StatusDot
                    tone={workerState.uiConnected ? "success" : "error"}
                    label={workerState.uiConnected ? "подключено" : "нет связи"}
                    size="sm"
                />
            </div>
            <label class="flex flex-col gap-1">
                <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                    URL оркестратора
                </span>
                <input
                    type="text"
                    bind:value={wsUrl}
                    placeholder="wss://hashcracker.ru/ws"
                    class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                />
            </label>
            <p class="text-[11px] text-neutral-600">
                Это адрес сервера-оркестратора (<code class="text-neutral-400">server/</code>).
                Прод — <code class="text-neutral-400">wss://hashcracker.ru/ws</code>;
                dev — <code class="text-neutral-400">ws://localhost:8080</code>;
                в Docker-сети — <code class="text-neutral-400">ws://server:8080</code>.
                Пусто = значение из окружения (<code class="text-neutral-400">WS_SERVER_URL</code>)
                или по <code class="text-neutral-400">ORCHESTRATOR_ENV</code>
                (production → hashcracker.ru, иначе localhost).
            </p>
            <label class="flex flex-col gap-1">
                <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                    REST API (для заказов и баланса)
                </span>
                <input
                    type="text"
                    bind:value={orchHttpUrl}
                    placeholder="https://hashcracker.ru"
                    class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                />
            </label>
            <p class="text-[11px] text-neutral-600">
                Нужен только если REST оркестратора опубликован не по стандартному адресу.
                Прод — <code class="text-neutral-400">https://hashcracker.ru</code>;
                dev — <code class="text-neutral-400">http://&lt;хост&gt;:9090</code>.
                Пусто = вывести из URL оркестратора или взять
                <code class="text-neutral-400">ORCHESTRATOR_HTTP_URL</code>.
            </p>
            <p class="text-[11px] text-neutral-600">
                Изменения применяются воркером сразу после сохранения — без перезапуска.
            </p>
        </div>
    </Panel>

    <Panel title="hashcat" meta={cfg ? `v${cfg.version}` : "—"}>
        <div class="flex flex-col gap-3">
            <div class="grid gap-2 sm:grid-cols-2">
                <label class="flex flex-col gap-1">
                    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                        Профиль нагрузки (0–4)
                    </span>
                    <input
                        type="number"
                        min="0"
                        max="4"
                        bind:value={workloadProfile}
                        placeholder="авто"
                        class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                    />
                </label>
                <label class="flex flex-col gap-1">
                    <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">
                        Доп. аргументы
                    </span>
                    <input
                        type="text"
                        bind:value={extraArgs}
                        placeholder="--force --optimized-kernel"
                        class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                    />
                </label>
            </div>
            <div class="flex items-center justify-between">
                <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">
                    Тип устройств (-D)
                </span>
                <span class="text-xs text-neutral-300">
                    {cfg && cfg.hashcat.deviceTypes.length > 0
                        ? cfg.hashcat.deviceTypes.join(", ")
                        : "авто"}
                </span>
            </div>
            <div class="flex items-center justify-between">
                <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Форс-режим</span>
                <span class="text-xs {cfg?.hashcat.force ? 'text-yellow-500' : 'text-neutral-500'}">
                    {cfg?.hashcat.force ? "включён" : "выключен"}
                </span>
            </div>
        </div>
    </Panel>

    <DevicePicker />

    <Panel title="Расписание" meta={scheduleEnabled ? "активно" : "выключено"}>
        <div class="flex flex-col gap-3">
            <div class="flex items-center justify-between gap-3">
                <div class="flex flex-col">
                    <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">
                        Использовать расписание
                    </span>
                    <span class="text-[11px] text-neutral-600">
                        Вне рабочих часов воркер не запрашивает новые чанки.
                    </span>
                </div>
                <button
                    type="button"
                    onclick={toggleSchedule}
                    aria-pressed={scheduleEnabled}
                    class="shrink-0 border px-3 py-1.5 text-[11px] uppercase tracking-widest transition-colors {scheduleEnabled
                        ? 'border-green-700 bg-green-950/40 text-green-500'
                        : 'border-neutral-700 text-neutral-400 hover:border-neutral-500'}"
                >
                    {scheduleEnabled ? "включено" : "выключено"}
                </button>
            </div>

            <div
                class="flex items-center justify-between border-t border-neutral-800 pt-2 text-[11px] text-neutral-500"
            >
                <span>Сейчас</span>
                <StatusDot
                    tone={workerState.inSchedule ? "success" : "warning"}
                    label={workerState.inSchedule ? "в рабочем окне" : "вне рабочих часов"}
                    size="sm"
                />
            </div>

            <div class="overflow-x-auto">
                <table class="w-full border-collapse text-xs">
                    <thead>
                        <tr class="text-[10px] uppercase tracking-[0.2em] text-neutral-600">
                            <th class="border-b border-neutral-800 py-1.5 pr-2 text-left font-medium">
                                День
                            </th>
                            <th class="border-b border-neutral-800 px-2 py-1.5 text-left font-medium">
                                с
                            </th>
                            <th class="border-b border-neutral-800 px-2 py-1.5 text-left font-medium">
                                до
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {#each scheduleDays as day, i (DAY_NAMES[i])}
                            <tr class={day.from === day.to ? "text-neutral-600" : "text-neutral-200"}>
                                <td class="border-b border-neutral-900 py-1 pr-2">{DAY_NAMES[i]}</td>
                                <td class="border-b border-neutral-900 px-2 py-1">
                                    <input
                                        type="time"
                                        value={day.from}
                                        onchange={(e) =>
                                            setDay(i, "from", e.currentTarget.value)}
                                        class="w-24 border border-neutral-800 bg-black px-1.5 py-1 font-mono text-xs text-neutral-100 focus:border-neutral-500 focus:outline-none"
                                    />
                                </td>
                                <td class="border-b border-neutral-900 px-2 py-1">
                                    <input
                                        type="time"
                                        value={day.to}
                                        onchange={(e) => setDay(i, "to", e.currentTarget.value)}
                                        class="w-24 border border-neutral-800 bg-black px-1.5 py-1 font-mono text-xs text-neutral-100 focus:border-neutral-500 focus:outline-none"
                                    />
                                </td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
            </div>

            <p class="text-[11px] text-neutral-600">
                День не работает, если «с» и «до» совпадают. Ночные смены через полночь
                (например, 22:00 – 06:00) поддерживаются. Изменения применяются сразу.
            </p>
        </div>
    </Panel>

    <div class="flex items-center justify-end gap-2">
        <button
            type="button"
            onclick={save}
            disabled={!cfg}
            class="border border-neutral-100 bg-neutral-100 px-4 py-2 text-xs font-semibold uppercase tracking-widest text-neutral-950 transition-colors hover:bg-neutral-300 disabled:cursor-not-allowed disabled:opacity-40"
        >
            Сохранить настройки
        </button>
    </div>
</div>
