// client/local_test_smoke.test.ts
//
// Смокер ЛОКАЛЬНОЙ проверки конфигурации hashcat на воркере (кнопка «Проверить
// конфигурацию»): раньше тест шёл через оркестратор (test_chunk_request →
// микро-задача test_* → неоплаченный compute без rate-limit = DOS-поверхность).
// Теперь тест полностью локальный: HashcatLocalTestRunner делает
//   1) `hashcat -m <mode> -a 3 <mask> --keyspace` (валидация mode+маски),
//   2) мини-прогон ~1000 итераций с `--session test-local-<uuid>`,
//      `--potfile-disable --restore-disable --force` и `-D` из конфигурации.
//
// Проверки идут на ФЕЙКОВОМ hashcat (bash-скрипт во временной папке): реальный
// GPU/hashcat для смокера не нужен. Сценарии:
//   L1. Дефолты/нормализация параметров и разбор статуса (скорость/multiplier).
//   L2. Понятные тексты ошибок (режим/маска/битый хеш/нет hashcat).
//   L3. Успешный тест: ok + keyspace + скорость; аргументы запуска (сессия,
//       potfile/restore disable, --force, --limit, -D).
//   L4. Найденный пароль в мини-прогоне — ok с паролем в сообщении.
//   L5. Ошибка несуществующего режима/маски/хеша — kind=config (degraded НЕ
//       выставляется на клиенте); ошибка GPU — kind=gpu.
//
// Запуск: bun run client/local_test_smoke.test.ts

import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
    HashcatLocalTestRunner,
    describeLocalTestError,
    normalizeLocalTestParams,
    parseLastLocalStatus,
} from "./adapters/driven/hashcat/HashcatLocalTestRunner";

let failures = 0;
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
    if (!cond) failures++;
};

// ── Фейковый hashcat: отдельный скрипт на каждый сценарий ──────────────────
// ВАЖНО: Bun.spawn наследует снимок окружения ПРОЦЕССА на старте, а не
// позднейшие правки process.env, поэтому сценарий «зашивается» в сам скрипт
// (а не передаётся переменной окружения).
const dir = mkdtempSync(join(tmpdir(), "hc-local-test-"));
const argsLog = join(dir, "args.log");

function makeFakeHashcat(scenario: string): string {
    const file = join(dir, `fake-${scenario}.sh`);
    const script = `#!/usr/bin/env bash
echo "$@" >> "${argsLog}"
SCENARIO="${scenario}"
case "$SCENARIO" in
  ok)
    if [[ "$*" == *"--keyspace"* ]]; then echo 1000; exit 0; fi
    echo '{"status":5,"progress":[0,1000],"devices":[{"speed":500000,"temp":50}]}'
    echo '{"status":5,"progress":[1000,1000],"devices":[{"speed":600000,"temp":51}]}'
    exit 1
    ;;
  found)
    if [[ "$*" == *"--keyspace"* ]]; then echo 1000; exit 0; fi
    echo "5d41402abc4b2a76b9719d911017c592:123"
    exit 0
    ;;
  badmode)
    echo "Invalid -m (hash type) value specified." >&2
    exit 255
    ;;
  badmask)
    echo "Syntax error in mask: ?z" >&2
    exit 255
    ;;
  badhash)
    if [[ "$*" == *"--keyspace"* ]]; then echo 1000; exit 0; fi
    echo "Token length exception" >&2
    exit 255
    ;;
  gpu)
    if [[ "$*" == *"--keyspace"* ]]; then echo 1000; exit 0; fi
    echo "No devices found/left" >&2
    exit 255
    ;;
esac
exit 0
`;
    writeFileSync(file, script);
    chmodSync(file, 0o755);
    return file;
}

const runners = new Map<string, HashcatLocalTestRunner>();
const runnerFor = (scenario: string): HashcatLocalTestRunner => {
    let r = runners.get(scenario);
    if (!r) {
        const bin = makeFakeHashcat(scenario);
        r = new HashcatLocalTestRunner(() => bin);
        runners.set(scenario, r);
    }
    return r;
};

const hashcatConfig = {
    deviceTypes: [1],
    deviceIds: [2, 3],
    workloadProfile: 2,
    force: false,
    extraArgs: [],
};

/** Аргументы последнего запуска hashcat (attack — второй вызов после keyspace). */
function lastAttackArgs(): string {
    const lines = readFileSync(argsLog, "utf8").trim().split("\n");
    return lines[lines.length - 1] ?? "";
}

// ── L1. Дефолты + разбор статуса ───────────────────────────────────────────
const defaults = normalizeLocalTestParams({});
check("L1.1 дефолт hashmode = 0 (MD5)", defaults.hashType === 0);
check(
    "L1.2 дефолт hash = MD5(hello)",
    defaults.hashValue === "5d41402abc4b2a76b9719d911017c592",
);
check("L1.3 дефолт маска = ?d?d?d", defaults.mask === "?d?d?d");
check("L1.4 дефолт размер = 1000 итераций", defaults.size === 1000);
const custom = normalizeLocalTestParams({
    hashType: 1400,
    hashValue: " abc ",
    mask: " ?a?a ",
    size: 5000,
});
check(
    "L1.5 кастомные параметры сохраняются (trim)",
    custom.hashType === 1400 &&
        custom.hashValue === "abc" &&
        custom.mask === "?a?a" &&
        custom.size === 5000,
);
check(
    "L1.6 размер прогона ограничен 100000 итераций",
    normalizeLocalTestParams({ size: 10_000_000 }).size === 100_000,
);
const parsed = parseLastLocalStatus(
    '{"status":5,"progress":[0,1000],"devices":[{"speed":100}]}\n' +
        '{"status":5,"progress":[1000,1000],"devices":[{"speed":600000}]}',
    1000,
);
check(
    "L1.7 разбор последнего статуса: скорость последнего отчёта",
    parsed?.hcSpeed === 600000,
    `hcSpeed=${parsed?.hcSpeed}`,
);
check("L1.8 разбор статуса: multiplier = end/limit", parsed?.multiplier === 1);
const parsedMulti = parseLastLocalStatus(
    '{"status":5,"progress":[0,1000000],"devices":[{"speed":500000}]}',
    1000,
);
check(
    "L1.9 разбор статуса: multiplier учитывает AVX (1000)",
    parsedMulti?.multiplier === 1000,
    `multiplier=${parsedMulti?.multiplier}`,
);

