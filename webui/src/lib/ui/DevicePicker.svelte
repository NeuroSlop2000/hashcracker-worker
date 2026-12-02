<script lang="ts">
    // webui/src/lib/ui/DevicePicker.svelte
    // «Устройства вычислений» — список ФИЗИЧЕСКИХ устройств hashcat и выбор:
    // ВСЕ (явный `-d` из канонических ID) или конкретное.
    //
    // Один GPU обычно виден в `hashcat -I` дважды — CUDA и OpenCL (alias).
    // Такие записи группируются в одну строку (см. `lib/devices.ts`), а в `-d`
    // уходит один канонический ID (предпочтительно CUDA), чтобы не дублировать
    // backend-алиасы одного устройства.
    import {
        state as workerState,
        devicesRefresh,
        selectAllDevices,
        selectDeviceBackend,
        selectOnlyDevice,
        toggleDevice,
    } from "../workerStore.svelte"
    import { groupDeviceList, type DeviceGroup } from "../devices"
    import type { WebUiDeviceInfo } from "../../../../shared/webUiProtocol"
    import Panel from "./Panel.svelte"
    import StatusDot from "./StatusDot.svelte"
    import { formatInt } from "../format"

    const devicesState = $derived(workerState.devices)
    const devices = $derived(devicesState?.devices ?? [])
    const groups = $derived(groupDeviceList(devices))
    const selectedIds = $derived(workerState.config?.hashcat.deviceIds ?? [])
    const autoMode = $derived(selectedIds.length === 0)

    /** Выбрана ли физическая группа (в авто-режиме hashcat выбирает сам). */
    function groupSelected(group: DeviceGroup): boolean {
        return autoMode || group.ids.some((id) => selectedIds.includes(id))
    }

    const selectedCount = $derived(groups.filter(groupSelected).length)
    const allExplicit = $derived(
        groups.length > 0 &&
            !autoMode &&
            groups.every((g) => g.ids.some((id) => selectedIds.includes(id))),
    )
    /** ID из конфигурации, которых сейчас нет в списке (устройство убрано). */
    const missingSelected = $derived(
        selectedIds.filter((id) => !groups.some((g) => g.ids.includes(id))),
    )

    /** Сводка выбора для заголовка панели. */
    const meta = $derived(
        devicesState?.loading
            ? "перечисление…"
            : groups.length === 0
              ? "нет данных"
              : autoMode
                ? "авто (hashcat сам)"
                : allExplicit
                  ? `все (${groups.length})`
                  : `выбрано ${selectedCount} из ${groups.length}`,
    )

    /** Память устройства: МБ → ГБ при больших значениях. */
    function formatMemory(mb?: number): string | null {
        if (typeof mb !== "number" || !Number.isFinite(mb) || mb <= 0) return null
        return mb >= 1024 ? `${(mb / 1024).toFixed(1)} ГБ` : `${formatInt(mb)} МБ`
    }

    /** Частота: МГц → ГГц при больших значениях. */
    function formatClock(mhz?: number): string | null {
        if (typeof mhz !== "number" || !Number.isFinite(mhz) || mhz <= 0) return null
        return mhz >= 1000 ? `${(mhz / 1000).toFixed(2)} ГГц` : `${formatInt(mhz)} МГц`
    }

    /** Подробности строки устройства (частота, память, ядра, PCI). */
    function details(group: DeviceGroup): string[] {
        const d = group.primary
        const out: string[] = []
        const clock = formatClock(d.clockMhz)
        if (clock) out.push(clock)
        const total = formatMemory(d.memoryTotalMb)
        const free = formatMemory(d.memoryFreeMb)
        if (total) out.push(free ? `${total} (свободно ${free})` : total)
        if (typeof d.processorCount === "number" && d.processorCount > 0) {
            out.push(`${formatInt(d.processorCount)} проц.`)
        }
        if (d.pciBus) out.push(`PCI ${d.pciBus}`)
        return out
    }

    /**
     * Явно выбранный backend группы (null в авто-режиме). Именно этот ID
     * уходит в `-d`; в UI он подсвечивается зелёным.
     */
    function chosenMember(group: DeviceGroup): WebUiDeviceInfo | null {
        if (autoMode) return null
        return group.members.find((m) => selectedIds.includes(m.id)) ?? null
    }

    /** Какой backend реально используется: «авто» или конкретный `CUDA #1`. */
    function usedBackendLabel(group: DeviceGroup): string {
        if (autoMode) return "авто — backend выбирает hashcat"
        const chosen = chosenMember(group)
        return chosen ? `${chosen.backend} #${chosen.id}` : "не выбран"
    }
