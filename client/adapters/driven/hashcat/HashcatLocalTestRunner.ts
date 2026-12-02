// client/adapters/driven/hashcat/HashcatLocalTestRunner.ts
//
// ЛОКАЛЬНАЯ проверка конфигурации hashcat на самом воркере (кнопка «Проверить
// конфигурацию» в локальном веб-интерфейсе → сообщение `run_test_chunk`).
//
// Раньше тест шёл через оркестратор: воркер слал `test_chunk_request`, сервер
// создавал микро-задачу `test_*` + чанк, и тест занимал вычислительный ресурс
// пула без оплаты и без rate-limit (лишняя нагрузка + DOS-поверхность). Теперь
// тест НЕ обращается к серверу вообще — hashcat запускается здесь же на воркере.
//
// Два шага (оба — локальный `hashcat`, без сервера):
//   1) ВАЛИДАЦИЯ hashmode + маски: `hashcat -m <mode> -a 3 <mask> --keyspace`
//      (тот же вызов, что у серверного `HashcatKeyspaceCalculator`): отсекает
//      несуществующий режим («Invalid -m …», «cannot open shared object file»)
//      и битую маску («Syntax error in mask») до реального прогона;
//   2) МИНИ-ПРОГОН: маленький keyspace (~1000 итераций) той же атакой по маске
//      (`--limit`), чтобы hashcat реально запустился на выбранных устройствах и
//      мы увидели скорость. Дефолты — MD5("hello") и маска `?d?d?d`: пароль
//      «hello» в цифровую маску НЕ входит, поэтому штатный результат прогона —
//      «пароль не найден», т.е. проверяется именно ЗАПУСК, а не совпадение
//      mode↔хеш (см. ту же честную формулировку в UI).
//
// Запуск идёт с УНИКАЛЬНОЙ сессией `test-local-<uuid>` (hashcat держит pidfile
// «<session>.pid» и не стартует вторым экземпляром с ТОЙ ЖЕ сессией —
// «Already an instance»). Поэтому локальный тест не конфликтует ни с перебором
// чанка, ни с серверными `--keyspace`/PoR на одном хосте (у них свои сессии).
// `--potfile-disable --restore-disable` — тест детерминирован и не оставляет
// следов; `--force` — диагностический прогон не должен падать на некритичных
// предупреждениях. Типы устройств (`-D`) берутся из конфигурации воркера.

import { workerLogger } from "../../../../shared/logger";
import type { WorkerHashcatConfig } from "../../../../shared/workerConfig";
import { resolveHashcatBinary } from "./hashcatLocator";

/** Параметры локального теста (всё необязательно — подставляются дефолты). */
export interface LocalTestParams {
    /** Hash-mode hashcat (0 = MD5). */
    hashType?: number;
    /** Значение хеша; по умолчанию MD5("hello"). */
    hashValue?: string;
    /** Маска атаки (`-a 3`); по умолчанию `?d?d?d`. */
    mask?: string;
    /** Размер мини-прогона в ИТЕРАЦИЯХ keyspace (по умолчанию 1000). */
    size?: number;
}

/** Классификация исхода: ok / ошибка конфигурации / ошибка GPU / прочее. */
export type LocalTestKind = "ok" | "config" | "gpu" | "error";

/** Итог локального теста (кладётся в `WebUiTestRun` веб-интерфейса). */
export interface LocalTestOutcome {
    ok: boolean;
    kind: LocalTestKind;
    /** Человекочитаемое сообщение для UI (успех — с keyspace/скоростью). */
    message: string;
    /** Полное время теста (валидация + мини-прогон), мс. */
    elapsedMs: number;
    /** Keyspace по маске (итерации) — результат шага валидации. */
    keyspace?: number;
    /** Мгновенная скорость hashcat в РЕАЛЬНЫХ КАНДИДАТАХ/с (devices[0].speed). */
    hcSpeed?: number;
    /** Итераций/с = hcSpeed / multiplier (та же единица, что supply/ETA). */
    iterRate?: number;
}

/** Hash-mode по умолчанию: MD5 (0). */
const DEFAULT_HASH_TYPE = 0;
/** MD5("hello") — пароль НЕ входит в цифровую маску (штатно «не найден»). */
const DEFAULT_HASH_VALUE = "5d41402abc4b2a76b9719d911017c592";
/** Маска по умолчанию: 3 цифры = 1000 итераций keyspace. */
const DEFAULT_MASK = "?d?d?d";
/** Размер мини-прогона по умолчанию — маленький keyspace (~1000 итераций). */
const DEFAULT_SIZE = 1_000;
/** Верхняя граница размера прогона: тест не должен занимать воркер надолго. */
const MAX_SIZE = 100_000;
/** Таймаут `--keyspace` (как у серверного калькулятора). */
const KEYSPACE_TIMEOUT_MS = 30_000;
/** Таймаут мини-прогона: 1000 итераций считаются мгновенно, запас — на init. */
const RUN_TIMEOUT_MS = 60_000;

