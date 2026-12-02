// shared/workerConfig.ts
//
// ЕДИНЫЙ ИСТОЧНИК ИСТИНЫ для конфигурации воркера (JSON-файл в папке сборки +
// локальный веб-интерфейс). Чистые типы/дефолты/валидация без ввода-вывода.
//
// Файл: `worker.config.json` (см. `client/adapters/driven/config/WorkerConfigFileStore.ts`).
// Изменения применяются без перезапуска: настройки hashcat — со следующего чанка,
// готовность/пауза и URL оркестратора — сразу.
// -----------------------------------------------------------------------------
// hashcat-флаги, к которым относятся поля:
//   deviceTypes      → `-D` / `--opencl-device-types` (1=CPU, 2=GPU, 3=FPGA, 4=DSP)
//   deviceIds        → `-d` / `--backend-devices`      (ID устройств из `hashcat -I`)
//   workloadProfile  → `-w` / `--workload-profile`     (1..4; ограничение утилизации)
//   force            → `--force`
//   extraArgs        → произвольные дополнительные аргументы hashcat

/** Версия схемы конфигурации. Инкремент при несовместимых изменениях формата. */
export const WORKER_CONFIG_VERSION = 2

/** Имя файла конфигурации по умолчанию в папке сборки. */
export const WORKER_CONFIG_FILENAME = "worker.config.json"

/** Настройки запуска hashcat. */
export interface WorkerHashcatConfig {
    /**
     * Типы устройств для `-D`/`--opencl-device-types` (1=CPU, 2=GPU, 3=FPGA, 4=DSP).
     * Пустой массив — hashcat выбирает устройства сам (текущее поведение).
     */
    deviceTypes: number[]
    /**
     * Конкретные устройства для `-d`/`--backend-devices` (ID из `hashcat -I`).
     * Пустой массив — hashcat использует ВСЕ доступные устройства (авто).
     * Список можно выбрать в локальном веб-интерфейсе воркера («Настройки» →
     * «Устройства вычислений»).
     */
    deviceIds: number[]
    /**
     * Профиль нагрузки `-w`/`--workload-profile` 1..4 (1 = минимальная утилизация,
     * 4 = максимальная). `null` — флаг не передаётся (hashcat сам).
     */
    workloadProfile: number | null
    /** `--force` — игнорировать некритичные предупреждения hashcat. */
    force: boolean
    /** Произвольные дополнительные аргументы hashcat (передаются как есть). */
    extraArgs: string[]
}

/** Одна строка расписания для одного дня недели. */
export interface WorkerScheduleDayConfig {
    /** Начало рабочего окна в формате "HH:MM" (24-часовой), например "09:00". */
    from: string
    /** Конец рабочего окна в формате "HH:MM" (допускается "24:00").
     * День считается нерабочим, если `from === to`. */
    to: string
}

/**
 * Расписание работы воркера. В рабочие часы воркер запрашивает и выполняет чанки,
 * во внерабочие — новые чанки не запрашиваются (текущий/отложенный завершаются
 * штатно). Массив `days` — ровно 7 записей, индекс 0 = Понедельник … 6 = Воскресенье.
 */
export interface WorkerScheduleConfig {
    /** Включать ли расписание. При `false` воркер работает всегда. */
    enabled: boolean
    /** 7 записей по дням недели (0=Пн, 1=Вт, 2=Ср, 3=Чт, 4=Пт, 5=Сб, 6=Вс). */
    days: WorkerScheduleDayConfig[]
}