</script>

<Panel title="Устройства вычислений" meta={meta}>
    <div class="flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-[11px] text-neutral-600">
                Физические устройства hashcat. CUDA и OpenCL — это одна карта.
                Для каждой карты выберите backend кнопкой
                <code class="text-neutral-400">CUDA</code> /
                <code class="text-neutral-400">OpenCL</code>; в
                <code class="text-neutral-400">-d</code> уходит ID именно
                выбранного backend. Применяется со следующего чанка.
            </p>
            <div class="flex shrink-0 items-center gap-2">
                <button
                    type="button"
                    onclick={devicesRefresh}
                    disabled={devicesState?.loading}
                    class="border border-neutral-700 px-2.5 py-1 text-[11px] uppercase tracking-widest text-neutral-400 transition-colors hover:border-neutral-500 hover:text-neutral-200 disabled:cursor-not-allowed disabled:opacity-40"
                >
                    {devicesState?.loading ? "обновление…" : "обновить"}
                </button>
                <button
                    type="button"
                    onclick={selectAllDevices}
                    disabled={groups.length === 0 || allExplicit}
                    class="border px-2.5 py-1 text-[11px] uppercase tracking-widest transition-colors disabled:cursor-not-allowed disabled:opacity-40 {allExplicit
                        ? 'border-green-700 bg-green-950/40 text-green-500'
                        : 'border-neutral-700 text-neutral-400 hover:border-neutral-500 hover:text-neutral-200'}"
                >
                    все устройства
                </button>
            </div>
        </div>

        {#if devicesState?.loading && groups.length === 0}
            <div class="flex items-center gap-2 border border-neutral-800 bg-neutral-900 px-3 py-2">
                <StatusDot tone="warning" size="sm" pulse />
                <span class="text-xs text-neutral-400">
                    Перечисляю устройства локального hashcat…
                </span>
            </div>
        {/if}

        {#if devicesState?.error}
            <div class="flex items-start gap-2 border border-red-900 bg-red-950/40 px-3 py-2">
                <StatusDot tone="error" size="sm" />
                <span class="text-xs text-red-400">{devicesState.error}</span>
            </div>
        {/if}

        {#if missingSelected.length > 0}
            <div class="flex items-start gap-2 border border-yellow-900 bg-yellow-950/30 px-3 py-2">
                <StatusDot tone="warning" size="sm" />
                <span class="text-xs text-yellow-500">
                    В конфигурации выбраны устройства, которых сейчас нет в списке
                    hashcat: {missingSelected.join(", ")}. hashcat может не запуститься —
                    выберите доступные устройства.
                </span>
            </div>
        {/if}

        {#if autoMode && groups.length > 0}
            <div class="flex items-start gap-2 border border-neutral-800 bg-neutral-900 px-3 py-2">
                <StatusDot tone="neutral" size="sm" />
                <span class="text-xs text-neutral-400">
                    Режим «авто»: backend выбирает hashcat. Нажмите
                    CUDA/OpenCL у карты, чтобы зафиксировать backend явно, или
                    «все устройства», чтобы выбрать все физические устройства.
                </span>
            </div>
        {/if}

        {#if groups.length > 0}
            <div class="flex flex-col divide-y divide-neutral-800 border border-neutral-800">
                {#each groups as group (group.key)}
                    {@const rowSelected = groupSelected(group)}
                    {@const info = details(group)}
                    {@const chosen = chosenMember(group)}
                    <div
                        class="flex flex-col gap-2 px-3 py-2.5 transition-colors sm:flex-row sm:items-center sm:justify-between {rowSelected
                            ? 'bg-neutral-900/60'
                            : 'bg-black'}"
                    >
                        <label class="flex min-w-0 cursor-pointer items-start gap-3">
                            <input
                                type="checkbox"
                                checked={rowSelected}
                                onchange={() =>
                                    toggleDevice(group.ids, chosen?.id ?? group.primary.id)}
                                class="mt-0.5 size-4 shrink-0 accent-neutral-200"
                            />
                            <span class="flex min-w-0 flex-col gap-1">
                                <span class="flex flex-wrap items-center gap-2">
                                    <span class="tabular-nums text-[10px] uppercase tracking-[0.2em] {rowSelected
                                        ? 'text-neutral-300'
                                        : 'text-neutral-600'}">
                                        #{group.primary.id}
                                    </span>
                                    <span class="truncate text-sm {rowSelected
                                        ? 'text-neutral-100'
                                        : 'text-neutral-400'}">
                                        {group.primary.name || "устройство без имени"}
                                    </span>
                                </span>
                                <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span class="border px-1.5 py-0.5 text-[10px] uppercase tracking-widest {group.primary.type === 'GPU'
                                        ? 'border-green-800 text-green-500'
                                        : 'border-neutral-700 text-neutral-400'}">
                                        {group.primary.type || "устройство"}
                                    </span>
                                    {#each info as part}
                                        <span class="text-[11px] text-neutral-500">{part}</span>
                                    {/each}
                                </span>
                                {#if group.primary.vendor}
                                    <span class="truncate text-[11px] text-neutral-600">
                                        {group.primary.vendor}
                                    </span>
                                {/if}
                            </span>
                        </label>
                        <div class="flex shrink-0 flex-col items-start gap-1 sm:items-end">
                            <div class="flex flex-wrap items-center gap-1">
                                {#each group.members as member (member.id)}
                                    <button
                                        type="button"
                                        onclick={() => selectDeviceBackend(group, member.id)}
                                        class="border px-2 py-1 text-[10px] uppercase tracking-widest transition-colors {chosen?.id ===
                                        member.id
                                            ? 'border-green-700 bg-green-950/40 text-green-500'
                                            : 'border-neutral-800 text-neutral-500 hover:border-neutral-500 hover:text-neutral-200'}"
                                    >
                                        {member.backend} #{member.id}
                                    </button>
                                {/each}
                                {#if autoMode}
                                    <span
                                        class="border border-neutral-700 px-1.5 py-0.5 text-[10px] uppercase tracking-widest text-neutral-500"
                                    >
                                        авто
                                    </span>
                                {/if}
                            </div>
                            <span class="text-[10px] tracking-wide text-neutral-500">
                                используется: {usedBackendLabel(group)}
                            </span>
                            {#if groups.length > 1}
                                <button
                                    type="button"
                                    onclick={() =>
                                        selectOnlyDevice(chosen?.id ?? group.primary.id)}
                                    class="border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-500 hover:text-neutral-200"
                                >
                                    только это
                                </button>
                            {/if}
                        </div>
                    </div>
                {/each}
            </div>
            <p class="text-[11px] text-neutral-600">
                Пустой выбор невозможен: без выбранных устройств hashcat использует
                все. Для вычислений обычно выбирают GPU — CPU-устройство заметно
                медленнее. «Используется» показывает реальный backend: в авто-режиме
                его выбирает hashcat, после нажатия CUDA/OpenCL в
                <code class="text-neutral-400">-d</code> уходит именно этот ID.
            </p>
        {:else if !devicesState?.loading && !devicesState?.error}
            <p class="border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-neutral-500">
                hashcat не вернул ни одного устройства. Проверьте драйверы и вывод
                <code class="text-neutral-400">hashcat -I</code>, затем нажмите
                «обновить».
            </p>
        {/if}
    </div>
</Panel>
