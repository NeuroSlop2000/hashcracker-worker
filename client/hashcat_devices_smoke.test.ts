// client/hashcat_devices_smoke.test.ts
//
// Смокер перечисления устройств hashcat (`hashcat -I`) — данные для раздела
// «Устройства вычислений» в локальном веб-интерфейсе воркера.
//
// Проверяем:
//   D1. Парсер вывода hashcat v7.x (CUDA + OpenCL, Alias, Type у CPU).
//   D2. Парсер вывода hashcat v6.x (`CUDA Device ID #N`, нет Type у CUDA).
//   D3. Пустой/неинформативный вывод → пустой список.
//   D4. HashcatDeviceEnumerator на фейковом hashcat: устройства/exit!=0/нет бинаря.
//
// Запуск: bun run client/hashcat_devices_smoke.test.ts

import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
    HashcatDeviceEnumerator,
    parseHashcatDeviceInfo,
} from "./adapters/driven/hashcat/HashcatDeviceEnumerator";
import {
    canonicalDeviceIds,
    chooseDeviceBackend,
    groupDeviceList,
    normalizePciBus,
    resolveDeviceSelection,
    selectAllPhysicalDevices,
    toggleGroupSelection,
} from "../webui/src/lib/devices";

let failures = 0;
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
    if (!cond) failures++;
};

// ── D1. Формат hashcat v7.x (реальный вывод 7.1.2) ─────────────────────────
const V7_OUTPUT = `hashcat (v7.1.2) starting in backend information mode

CUDA Info:
==========

CUDA.Version.: 13.2

Backend Device ID #01 (Alias: #03)
  Name...........: NVIDIA GeForce RTX 4070 SUPER
  Processor(s)...: 56
  Preferred.Thrd.: 32
  Clock..........: 2505
  Memory.Total...: 11874 MB
  Memory.Free....: 11049 MB
  Memory.Unified.: 0
  Local.Memory...: 99 KB
  PCI.Addr.BDFe..: 0000:01:00.0

OpenCL Info:
============

OpenCL Platform ID #1
  Vendor..: Intel(R) Corporation
  Name....: Intel(R) OpenCL
  Version.: OpenCL 3.1 LINUX

  Backend Device ID #02
    Type...........: CPU
    Vendor.ID......: 8
    Vendor.........: Intel(R) Corporation
    Name...........: Intel(R) Core(TM) i5-10600K CPU @ 4.10GHz
    Version........: OpenCL 3.1 (Build 0)
    Processor(s)...: 12
    Clock..........: 4100
    Memory.Total...: 30716 MB (limited to 7679 MB allocatable in one block)
    Memory.Free....: 15358 MB

OpenCL Platform ID #2
  Vendor..: NVIDIA Corporation
  Name....: NVIDIA CUDA

  Backend Device ID #03 (Alias: #01)
    Type...........: GPU
    Vendor.ID......: 32
    Vendor.........: NVIDIA Corporation
    Name...........: NVIDIA GeForce RTX 4070 SUPER
    Processor(s)...: 56
    Clock..........: 2505
    Memory.Total...: 11874 MB
    Memory.Free....: 11049 MB
    PCI.Addr.BDF...: 01:00.0
`;