/** Полная конфигурация воркера. Сериализуется в JSON-файл и в веб-интерфейс. */
export interface WorkerConfig {
    /** Версия схемы (см. WORKER_CONFIG_VERSION). */
    version: number
    /**
     * URL оркестратора (WebSocket), например `wss://hashcracker.ru/ws` в проде
     * или `ws://server:8080` в docker-сети / `ws://localhost:8080` в dev.
     * Пустая строка — взять из окружения `WS_SERVER_URL`, иначе адрес по
     * `ORCHESTRATOR_ENV`/`NODE_ENV` (`shared/orchestratorUrls.ts`): прод —
     * `wss://hashcracker.ru/ws`, dev — `ws://localhost:8080`.
     */
    wsServerUrl: string
    /**
     * Идентификатор воркера. При регистрации (POST /api/v1/workers/register)
     * сервер выдаёт workerId + API-ключ, которые сохраняются сюда. Пустая
     * строка — взять из окружения `WORKER_NAME` (или случайный UUID).
     */
    workerId: string
    /**
     * API-ключ воркера: предъявляется оркестратору при WS-handshake (`?apiKey=…`)
     * и в REST (`X-API-Key`). workerId на сервере выводится ИЗ ЭТОГО ключа —
     * поэтому воркер не может действовать «от имени другого воркера».
     * Пустая строка = воркер ещё не зарегистрирован (регистрация при старте).
     */
    apiKey: string
    /**
     * Базовый URL REST-API оркестратора (для регистрации воркера). Пустая
     * строка — берётся из `ORCHESTRATOR_HTTP_URL`, иначе выводится из
     * wsServerUrl (scheme http, порт 9090).
     */
    orchHttpUrl: string
    /**
     * Готов ли воркер принимать чанки (пауза/готовность). При `false` воркер не
     * запрашивает новые чанки (текущий/отложенный завершаются штатно).
     */
    enabled: boolean
    /** Предпочитаемые hash-mode (задел — учитываться будут позже). */
    preferredHashModes: number[]
    /** Нежелательные hash-mode (задел). */
    unwantedHashModes: number[]
    /** Настройки запуска hashcat. */
    hashcat: WorkerHashcatConfig
    /** Расписание работы: в рабочие часы воркер принимает чанки, вне — не запрашивает. */
    schedule: WorkerScheduleConfig
}

/** Дефолтный день недели: «не работает» (from === to). */
export function createDefaultScheduleDay(): WorkerScheduleDayConfig {
    return { from: "00:00", to: "00:00" }
}

/** Дефолтный массив расписания — 7 дней, все нерабочие (0=Пн … 6=Вс). */
export function createDefaultScheduleDays(): WorkerScheduleDayConfig[] {
    return [
        createDefaultScheduleDay(),
        createDefaultScheduleDay(),
        createDefaultScheduleDay(),
        createDefaultScheduleDay(),
        createDefaultScheduleDay(),
        createDefaultScheduleDay(),
        createDefaultScheduleDay(),
    ]
}

/**
 * Дефолтная конфигурация: пустой `wsServerUrl` (env/дефолт), готова, GPU не
 * принуждаем (авто), расписание выключено (работает всегда).
 */
export function createDefaultWorkerConfig(): WorkerConfig {
    return {
        version: WORKER_CONFIG_VERSION,
        wsServerUrl: "",
        // Пустые → регистрация при старте (сервер выдаст workerId + apiKey).
        workerId: "",
        apiKey: "",
        orchHttpUrl: "",
        enabled: true,
        preferredHashModes: [],
        unwantedHashModes: [],
        hashcat: {
            // Пусто = hashcat сам выбирает устройства (совместимо с CPU-образами Docker).
            deviceTypes: [],
            // Пусто = использовать ВСЕ доступные устройства (авто, без `-d`).
            deviceIds: [],
            workloadProfile: null,
            force: false,
            extraArgs: [],
        },
        schedule: {
            enabled: false,
            days: createDefaultScheduleDays(),
        },
    }
}

/** Глубокое слияние patch поверх base для частичных обновлений настроек. */
export function deepMerge<T>(base: T, patch: unknown): T {
    if (patch === null || patch === undefined) return base
    if (typeof base !== "object" || base === null) {
        return (patch as T) ?? base
    }
    if (Array.isArray(base)) {
        // Массивы заменяются целиком.
        return Array.isArray(patch) ? (patch as unknown as T) : base
    }
    if (Array.isArray(patch)) {
        return patch as unknown as T
    }
    if (typeof patch === "object") {
        const src = patch as Record<string, unknown>
        const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
        for (const key of Object.keys(src)) {
            const baseVal = (base as Record<string, unknown>)[key]
            const patchVal = src[key]
            if (patchVal === undefined) continue
            out[key] = deepMerge(baseVal, patchVal)
        }
        return out as T
    }
    return base
}

