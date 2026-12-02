// client/adapters/driven/hashcat/HashcatDeviceEnumerator.ts
//
// Перечисление вычислительных устройств, доступных ЛОКАЛЬНОМУ hashcat
// (`hashcat -I` — backend information mode). Результат показывается в локальном
// веб-интерфейсе воркера («Настройки» → «Устройства вычислений»), чтобы
// оператор мог выбрать ВСЕ устройства (авто) или конкретные (флаг `-d`).
//
// Формат `hashcat -I` различается между версиями:
//   • v6.x:          `CUDA Device ID #1` (CUDA) / `Backend Device ID #1` (OpenCL);
//   • v7.x:          `Backend Device ID #01 (Alias: #03)` в обеих секциях;
//   • у CUDA-устройств нет строки `Type...` (считаем GPU);
//   • у OpenCL-устройств есть `Type...: GPU|CPU|…` и платформа (Vendor/Name).
// Парсер намеренно терпим к обеим формам и к лишним/новым полям: UI получает
// только то, что реально есть, без падения на незнакомом выводе.
//
// НЕ бросает: любой сбой (hashcat не найден, таймаут, exit != 0) возвращается
// структурно (`error`), чтобы воркер продолжал работать, а UI показал причину.

import { workerLogger } from "../../../../shared/logger";
import { resolveHashcatBinary } from "./hashcatLocator";

/** Одно вычислительное устройство hashcat (строка списка в UI). */
export interface HashcatDeviceInfo {
    /** Backend Device ID hashcat — тот же ID, что принимает `-d/--backend-devices`. */
    id: number;
    /** Бэкенд hashcat: `CUDA` или `OpenCL` (как в секции `hashcat -I`). */
    backend: string;
    /** Тип устройства: `GPU` / `CPU` / `FPGA` / `DSP` (у CUDA — `GPU`). */
    type: string;
    /** Человекочитаемое имя устройства. */
    name: string;
    /** Производитель (если hashcat сообщает). */
    vendor?: string;
    /** Количество процессоров/ядер устройства. */
    processorCount?: number;
    /** Тактовая частота в МГц. */
    clockMhz?: number;
    /** Объём памяти устройства, МБ. */
    memoryTotalMb?: number;
    /** Свободно памяти, МБ. */
    memoryFreeMb?: number;
    /** PCI-адрес (BDF), если hashcat сообщает. */
    pciBus?: string;
    /** Псевдоним ID в другом бэкенде (`Alias: #N` в `hashcat -I`). */
    alias?: number;
}

/** Результат перечисления устройств (не бросает). */
export interface DeviceEnumerationOutcome {
    devices: HashcatDeviceInfo[];
    /** Текст ошибки, если перечислить не удалось (null — успех). */
    error: string | null;
    /** Сырой вывод `hashcat -I` (для диагностики/отладки). */
    raw: string;
}

/** Таймаут `hashcat -I`: backend info mode завершается быстро. */
const ENUM_TIMEOUT_MS = 20_000;

/** Заголовки секций вывода `hashcat -I`. */
const SECTION_CUDA_RE = /^CUDA\s+Info:?\s*$/i;
const SECTION_OPENCL_RE = /^OpenCL\s+Info:?\s*$/i;
/** Заголовок устройства: `Backend Device ID #1`, `CUDA Device ID #1`, … */
const DEVICE_HEADER_RE =
    /^(?:Backend Device ID|CUDA Device ID|OpenCL Device ID)\s*#\s*(\d+)(?:\s*\(Alias:\s*#\s*(\d+)\))?/i;
/** Заголовок OpenCL-платформы: поля платформы не должны попасть в устройство. */
const PLATFORM_HEADER_RE = /^OpenCL\s+Platform\s+ID\s*#\s*\d+/i;
/** Поле вида `Name...........: value`. */
const FIELD_RE = /^\s*([A-Za-z][A-Za-z0-9.() _-]*?)\s*:\s*(.*?)\s*$/;

/** Нормализовать ключ поля: убрать точки/пробелы, привести к нижнему регистру. */
function normalizeFieldKey(key: string): string {
    return key.replace(/[.\s]/g, "").toLowerCase();
}