// ── L2. Понятные тексты ошибок ─────────────────────────────────────────────
check(
    "L2.1 несуществующий режим → понятный текст",
    describeLocalTestError(
        12345,
        "?d",
        new Error("Invalid -m (hash type) value specified."),
    ).includes("Hash-mode 12345 не существует"),
);
check(
    "L2.2 битая маска → понятный текст",
    describeLocalTestError(
        0,
        "?z",
        new Error("Failed. Exit code: 255. Stderr: Syntax error in mask: ?z"),
    ).includes("Некорректная маска"),
);
check(
    "L2.3 отсутствие бинаря → понятный текст",
    describeLocalTestError(0, "?d", new Error("Executable not found in $PATH")).includes(
        "hashcat не найден",
    ),
);
check(
    "L2.4 «Already an instance» → понятный текст",
    describeLocalTestError(
        0,
        "?d",
        new Error("Already an instance 'hashcat' running on pid 42"),
    ).includes("уже работает другой экземпляр hashcat"),
);

// ── L3. Успешный локальный тест ────────────────────────────────────────────
const okOutcome = await runnerFor("ok").run({}, hashcatConfig);
check("L3.1 тест ok", okOutcome.ok && okOutcome.kind === "ok", okOutcome.message);
check("L3.2 keyspace из --keyspace", okOutcome.keyspace === 1000);
check("L3.3 скорость мини-прогона разобрана", okOutcome.hcSpeed === 600000);
check("L3.4 iterRate = hcSpeed / multiplier", okOutcome.iterRate === 600000);
check(
    "L3.5 сообщение содержит скорость и «не найден»",
    okOutcome.message.includes("скорость") &&
        okOutcome.message.includes("не найден"),
    okOutcome.message,
);
const attackArgs = lastAttackArgs();
check(
    "L3.6 мини-прогон ограничен 1000 итераций (--limit)",
    attackArgs.includes("--limit 1000"),
    attackArgs,
);
check(
    "L3.7 уникальная сессия test-local-<uuid>",
    /--session test-local-[0-9a-f-]{36}/.test(attackArgs),
    attackArgs,
);
check(
    "L3.8 --potfile-disable --restore-disable --force",
    attackArgs.includes("--potfile-disable") &&
        attackArgs.includes("--restore-disable") &&
        attackArgs.includes("--force"),
    attackArgs,
);
check(
    "L3.9 deviceTypes из конфигурации (-D 1) и -w 2",
    attackArgs.includes("-D 1") && attackArgs.includes("-w 2"),
    attackArgs,
);
check(
    "L3.9.1 deviceIds из конфигурации (-d 2,3) — выбор конкретных устройств",
    attackArgs.includes("-d 2,3"),
    attackArgs,
);
check(
    "L3.10 дефолтные параметры ушли в hashcat (MD5/hello/?d?d?d)",
    attackArgs.includes("-m 0") &&
        attackArgs.includes("5d41402abc4b2a76b9719d911017c592") &&
        attackArgs.includes("?d?d?d"),
    attackArgs,
);

// ── L4. Найденный пароль в мини-прогоне ────────────────────────────────────
const foundOutcome = await runnerFor("found").run({ size: 1000 }, hashcatConfig);
check(
    "L4.1 находка → ok с паролем в сообщении",
    foundOutcome.ok && foundOutcome.message.includes("пароль найден: 123"),
    foundOutcome.message,
);

// ── L5. Классификация ошибок ───────────────────────────────────────────────
const badMode = await runnerFor("badmode").run({ hashType: 12345 }, hashcatConfig);
check(
    "L5.1 несуществующий режим → config-ошибка (не GPU)",
    !badMode.ok &&
        badMode.kind === "config" &&
        badMode.message.includes("Hash-mode 12345 не существует"),
    badMode.message,
);

const badMask = await runnerFor("badmask").run({ mask: "?z" }, hashcatConfig);
check(
    "L5.2 битая маска → config-ошибка",
    !badMask.ok &&
        badMask.kind === "config" &&
        badMask.message.includes("Некорректная маска"),
    badMask.message,
);

const badHash = await runnerFor("badhash").run({ hashType: 0 }, hashcatConfig);
check(
    "L5.3 битый хеш ловится на мини-прогоне → config-ошибка с keyspace",
    !badHash.ok &&
        badHash.kind === "config" &&
        badHash.keyspace === 1000 &&
        badHash.message.includes("Ошибка конфигурации hashcat"),
    badHash.message,
);

const gpuError = await runnerFor("gpu").run({}, hashcatConfig);
check(
    "L5.4 сбой GPU/инстанса → kind=gpu",
    !gpuError.ok && gpuError.kind === "gpu" && gpuError.message.includes("GPU"),
    gpuError.message,
);

// ── Итог ───────────────────────────────────────────────────────────────────
console.log(failures === 0 ? "\nALL LOCAL TEST CHECKS PASSED" : `\nFAILURES: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