/**
 * Признаки ошибки КОНФИГУРАЦИИ/ВХОДНЫХ ДАННЫХ в выводе hashcat (список
 * синхронизирован с `BunHashcatRunner.HASHCAT_CONFIG_ERROR_MARKERS`): hashcat
 * отдаёт exit code 255 и для usage/input-ошибок, и для сбоя GPU/инстанса.
 */
const HASHCAT_CONFIG_ERROR_MARKERS = [
    "No hashes loaded",
    "Token length exception",
    "Syntax error in mask",
    "Separator unmatched",
    "Signature unmatched",
    "Invalid hash",
    "Invalid argument specified",
    "unrecognized option",
    "Unknown option",
    "Unknown hash-mode",
    "No matching hash-mode",
    "Invalid -m (hash type) value",
    "does not exist in the official repository",
    "cannot open shared object file",
];

/** Ограничить диагностику в сообщении UI (вывод hashcat бывает длинным). */
function tail(text: string, limit = 500): string {
    const trimmed = text.trim();
    return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`;
}

/** true — в выводе hashcat есть признак ошибки конфигурации/входных данных. */
function hasConfigErrorMarker(output: string): boolean {
    return HASHCAT_CONFIG_ERROR_MARKERS.some((marker) => output.includes(marker));
}

/**
 * Понятная причина, почему локальный hashcat не принял hash-mode/маску (или не
 * запустился). Формулировки — для оператора воркера (не сервера).
 */
export function describeLocalTestError(
    hashType: number,
    mask: string,
    err: unknown,
): string {
    const raw = err instanceof Error ? err.message : String(err);

    if (/Already an instance/i.test(raw)) {
        return `На этом хосте уже работает другой экземпляр hashcat (${tail(raw)}). Повторите тест через несколько секунд.`;
    }
    if (
        /Invalid -m \(hash type\)|does not exist in the official repository|cannot open shared object file/i.test(
            raw,
        )
    ) {
        return `Hash-mode ${hashType} не существует или не поддерживается этим hashcat. Проверьте номер режима.`;
    }
    if (/Syntax error in mask/i.test(raw)) {
        return `Некорректная маска «${mask}»: hashcat сообщает Syntax error in mask.`;
    }
    if (
        /ENOENT|Executable not found|command not found|executable not found|No such file/i.test(
            raw,
        )
    ) {
        return "hashcat не найден на этом воркере (проверьте установку, HASHCAT_BIN и PATH).";
    }
    return `Проверка конфигурации не выполнена (hash-mode ${hashType}, маска «${mask}»): ${tail(raw)}`;
}

/** Нормализованные параметры прогона (после подстановки дефолтов). */
export interface NormalizedLocalTestParams {
    hashType: number;
    hashValue: string;
    mask: string;
    size: number;
}

/** Подставить дефолты для незаданных параметров и ограничить размер прогона. */
export function normalizeLocalTestParams(
    params: LocalTestParams,
): NormalizedLocalTestParams {
    const hashType =
        typeof params.hashType === "number" && Number.isInteger(params.hashType)
            ? params.hashType
            : DEFAULT_HASH_TYPE;
    const hashValue = (params.hashValue ?? "").trim() || DEFAULT_HASH_VALUE;
    const mask = (params.mask ?? "").trim() || DEFAULT_MASK;
    const requested =
        typeof params.size === "number" &&
        Number.isInteger(params.size) &&
        params.size > 0
            ? params.size
            : DEFAULT_SIZE;
    // Тест обязан оставаться коротким: даже если UI пришлёт большой size,
    // прогон ограничиваем MAX_SIZE итераций.
    const size = Math.min(requested, MAX_SIZE);
    return { hashType, hashValue, mask, size };
}

/** Разобранный статус hashcat (--status-json). */
export interface ParsedLocalStatus {
    /** Мгновенная скорость в реальных кандидатах/с. */
    hcSpeed: number;
    /** Хешей за 1 итерацию (AVX); ≥ 1. */
    multiplier: number;
}

/** Разобрать последний статус-отчёт из вывода hashcat (stdout+stderr). */
export function parseLastLocalStatus(
    output: string,
    size: number,
): ParsedLocalStatus | null {
    let result: ParsedLocalStatus | null = null;
    for (const line of output.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
            const parsed = JSON.parse(trimmed) as {
                status?: unknown;
                progress?: unknown;
                devices?: Array<{ speed?: unknown }>;
            };
            if (typeof parsed.status !== "number" || !Array.isArray(parsed.progress)) {
                continue;
            }
            const end = Number(parsed.progress[1]);
            const speed = Number(parsed.devices?.[0]?.speed ?? 0);
            // multiplier: во сколько раз счётчик прогресса hashcat больше
            // позиции keyspace (skip=0, поэтому end/size). Детерминирован —
            // как в BunHashcatRunner (приоритет progress[1]).
            const multiplier =
                end > 0 && size > 0 ? Math.max(1, Math.round(end / size)) : 1;
            result = {
                hcSpeed: Number.isFinite(speed) ? speed : 0,
                multiplier,
            };
        } catch {
            // Не JSON-статус — пропускаем.
        }
    }
    return result;
}

/**
 * Локальный тест конфигурации hashcat на воркере. Не зависит от оркестратора:
 * ни задач, ни чанков, ни депозитов не создаёт.
 */
export class HashcatLocalTestRunner {
    constructor(private readonly hashcatBin: () => string = resolveHashcatBinary) {}

    /**
     * Выполнить проверку: валидация mode+маски (`--keyspace`), затем мини-прогон
     * (~1000 итераций). Никогда не бросает — любой сбой возвращается как
     * `ok:false` с понятным сообщением (UI покажет его в `testRun`).
     */
    async run(
        params: LocalTestParams,
        hashcat: WorkerHashcatConfig,
    ): Promise<LocalTestOutcome> {
        const started = Date.now();
        const normalized = normalizeLocalTestParams(params);
        const { hashType, mask, size } = normalized;

        workerLogger.info(
            `[TEST] Локальная проверка конфигурации: hashmode=${hashType}, mask=${mask}, limit=${size} (итераций)`,
        );

        // ── Шаг 1. Валидация hash-mode + маски локальным hashcat --keyspace ──
        let keyspace: number;
        try {
            keyspace = await this.calculateKeyspace(hashType, mask);
        } catch (err) {
            const message = describeLocalTestError(hashType, mask, err);
            workerLogger.warn(`[TEST] Локальный тест отклонён: ${message}`);
            return {
                ok: false,
                kind: "config",
                message,
                elapsedMs: Date.now() - started,
            };
        }

        // ── Шаг 2. Мини-прогон: hashcat действительно запускается ──────────
        try {
            return await this.runMiniAttack(normalized, keyspace, hashcat, started);
        } catch (err) {
            const message = describeLocalTestError(hashType, mask, err);
            workerLogger.warn(`[TEST] Ошибка мини-прогона: ${message}`);
            const raw = err instanceof Error ? err.message : String(err);
            return {
                ok: false,
                kind: hasConfigErrorMarker(raw) ? "config" : "gpu",
                message,
                elapsedMs: Date.now() - started,
                keyspace,
            };
        }
    }

    /** `hashcat -m <mode> -a 3 <mask> --keyspace` с уникальной сессией. */
    private async calculateKeyspace(hashType: number, mask: string): Promise<number> {
        const args = [
            "-m",
            hashType.toString(),
            "-a",
            "3",
            mask,
            "--keyspace",
            "--session",
            `test-local-keyspace-${crypto.randomUUID().slice(0, 8)}`,
            "--potfile-disable",
            "--restore-disable",
        ];
        const { exitCode, stdout, stderr, timedOut } = await this.spawnHashcat(
            args,
            KEYSPACE_TIMEOUT_MS,
        );
        if (timedOut) {
            throw new Error(`Таймаут расчёта keyspace (${KEYSPACE_TIMEOUT_MS} мс).`);
        }
        if (exitCode !== 0) {
            throw new Error(
                `Failed to calculate keyspace. Exit code: ${exitCode}. Stderr: ${stderr.trim()}`,
            );
        }
        const parsed = parseInt(stdout.trim(), 10);
        if (Number.isNaN(parsed)) {
            throw new Error(
                `Failed to parse keyspace output. Got: "${stdout.trim()}". Stderr: ${stderr.trim()}`,
            );
        }
        return parsed;
    }

    /** Маленький реальный прогон (`--limit size`) с разбором скорости. */
    private async runMiniAttack(
        params: NormalizedLocalTestParams,
        keyspace: number,
        hashcat: WorkerHashcatConfig,
        started: number,
    ): Promise<LocalTestOutcome> {
        const { hashType, hashValue, mask, size } = params;
        const args = [
            "-m",
            hashType.toString(),
            "-a",
            "3",
            hashValue,
            mask,
            "--skip",
            "0",
            "--limit",
            size.toString(),
            "--status",
            "--status-json",
            "--status-timer",
            "1",
            // Потfile/restore отключены: тест ничего не оставляет и не зависит
            // от находок воркера. --force — диагностика не падает на некритичных
            // предупреждениях (например, отсутствии OpenCL-драйвера в контейнере).
            "--potfile-disable",
            "--restore-disable",
            "--force",
            // УНИКАЛЬНАЯ сессия: свой pidfile → не конфликтует с перебором чанка
            // и серверными keyspace/PoR-запусками на том же хосте.
            "--session",
            `test-local-${crypto.randomUUID()}`,
            "--quiet",
            ...(hashcat.deviceTypes.length > 0
                ? ["-D", hashcat.deviceTypes.join(",")]
                : []),
            // Конкретные устройства (`-d`, ID из `hashcat -I`). Пусто — все.
            ...(hashcat.deviceIds.length > 0
                ? ["-d", hashcat.deviceIds.join(",")]
                : []),
            ...(hashcat.workloadProfile !== null
                ? ["-w", hashcat.workloadProfile.toString()]
                : []),
            ...hashcat.extraArgs,
        ];

        workerLogger.info(`[TEST] [HASHCAT] Spawning: ${args.join(" ")}`);
        const { exitCode, stdout, stderr, timedOut } = await this.spawnHashcat(
            args,
            RUN_TIMEOUT_MS,
        );
        const diagnostics = `${stdout}\n${stderr}`;
        const elapsedMs = Date.now() - started;

        if (timedOut) {
            return {
                ok: false,
                kind: "gpu",
                message: `Мини-прогон hashcat не завершился за ${RUN_TIMEOUT_MS} мс (процесс остановлен).`,
                elapsedMs,
                keyspace,
            };
        }

        // Найденный пароль (potfile-строка «хеш:пароль»; hex или bcrypt-стиль).
        let password: string | undefined;
        for (const line of diagnostics.split("\n")) {
            const match = line.trim().match(/^([a-f0-9]+|\$[^:]+):(.+)$/);
            if (match) password = match[2];
        }

        if (exitCode === 255 || exitCode >= 2) {
            const configError = hasConfigErrorMarker(diagnostics);
            const detail = tail(diagnostics) || "вывод hashcat пуст";
            workerLogger.warn(
                `[TEST] hashcat завершился с кодом ${exitCode} (${configError ? "конфигурация" : "GPU/инстанс"}): ${detail}`,
            );
            return {
                ok: false,
                kind: configError ? "config" : "gpu",
                message: configError
                    ? `Ошибка конфигурации hashcat (exit code ${exitCode}): ${detail}`
                    : `Ошибка GPU/инстанса hashcat (exit code ${exitCode}): ${detail}`,
                elapsedMs,
                keyspace,
            };
        }

        // exit 0 — завершено, exit 1 — keyspace исчерпан (пароль не найден).
        const status = parseLastLocalStatus(diagnostics, size);
        const hcSpeed = status?.hcSpeed;
        const iterRate =
            status && status.hcSpeed > 0
                ? Math.round(status.hcSpeed / status.multiplier)
                : undefined;
        const speedText =
            iterRate !== undefined && iterRate > 0
                ? `, скорость ${iterRate} итер/с (${Math.round(hcSpeed ?? 0)} H/s)`
                : "";

        const message = password
            ? `hashcat отработал без ошибок — пароль найден: ${password} (keyspace ${keyspace} итераций${speedText})`
            : `hashcat отработал без ошибок: конфигурация запускается; пароль в тестовом диапазоне не найден (keyspace ${keyspace} итераций${speedText})`;

        workerLogger.info(`[TEST] Локальный тест успешен: ${message}`);
        return {
            ok: true,
            kind: "ok",
            message,
            elapsedMs,
            keyspace,
            hcSpeed,
            iterRate,
        };
    }

    /**
     * Запустить hashcat и собрать вывод с таймаутом. Не бросает на ненулевом
     * exit-коде — классификация делается вызывающим по коду/выводу.
     */
    private async spawnHashcat(
        args: string[],
        timeoutMs: number,
    ): Promise<{
        exitCode: number;
        stdout: string;
        stderr: string;
        timedOut: boolean;
    }> {
        const bin = this.hashcatBin();
        const proc = Bun.spawn([bin, ...args], {
            stdout: "pipe",
            stderr: "pipe",
            stdin: "pipe",
        });
        // hashcat не ждёт stdin в этих режимах — закрываем его сразу.
        if (proc.stdin && typeof proc.stdin === "object" && "end" in proc.stdin) {
            (proc.stdin as { end: () => void }).end();
        }

        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            try {
                proc.kill();
            } catch {
                // Процесс уже завершился — это не ошибка.
            }
        }, timeoutMs);

        try {
            const [stdout, stderr] = await Promise.all([
                new Response(proc.stdout).text(),
                new Response(proc.stderr).text(),
            ]);
            const exitCode = await proc.exited;
            return { exitCode, stdout, stderr, timedOut };
        } finally {
            clearTimeout(timer);
        }
    }
}