/** Результат нормализации/валидации конфигурации. */
export type SanitizeResult =
    | { ok: true; value: WorkerConfig }
    | { ok: false; error: string }

function isNumberArray(v: unknown): v is number[] {
    return (
        Array.isArray(v) &&
        v.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 0)
    )
}

function isStringArray(v: unknown): v is string[] {
    return Array.isArray(v) && v.every((x) => typeof x === "string")
}
/**
 * Нормализует и валидирует произвольный объект в полную конфигурацию воркера.
 * Отсутствующие поля заполняются дефолтами, некорректные типы приводят к ошибке
 * (не к молчаливому сбросу). Используется и при чтении файла, и при обновлении
 * через веб-интерфейс.
 */
export function sanitizeWorkerConfig(raw: unknown): SanitizeResult {
    if (raw === null || typeof raw !== "object") {
        return { ok: false, error: "Конфигурация должна быть JSON-объектом" }
    }
    const r = raw as Record<string, unknown>
    const out = createDefaultWorkerConfig()

    if (r.version !== undefined) {
        if (
            typeof r.version !== "number" ||
            !Number.isInteger(r.version) ||
            r.version < 0
        ) {
            return { ok: false, error: "Поле version должно быть неотрицательным целым" }
        }
        out.version = r.version
    }

    if (r.wsServerUrl !== undefined) {
        if (typeof r.wsServerUrl !== "string") {
            return { ok: false, error: "Поле wsServerUrl должно быть строкой" }
        }
        out.wsServerUrl = r.wsServerUrl.trim()
    }

    if (r.workerId !== undefined) {
        if (typeof r.workerId !== "string") {
            return { ok: false, error: "Поле workerId должно быть строкой" }
        }
        out.workerId = r.workerId.trim()
    }

    if (r.apiKey !== undefined) {
        if (typeof r.apiKey !== "string") {
            return { ok: false, error: "Поле apiKey должно быть строкой" }
        }
        out.apiKey = r.apiKey.trim()
    }

    if (r.orchHttpUrl !== undefined) {
        if (typeof r.orchHttpUrl !== "string") {
            return { ok: false, error: "Поле orchHttpUrl должно быть строкой" }
        }
        out.orchHttpUrl = r.orchHttpUrl.trim()
    }

    if (r.enabled !== undefined) {
        if (typeof r.enabled !== "boolean") {
            return { ok: false, error: "Поле enabled должно быть boolean" }
        }
        out.enabled = r.enabled
    }

    if (r.preferredHashModes !== undefined) {
        if (!isNumberArray(r.preferredHashModes)) {
            return {
                ok: false,
                error: "preferredHashModes должен быть массивом неотрицательных целых",
            }
        }
        out.preferredHashModes = r.preferredHashModes
    }

    if (r.unwantedHashModes !== undefined) {
        if (!isNumberArray(r.unwantedHashModes)) {
            return {
                ok: false,
                error: "unwantedHashModes должен быть массивом неотрицательных целых",
            }
        }
        out.unwantedHashModes = r.unwantedHashModes
    }
    try {
        return { ok: true, value: mergeHashcatAndSchedule(out, r) }
    } catch (err) {
        return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        }
    }
}
/** Дополнить конфигурацию валидацией блоков hashcat и schedule. */
function mergeHashcatAndSchedule(out: WorkerConfig, r: Record<string, unknown>): WorkerConfig {
    // ── hashcat ──────────────────────────────────────────────────────────────
    const hcRaw = r.hashcat
    if (hcRaw !== undefined) {
        if (hcRaw === null || typeof hcRaw !== "object") {
            throw new TypeError("Поле hashcat должно быть объектом")
        }
        const hc = hcRaw as Record<string, unknown>

        if (hc.deviceTypes !== undefined) {
            if (
                !Array.isArray(hc.deviceTypes) ||
                hc.deviceTypes.some((x) => !Number.isInteger(x) || (x as number) < 1 || (x as number) > 4)
            ) {
                throw new TypeError(
                    "hashcat.deviceTypes должен быть массивом чисел 1..4 (1=CPU, 2=GPU, 3=FPGA, 4=DSP)",
                )
            }
            out.hashcat.deviceTypes = [...new Set(hc.deviceTypes as number[])]
        }

        if (hc.deviceIds !== undefined) {
            // ID устройств hashcat начинаются с 1 (см. `hashcat -I`). Пустой
            // массив — «все устройства» (авто), поэтому он допустим.
            if (
                !Array.isArray(hc.deviceIds) ||
                hc.deviceIds.some(
                    (x) => !Number.isInteger(x) || (x as number) < 1,
                )
            ) {
                throw new TypeError(
                    "hashcat.deviceIds должен быть массивом положительных целых (ID из `hashcat -I`)",
                )
            }
            out.hashcat.deviceIds = [
                ...new Set((hc.deviceIds as number[]).slice().sort((a, b) => a - b)),
            ]
        }

        if (hc.workloadProfile !== undefined) {
            const wl = hc.workloadProfile
            if (wl !== null && (typeof wl !== "number" || !Number.isInteger(wl) || wl < 1 || wl > 4)) {
                throw new TypeError(
                    "hashcat.workloadProfile должен быть null или целым 1..4",
                )
            }
            out.hashcat.workloadProfile = wl as number | null
        }

        if (hc.force !== undefined) {
            if (typeof hc.force !== "boolean") {
                throw new TypeError("hashcat.force должно быть boolean")
            }
            out.hashcat.force = hc.force
        }

        if (hc.extraArgs !== undefined) {
            if (!isStringArray(hc.extraArgs)) {
                throw new TypeError("hashcat.extraArgs должен быть массивом строк")
            }
            out.hashcat.extraArgs = hc.extraArgs
        }
    }

    // ── schedule ─────────────────────────────────────────────────────────────
    const schRaw = r.schedule
    if (schRaw !== undefined) {
        if (schRaw === null || typeof schRaw !== "object") {
            throw new TypeError("Поле schedule должно быть объектом")
        }
        const sch = schRaw as Record<string, unknown>
        if (sch.enabled !== undefined) {
            if (typeof sch.enabled !== "boolean") {
                throw new TypeError("schedule.enabled должно быть boolean")
            }
            out.schedule.enabled = sch.enabled
        }
        if (sch.days !== undefined) {
            out.schedule.days = sanitizeScheduleDays(sch.days)
        }
    }

    return out
}