/** Первое целое число из строки (`"11874 MB (limited…)"` → 11874). */
function parseFirstInt(value: string): number | undefined {
    const match = value.match(/-?\d+/);
    if (!match) return undefined;
    const parsed = Number.parseInt(match[0], 10);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Разобрать вывод `hashcat -I` в список устройств.
 *
 * Чистая функция (без ввода-вывода) — используется и воркером, и смокером.
 * Дубликаты ID (если hashcat повторит устройство) отбрасываются, порядок —
 * по возрастанию ID.
 */
export function parseHashcatDeviceInfo(output: string): HashcatDeviceInfo[] {
    const byId = new Map<number, HashcatDeviceInfo>();
    let backend = "";
    let current: HashcatDeviceInfo | null = null;

    const flush = (): void => {
        if (current === null) return;
        if (!byId.has(current.id)) byId.set(current.id, current);
        current = null;
    };

    for (const line of output.split(/\r?\n/)) {
        const trimmed = line.trim();

        if (SECTION_CUDA_RE.test(trimmed)) {
            flush();
            backend = "CUDA";
            continue;
        }
        if (SECTION_OPENCL_RE.test(trimmed)) {
            flush();
            backend = "OpenCL";
            continue;
        }

        const deviceMatch = trimmed.match(DEVICE_HEADER_RE);
        if (deviceMatch) {
            flush();
            const id = Number.parseInt(deviceMatch[1], 10);
            const aliasRaw = deviceMatch[2];
            const alias = aliasRaw ? Number.parseInt(aliasRaw, 10) : undefined;
            const isCuda =
                backend === "CUDA" || /^CUDA\s+Device ID/i.test(trimmed);
            current = {
                id,
                // В старых версиях заголовок CUDA-устройства говорит сам за себя.
                backend: isCuda ? "CUDA" : "OpenCL",
                // У CUDA-устройств строки `Type` нет — это всегда GPU.
                type: isCuda ? "GPU" : "",
                name: "",
                alias: Number.isFinite(alias) ? alias : undefined,
            };
            continue;
        }

        // Поля OpenCL-платформы идут до устройства — закрываем предыдущий блок.
        if (PLATFORM_HEADER_RE.test(trimmed)) {
            flush();
            continue;
        }

        // Пустая строка завершает блок устройства (дальше — платформа/секция).
        if (trimmed === "") {
            flush();
            continue;
        }

        if (current === null) continue;

        const field = FIELD_RE.exec(line);
        if (!field) continue;
        const key = normalizeFieldKey(field[1]);
        const value = field[2].trim();
        if (value === "") continue;

        switch (key) {
            case "name":
                current.name = value;
                break;
            case "type":
                current.type = value.toUpperCase();
                break;
            case "vendor":
                current.vendor = value;
                break;
            case "processors":
            case "processor(s)":
                current.processorCount = parseFirstInt(value);
                break;
            case "clock":
                current.clockMhz = parseFirstInt(value);
                break;
            case "memorytotal":
                current.memoryTotalMb = parseFirstInt(value);
                break;
            case "memoryfree":
                current.memoryFreeMb = parseFirstInt(value);
                break;
            case "pciaddrbdf":
            case "pciaddrbdfe":
                current.pciBus = value;
                break;
            default:
                // Незнакомые поля (Version, Driver.Version, Memory.Unified, …)
                // не нужны UI — молча пропускаем.
                break;
        }
    }
    flush();

    return [...byId.values()].sort((a, b) => a.id - b.id);
}


/** Обрезать длинную диагностику hashcat для сообщения в UI. */
function tail(text: string, limit = 500): string {
    const trimmed = text.trim();
    return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`;
}

/**
 * Запускает `hashcat -I` и перечисляет доступные устройства.
 * Никогда не бросает: сбой возвращается как `{devices: [], error}`.
 */
export class HashcatDeviceEnumerator {
    constructor(private readonly hashcatBin: () => string = resolveHashcatBinary) {}

    async enumerate(timeoutMs: number = ENUM_TIMEOUT_MS): Promise<DeviceEnumerationOutcome> {
        let proc: { kill: () => void } | null = null;
        try {
            // Уникальная сессия: `-I` не должен конфликтовать по pidfile с
            // боевым перебором чанка на том же хосте (см. BunHashcatRunner).
            const child = Bun.spawn(
                [
                    this.hashcatBin(),
                    "-I",
                    "--session",
                    `hc_devices_${crypto.randomUUID().slice(0, 8)}`,
                ],
                {
                    stdout: "pipe",
                    stderr: "pipe",
                    stdin: "pipe",
                },
            );
            proc = child;
            // `-I` не читает stdin — закрываем сразу, чтобы hashcat не ждал.
            if (child.stdin && typeof child.stdin === "object" && "end" in child.stdin) {
                (child.stdin as { end: () => void }).end();
            }

            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                try {
                    proc?.kill();
                } catch {
                    // Процесс уже завершился — это не ошибка.
                }
            }, timeoutMs);

            let stdout: string;
            let stderr: string;
            let exitCode: number;
            try {
                [stdout, stderr] = await Promise.all([
                    new Response(child.stdout).text(),
                    new Response(child.stderr).text(),
                ]);
                exitCode = await child.exited;
            } finally {
                clearTimeout(timer);
            }

            const raw = `${stdout}\n${stderr}`.trim();
            const devices = parseHashcatDeviceInfo(raw);

            if (timedOut) {
                return {
                    devices,
                    error: `hashcat -I не ответил за ${timeoutMs} мс (перечисление устройств остановлено).`,
                    raw,
                };
            }

            if (devices.length > 0) {
                // Даже при ненулевом exit-коде список устройств уже получен —
                // отдаём его (некоторые сборки шумят предупреждениями).
                return { devices, error: null, raw };
            }

            if (exitCode !== 0) {
                return {
                    devices: [],
                    error: `hashcat -I завершился с кодом ${exitCode}: ${
                        tail(stderr || stdout) || "вывод пуст"
                    }`,
                    raw,
                };
            }

            // exit 0, но устройств нет — не ошибка: UI покажет пустой список.
            return { devices: [], error: null, raw };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const notFound =
                /ENOENT|not found|No such file|Executable not found/i.test(message);
            const error = notFound
                ? "hashcat не найден на этом воркере (проверьте установку, HASHCAT_BIN и PATH)."
                : `Не удалось запустить hashcat -I: ${tail(message)}`;
            workerLogger.warn(`[DEVICES] ${error}`);
            return { devices: [], error, raw: "" };
        }
    }
}