const v7 = parseHashcatDeviceInfo(V7_OUTPUT);
check("D1.1 v7: найдено 3 backend-устройства", v7.length === 3, `got ${v7.length}`);
check("D1.2 v7: сортировка по ID", v7.map((d) => d.id).join(",") === "1,2,3");
check(
    "D1.3 v7: CUDA GPU #1 с alias и PCI",
    v7[0]?.backend === "CUDA" &&
        v7[0]?.type === "GPU" &&
        v7[0]?.alias === 3 &&
        v7[0]?.name.includes("RTX 4070 SUPER") &&
        v7[0]?.clockMhz === 2505 &&
        v7[0]?.memoryTotalMb === 11874 &&
        v7[0]?.pciBus === "0000:01:00.0",
    JSON.stringify(v7[0]),
);
check(
    "D1.4 v7: OpenCL CPU #2 с типом/вендором/ядрами",
    v7[1]?.backend === "OpenCL" &&
        v7[1]?.type === "CPU" &&
        v7[1]?.vendor === "Intel(R) Corporation" &&
        v7[1]?.processorCount === 12 &&
        v7[1]?.memoryFreeMb === 15358,
    JSON.stringify(v7[1]),
);
check(
    "D1.5 v7: OpenCL GPU #3 (alias #1)",
    v7[2]?.backend === "OpenCL" &&
        v7[2]?.type === "GPU" &&
        v7[2]?.alias === 1 &&
        v7[2]?.pciBus === "01:00.0",
    JSON.stringify(v7[2]),
);

// ── D2. Формат hashcat v6.x ────────────────────────────────────────────────
const V6_OUTPUT = `hashcat (v6.2.6) starting in backend information mode

CUDA Info:
==========

CUDA Device ID #2
  Name...........: NVIDIA GeForce GTX 1080 Ti
  Clock..........: 1480
  Memory.Total...: 11264 MB

OpenCL Info:
============

OpenCL Platform ID #1
  Vendor..: NVIDIA Corporation
  Name....: NVIDIA CUDA

  Backend Device ID #1
    Type...........: GPU
    Vendor.........: NVIDIA Corporation
    Name...........: NVIDIA GeForce GTX 1080 Ti
    Processor(s)...: 28
`;
const v6 = parseHashcatDeviceInfo(V6_OUTPUT);
check("D2.1 v6: два устройства (CUDA + OpenCL)", v6.length === 2, `got ${v6.length}`);
check(
    "D2.2 v6: OpenCL GPU #1 с типом",
    v6[0]?.id === 1 && v6[0]?.backend === "OpenCL" && v6[0]?.type === "GPU",
    JSON.stringify(v6[0]),
);
check(
    "D2.3 v6: CUDA без Type → GPU, имя/частота/память",
    v6[1]?.id === 2 &&
        v6[1]?.backend === "CUDA" &&
        v6[1]?.type === "GPU" &&
        v6[1]?.name.includes("1080 Ti") &&
        v6[1]?.clockMhz === 1480 &&
        v6[1]?.memoryTotalMb === 11264,
    JSON.stringify(v6[1]),
);

// ── D3. Пустой вывод ───────────────────────────────────────────────────────
check("D3.1 пустой вывод → нет устройств", parseHashcatDeviceInfo("").length === 0);
check(
    "D3.2 «No devices found» без заголовков → нет устройств",
    parseHashcatDeviceInfo("No devices found/left\n").length === 0,
);

// ── D4. Группировка CUDA/OpenCL-алиасов одного физического GPU ─────────────
const groups = groupDeviceList(v7);
check("D4.1 в v7 две физические группы (GPU + CPU)", groups.length === 2, `got ${groups.length}`);
check(
    "D4.2 GPU: CUDA #1 + OpenCL #3 в одной группе, канонический CUDA #1",
    groups[0]?.primary.id === 1 &&
        groups[0]?.ids.join(",") === "1,3" &&
        groups[0]?.members.map((m) => m.backend).join(",") === "CUDA,OpenCL",
    JSON.stringify(groups[0]),
);
check(
    "D4.3 CPU: отдельная группа OpenCL #2",
    groups[1]?.primary.id === 2 && groups[1]?.ids.join(",") === "2",
    JSON.stringify(groups[1]),
);
check(
    "D4.4 canonical IDs для явного -d: [1,2] (без OpenCL-дубля #3)",
    canonicalDeviceIds(v7).join(",") === "1,2",
    canonicalDeviceIds(v7).join(","),
);
check(
    "D4.5 PCI BDF нормализуется (0000:01:00.0 == 01:00.0)",
    normalizePciBus("0000:01:00.0") === normalizePciBus("01:00.0"),
);