/** Формат времени расписания: "HH:MM" (00:00..23:59) или "24:00" (только конец окна). */
const SCHEDULE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/

/**
 * Нормализует и валидирует массив `schedule.days` — ровно 7 записей по дням
 * недели (0=Пн … 6=Вс), каждая вида `{from, to}` в формате "HH:MM".
 */
function sanitizeScheduleDays(v: unknown): WorkerScheduleDayConfig[] {
    if (!Array.isArray(v) || v.length !== 7) {
        throw new TypeError(
            "schedule.days должен быть массивом ровно из 7 записей (0=Пн … 6=Вс)",
        )
    }
    return v.map((entry, i) => {
        if (entry === null || typeof entry !== "object") {
            throw new TypeError(`schedule.days[${i}] должен быть объектом {from, to}`)
        }
        const e = entry as Record<string, unknown>
        if (typeof e.from !== "string" || !SCHEDULE_TIME_RE.test(e.from)) {
            throw new TypeError(`schedule.days[${i}].from должно быть "HH:MM" (получил: ${String(e.from)})`)
        }
        if (typeof e.to !== "string" || !SCHEDULE_TIME_RE.test(e.to)) {
            throw new TypeError(`schedule.days[${i}].to должно быть "HH:MM" (получил: ${String(e.to)})`)
        }
        return { from: e.from, to: e.to }
    })
}