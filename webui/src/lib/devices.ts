// webui/src/lib/devices.ts
//
// Группировка backend-устройств hashcat в ФИЗИЧЕСКИЕ устройства.
//
// Один GPU обычно виден дважды: как CUDA-устройство и как OpenCL-устройство
// (в `hashcat -I` это `Alias: #N`). Показывать и выбирать их как два разных
// устройства неудобно и приводит к дублям в `-d` (CUDA+OpenCL одного GPU).
// Здесь записи объединяются по alias и/или одинаковому PCI BDF + имени + типу;
// у группы выбирается КАНОНИЧЕСКАЯ запись (предпочтительно CUDA), а остальные
// остаются «алиасами» для отображения.

import type { WebUiDeviceInfo } from "../../../shared/webUiProtocol"

/** Физическое устройство: одна или несколько backend-записей hashcat. */
export interface DeviceGroup {
    /** Устойчивый ключ группы (для Svelte each). */
    key: string
    /** Каноническая запись, чей ID передаётся в `-d`. */
    primary: WebUiDeviceInfo
    /** Все backend-записи этого физического устройства. */
    members: WebUiDeviceInfo[]
    /** ID всех backend-записей (для снятия/проверки выбора). */
    ids: number[]
}

/**
 * Нормализовать PCI BDF: `0000:01:00.0` и `01:00.0` → `01:00.0`.
 * null — адрес неизвестен.
 */
export function normalizePciBus(pci?: string): string | null {
    if (!pci) return null
    const trimmed = pci.trim().toLowerCase()
    const match = trimmed.match(/(?:[0-9a-f]{4}:)?([0-9a-f]{2}:[0-9a-f]{2}\.[0-7])$/)
    return match ? match[1] : trimmed
}

/** Предпочтение backend: CUDA лучше OpenCL (стабильнее/быстрее для NVIDIA). */
function backendRank(device: WebUiDeviceInfo): number {
    return device.backend.toUpperCase() === "CUDA" ? 0 : 1
}

/** Ключ физического устройства по PCI + имени + типу. */
function physicalKey(device: WebUiDeviceInfo): string | null {
    const pci = normalizePciBus(device.pciBus)
    if (!pci) return null
    return `${device.type.trim().toUpperCase()}|${device.name.trim().toLowerCase()}|${pci}`
}

/** Сгруппировать backend-записи в физические устройства (порядок — по primary.id). */
export function groupDeviceList(devices: WebUiDeviceInfo[]): DeviceGroup[] {
    const parent = new Map<number, number>()

    const find = (x: number): number => {
        let root = x
        while (parent.get(root) !== root) root = parent.get(root) as number
        let cur = x
        while (parent.get(cur) !== cur) {
            const next = parent.get(cur) as number
            parent.set(cur, root)
            cur = next
        }
        return root
    }

    const union = (a: number, b: number): void => {
        const ra = find(a)
        const rb = find(b)
        if (ra !== rb) parent.set(rb, ra)
    }

    for (const device of devices) parent.set(device.id, device.id)

    const byPhysical = new Map<string, number>()
    for (const device of devices) {
        // 1) Alias из `hashcat -I` (CUDA #1 ↔ OpenCL #3).
        if (typeof device.alias === "number" && parent.has(device.alias)) {
            union(device.id, device.alias)
        }
        // 2) Тот же PCI-адрес + имя + тип (alias может отсутствовать).
        const key = physicalKey(device)
        if (!key) continue
        const existing = byPhysical.get(key)
        if (existing === undefined) byPhysical.set(key, device.id)
        else union(device.id, existing)
    }

    const grouped = new Map<number, WebUiDeviceInfo[]>()
    for (const device of devices) {
        const root = find(device.id)
        const list = grouped.get(root)
        if (list) list.push(device)
        else grouped.set(root, [device])
    }

    const result: DeviceGroup[] = []
    for (const members of grouped.values()) {
        const sorted = [...members].sort(
            (a, b) => backendRank(a) - backendRank(b) || a.id - b.id,
        )
        const primary = sorted[0]
        const pci = normalizePciBus(primary.pciBus)
        result.push({
            key: `${primary.type}:${primary.name}:${pci ?? primary.id}`,
            primary,
            members: sorted,
            ids: members.map((m) => m.id).sort((a, b) => a - b),
        })
    }
    return result.sort((a, b) => a.primary.id - b.primary.id)
}

/** Канонические ID всех физических устройств (для явного выбора «все»). */
export function canonicalDeviceIds(devices: WebUiDeviceInfo[]): number[] {
    return groupDeviceList(devices).map((group) => group.primary.id)
}

/**
 * Выбранный backend-ID по каждой физической группе:
 *  - `deviceIds = []` (авто) → канонический ID каждой группы;
 *  - явный список → тот member группы, который реально указан в конфигурации
 *    (alias сохраняется: пользователь явно выбрал именно этот backend).
 */
export function resolveDeviceSelection(
    groups: DeviceGroup[],
    deviceIds: number[],
): Map<string, number> {
    const selected = new Map<string, number>()
    if (deviceIds.length === 0) {
        for (const group of groups) selected.set(group.key, group.primary.id)
        return selected
    }
    for (const group of groups) {
        const chosen = group.members.find((m) => deviceIds.includes(m.id))
        if (chosen) selected.set(group.key, chosen.id)
    }
    return selected
}

/** Отсортированный явный список ID (для конфигурации `-d`). */
function sortedIds(ids: Iterable<number>): number[] {
    return [...new Set(ids)].sort((a, b) => a - b)
}

/**
 * Переключить физическую группу. `preferredId` — backend, который включить,
 * если группа была выключена. В авто-режиме стартуем со всех групп.
 */
export function toggleGroupSelection(
    groups: DeviceGroup[],
    deviceIds: number[],
    groupIds: number[],
    preferredId: number,
): number[] {
    const target = groups.find((g) => g.ids.some((id) => groupIds.includes(id)))
    if (!target) return sortedIds(deviceIds)
    const selected = resolveDeviceSelection(groups, deviceIds)
    const isSelected =
        deviceIds.length === 0 || target.ids.some((id) => deviceIds.includes(id))
    if (isSelected) selected.delete(target.key)
    else selected.set(target.key, preferredId)
    if (selected.size === 0) selected.set(target.key, preferredId)
    return sortedIds(selected.values())
}

/** Явно выбрать backend группы (CUDA #1 / OpenCL #3). */
export function chooseDeviceBackend(
    groups: DeviceGroup[],
    deviceIds: number[],
    groupKey: string,
    deviceId: number,
): number[] {
    const group = groups.find((g) => g.key === groupKey)
    if (!group || !group.ids.includes(deviceId)) return sortedIds(deviceIds)
    const selected = resolveDeviceSelection(groups, deviceIds)
    selected.set(group.key, deviceId)
    return sortedIds(selected.values())
}

/** Выбрать все физические группы, сохраняя уже выбранные backend-IDs. */
export function selectAllPhysicalDevices(
    groups: DeviceGroup[],
    deviceIds: number[],
): number[] {
    const selected = resolveDeviceSelection(groups, deviceIds)
    return sortedIds(
        groups.map((group) => selected.get(group.key) ?? group.primary.id),
    )
}