// ── D5. Логика выбора backend (CUDA/OpenCL) ────────────────────────────────
const gpuGroup = groups[0];
const cpuGroup = groups[1];
const autoSel = resolveDeviceSelection(groups, []);
check(
    "D5.1 авто: канонические ID [1,2]",
    autoSel.get(gpuGroup.key) === 1 && autoSel.get(cpuGroup.key) === 2,
);
const openclSel = resolveDeviceSelection(groups, [3]);
check(
    "D5.2 явный OpenCL #3 сохраняется как выбранный backend GPU",
    openclSel.get(gpuGroup.key) === 3,
);
check(
    "D5.3 авто → выбрать OpenCL у GPU: [2,3]",
    chooseDeviceBackend(groups, [], gpuGroup.key, 3).join(",") === "2,3",
    chooseDeviceBackend(groups, [], gpuGroup.key, 3).join(","),
);
check(
    "D5.4 снять CPU из авто: остаётся GPU CUDA [1]",
    toggleGroupSelection(groups, [], cpuGroup.ids, cpuGroup.primary.id).join(",") ===
        "1",
    toggleGroupSelection(groups, [], cpuGroup.ids, cpuGroup.primary.id).join(","),
);
check(
    "D5.5 вернуть CPU к GPU OpenCL [3]: [2,3]",
    toggleGroupSelection(groups, [3], cpuGroup.ids, cpuGroup.primary.id).join(",") ===
        "2,3",
    toggleGroupSelection(groups, [3], cpuGroup.ids, cpuGroup.primary.id).join(","),
);
check(
    "D5.6 «все» сохраняет выбранный OpenCL GPU: [2,3]",
    selectAllPhysicalDevices(groups, [3]).join(",") === "2,3",
    selectAllPhysicalDevices(groups, [3]).join(","),
);
check(
    "D5.7 нельзя снять последнее устройство (возвращается preferred)",
    toggleGroupSelection(groups, [2], cpuGroup.ids, cpuGroup.primary.id).join(",") ===
        "2",
);

// ── D6. HashcatDeviceEnumerator (фейковый hashcat) ─────────────────────────
const dir = mkdtempSync(join(tmpdir(), "hc-devices-"));

function makeFakeHashcat(name: string, body: string): string {
    const file = join(dir, `fake-${name}.sh`);
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
}

const okBin = makeFakeHashcat(
    "ok",
    `cat <<'HC_EOF'\n${V7_OUTPUT}HC_EOF\nexit 0`,
);
const okOutcome = await new HashcatDeviceEnumerator(() => okBin).enumerate();
check(
    "D4.1 enumerator: устройства из hashcat -I",
    okOutcome.error === null && okOutcome.devices.length === 3,
    okOutcome.error ?? `devices=${okOutcome.devices.length}`,
);
check(
    "D4.2 enumerator: ID устройств пригодны для -d",
    okOutcome.devices.map((d) => d.id).join(",") === "1,2,3",
);

const failBin = makeFakeHashcat(
    "fail",
    `echo "No devices found/left" >&2\nexit 255`,
);
const failOutcome = await new HashcatDeviceEnumerator(() => failBin).enumerate();
check(
    "D4.3 enumerator: exit 255 → структурная ошибка",
    failOutcome.devices.length === 0 &&
        failOutcome.error !== null &&
        failOutcome.error.includes("кодом 255"),
    failOutcome.error ?? "",
);

const missingOutcome = await new HashcatDeviceEnumerator(
    () => join(dir, "does-not-exist-hashcat"),
).enumerate();
check(
    "D4.4 enumerator: нет бинаря → понятная ошибка",
    missingOutcome.devices.length === 0 &&
        missingOutcome.error !== null &&
        missingOutcome.error.includes("hashcat не найден"),
    missingOutcome.error ?? "",
);

// ── Итог ───────────────────────────────────────────────────────────────────
console.log(failures === 0 ? "\nALL DEVICE CHECKS PASSED" : `\nFAILURES: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
