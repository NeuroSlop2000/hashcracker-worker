// client/potfile_store_smoke.test.ts
//
// Смокер локального потфайла воркера (LocalPotfileStore): это «капитал
// владельца», поэтому проверяем не только API, но и продовые свойства:
//   P1. put/get/has/all/size + дедупликация hash+hash_mode + формат hash:password.
//   P2. Переживание рестарта (данные читаются новым экземпляром с того же пути).
//   P3. Битый/частично записанный JSON → `<name>.corrupt-<ts>` + пустой старт.
//   P4. Батчевая запись: debounce по времени и немедленный flush по порогу.
//   P5. compact(): нормализация ключей и удаление дублей/невалидных записей.
//   P6. Лимит POTFILE_MAX_ENTRIES: warn, новые записи не принимаются, без падения.
//   P7. Выгрузка hashcat-текста: exportToFile + ENV-триггер POTFILE_EXPORT_PATH.
//   P8. close() гарантированно сбрасывает накопленный батч.
//
// Запуск: bun run client/potfile_store_smoke.test.ts

import {
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
    DEFAULT_POTFILE_FLUSH_INTERVAL_MS,
    DEFAULT_POTFILE_FLUSH_THRESHOLD,
    LocalPotfileStore,
    resolveFlushIntervalMs,
    resolveFlushThreshold,
    resolveMaxEntries,
} from "./adapters/driven/potfile/RocksDbPotfileStore";
import { PotfileEntry } from "../shared/potfile";

let failures = 0;
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
    if (!cond) failures++;
};

const dir = mkdtempSync(join(tmpdir(), "hc-potfile-store-"));
const dbPath = (name: string) => join(dir, name);

/** Тестовая запись потфайла (подпись/автор не важны для хранилища). */
function entry(
    hash: string,
    password: string,
    hashMode = 0,
    foundBy = "worker-a",
): PotfileEntry {
    return {
        hash,
        password,
        hash_mode: hashMode,
        found_by: foundBy,
        signature: `sig-${hashMode}-${hash}`,
        royalty_percent: 10,
    };
}

/** Записи, реально лежащие в JSON-файле (для проверки debounce/атомарности). */
function diskEntries(path: string): Record<string, PotfileEntry> {
    return JSON.parse(readFileSync(path, "utf8")).entries as Record<
        string,
        PotfileEntry
    >;
}

// ── P1. Базовый API и дедупликация ─────────────────────────────────────────
const p1 = dbPath("p1.json");
const s1 = new LocalPotfileStore(p1, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
check("P1 put новой записи → true", (await s1.put(entry("aaa", "pw-a"))) === true);
check(
    "P1 повторный put того же hash+mode → false (дедуп)",
    (await s1.put(entry("aaa", "other-pw"))) === false,
);
check(
    "P1 put того же hash в другом mode → true",
    (await s1.put(entry("aaa", "pw-a-1400", 1400))) === true,
);
check("P1 has/get", (await s1.has("aaa", 0)) === true);
check(
    "P1 get возвращает первую (каноническую) запись",
    (await s1.get("aaa", 0))?.password === "pw-a",
);
check(
    "P1 all/size",
    (await s1.size()) === 2 && (await s1.all()).length === 2,
);
check(
    "P1 формат hashcat-текста hash:password НЕ изменён",
    (await s1.exportHashcatText()) === "aaa:pw-a\naaa:pw-a-1400\n",
);
check(
    "P1 пустой hash не сохраняется",
    (await s1.put(entry("", "no-hash"))) === false,
);
await s1.close();

// ── P2. Переживание рестарта ───────────────────────────────────────────────
const p2 = dbPath("p2.json");
const s2 = new LocalPotfileStore(p2, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
await s2.put(entry("bbb", "pw-b"));
await s2.put(entry("ccc", "pw-c", 1400));
await s2.close();
const s2b = new LocalPotfileStore(p2, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
check("P2 после рестарта записи на месте", (await s2b.size()) === 2);
check(
    "P2 после рестарта get возвращает пароль",
    (await s2b.get("bbb", 0))?.password === "pw-b",
);
check(
    "P2 после рестарта hashcat-текст полный",
    (await s2b.exportHashcatText()) === "bbb:pw-b\nccc:pw-c\n",
);
await s2b.close();

// ── P3. Битый JSON → .corrupt-<ts> + пустой старт ─────────────────────────
const p3 = dbPath("p3.json");
// Частично записанный файл (обрыв на середине JSON) — типичный результат
// аварийного завершения процесса без атомарной записи.
writeFileSync(p3, '{"version":1,"entries":{"0:aaa":', "utf8");
const s3 = new LocalPotfileStore(p3, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
check("P3 битый файл → старт с пустого", (await s3.size()) === 0);
const corruptFiles = readdirSync(dir).filter((f) =>
    f.startsWith("p3.json.corrupt-"),
);
check("P3 битый файл сохранён как .corrupt-<ts>", corruptFiles.length === 1);
check("P3 новый файл валиден и пуст", Object.keys(diskEntries(p3)).length === 0);
check("P3 можно сразу писать после восстановления", (await s3.put(entry("ddd", "pw-d"))) === true);
await s3.close();

const p3b = dbPath("p3b.json");
writeFileSync(p3b, JSON.stringify({ version: 1 }), "utf8"); // нет entries
const s3b = new LocalPotfileStore(p3b, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
check(
    "P3b валидный JSON с неверной структурой → тоже .corrupt + пустой старт",
    (await s3b.size()) === 0 &&
        readdirSync(dir).some((f) => f.startsWith("p3b.json.corrupt-")),
);
await s3b.close();

// ── P4. Батчевая запись (debounce по времени / порог по изменениям) ────────
const p4 = dbPath("p4.json");
const s4 = new LocalPotfileStore(p4, {
    flushIntervalMs: 60_000, // таймер заведомо не сработает за время теста
    flushThreshold: 10_000,
});
const flushesBefore = s4.flushCount;
for (let i = 0; i < 10; i++) {
    await s4.put(entry(`h${i}`, `p${i}`));
}
check(
    "P4 до flush в памяти 10 записей",
    (await s4.size()) === 10,
);
check(
    "P4 до flush на диске пусто (записи накоплены, а не переписаны 10 раз)",
    Object.keys(diskEntries(p4)).length === 0,
);
check(
    "P4 до flush физических записей на диск нет",
    s4.flushCount === flushesBefore,
    `flushCount=${s4.flushCount}`,
);
await s4.flushNow();
check(
    "P4 flushNow → ровно одна физическая запись",
    s4.flushCount === flushesBefore + 1,
    `flushCount=${s4.flushCount}`,
);
check(
    "P4 после flush на диске все 10 записей",
    Object.keys(diskEntries(p4)).length === 10,
);
await s4.close();

const p4b = dbPath("p4b.json");
const s4b = new LocalPotfileStore(p4b, {
    flushIntervalMs: 60_000,
    flushThreshold: 3,
});
const flushesBeforeB = s4b.flushCount;
await s4b.put(entry("x1", "1"));
await s4b.put(entry("x2", "2"));
check(
    "P4b порог не достигнут → сброса нет",
    s4b.flushCount === flushesBeforeB,
);
await s4b.put(entry("x3", "3"));
check(
    "P4b порог 3 изменения → немедленный сброс",
    s4b.flushCount === flushesBeforeB + 1,
    `flushCount=${s4b.flushCount}`,
);
check("P4b после порогового сброса на диске 3 записи", Object.keys(diskEntries(p4b)).length === 3);
await s4b.close();

// Таймер: сброс происходит сам (без ручного flush) — но не на каждый put.
const p4c = dbPath("p4c.json");
const s4c = new LocalPotfileStore(p4c, {
    flushIntervalMs: 25,
    flushThreshold: 10_000,
});
const flushesBeforeC = s4c.flushCount;
for (let i = 0; i < 5; i++) await s4c.put(entry(`t${i}`, `p${i}`));
check(
    "P4c сразу после put сброса ещё нет (накопление)",
    s4c.flushCount === flushesBeforeC,
);
// Ждём срабатывания таймера (с запасом, но без «магической» фиксированной паузы).
const deadline = Date.now() + 2_000;
while (s4c.flushCount === flushesBeforeC && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
}
check(
    "P4c таймер выполнил один сброс",
    s4c.flushCount === flushesBeforeC + 1,
    `flushCount=${s4c.flushCount}`,
);
check(
    "P4c после таймера на диске 5 записей",
    Object.keys(diskEntries(p4c)).length === 5,
);
await s4c.close();

// ── P5. compact(): нормализация ключей и удаление дублей ───────────────────
const p5 = dbPath("p5.json");
writeFileSync(
    p5,
    JSON.stringify({
        version: 1,
        entries: {
            "0:aaa": entry("aaa", "first"),
            // Некорректный/устаревший ключ: канонический ключ — 0:aaa (дубль).
            "legacy-key": entry("aaa", "second"),
            "0:bbb": entry("bbb", "b"),
            // Невалидная запись: нет hash (отбрасывается уже при загрузке).
            "0:broken": { hash: "", password: "x", hash_mode: 0 },
        },
    }),
    "utf8",
);
const s5 = new LocalPotfileStore(p5, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
check("P5 при загрузке невалидная запись отброшена", (await s5.size()) === 3);
const compactResult = await s5.compact();
check(
    "P5 compact вернул статистику",
    compactResult.before === 3 &&
        compactResult.after === 2 &&
        compactResult.removed === 1,
    JSON.stringify(compactResult),
);
check(
    "P5 compact сохранил первую (каноническую) запись",
    (await s5.get("aaa", 0))?.password === "first",
);
check(
    "P5 compact записал уплотнённое состояние на диск",
    Object.keys(diskEntries(p5)).length === 2,
);
const compactAgain = await s5.compact();
check(
    "P5 compact идемпотентен",
    compactAgain.before === 2 &&
        compactAgain.after === 2 &&
        compactAgain.removed === 0,
);
await s5.close();

// ── P6. Лимит POTFILE_MAX_ENTRIES ──────────────────────────────────────────
const p6 = dbPath("p6.json");
const s6 = new LocalPotfileStore(p6, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
    maxEntries: 2,
});
check("P6 лимит действует", s6.maxEntriesLimit === 2);
check("P6 запись 1 принята", (await s6.put(entry("one", "1"))) === true);
check("P6 запись 2 принята", (await s6.put(entry("two", "2"))) === true);
check(
    "P6 запись сверх лимита НЕ принята (и процесс не падает)",
    (await s6.put(entry("three", "3"))) === false,
);
check(
    "P6 размер не превышает лимит",
    (await s6.size()) === 2 && (await s6.has("three", 0)) === false,
);
await s6.close();

const oldMaxEntries = process.env.POTFILE_MAX_ENTRIES;
process.env.POTFILE_MAX_ENTRIES = "1";
try {
    const s6b = new LocalPotfileStore(dbPath("p6b.json"), {
        flushIntervalMs: 60_000,
        flushThreshold: 10_000,
    });
    check(
        "P6 ENV POTFILE_MAX_ENTRIES=1 действует",
        s6b.maxEntriesLimit === 1 &&
            (await s6b.put(entry("env-one", "1"))) === true &&
            (await s6b.put(entry("env-two", "2"))) === false,
    );
    await s6b.close();
} finally {
    if (oldMaxEntries === undefined) delete process.env.POTFILE_MAX_ENTRIES;
    else process.env.POTFILE_MAX_ENTRIES = oldMaxEntries;
}
check(
    "P6 resolveMaxEntries: 5 → 5, 0/мусор → без лимита",
    resolveMaxEntries("5") === 5 &&
        resolveMaxEntries("0") === null &&
        resolveMaxEntries("bad") === null,
);


// ── P7. Выгрузка/бэкап hashcat-текста ──────────────────────────────────────
const p7 = dbPath("p7.json");
const backup1 = dbPath("backup-manual.potfile");
const s7 = new LocalPotfileStore(p7, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
await s7.put(entry("ddd", "pw-d"));
const exportTarget = await s7.exportToFile(backup1);
check("P7 exportToFile возвращает путь", exportTarget === backup1);
check(
    "P7 exportToFile пишет hash:password (внешний контракт)",
    readFileSync(backup1, "utf8") === "ddd:pw-d\n",
);
check(
    "P7 exportToFile заодно сбрасывает батч на диск",
    Object.keys(diskEntries(p7)).length === 1,
);
check(
    "P7 выгрузка поверх файла хранилища отклонена (данные не затираются)",
    (await s7.exportToFile(p7)) === null &&
        Object.keys(diskEntries(p7)).length === 1,
);
await s7.close();

const oldExportPath = process.env.POTFILE_EXPORT_PATH;
const backup2 = dbPath("backup-env.potfile");
writeFileSync(backup2, "old-backup\n", "utf8");
process.env.POTFILE_EXPORT_PATH = backup2;
try {
    const s7b = new LocalPotfileStore(dbPath("p7b.json"), {
        flushIntervalMs: 60_000,
        flushThreshold: 10_000,
    });
    check(
        "P7 пустой потфайл не затирает существующий бэкап",
        readFileSync(backup2, "utf8") === "old-backup\n",
    );
    await s7b.put(entry("eee", "pw-e"));
    await s7b.flushNow();
    check(
        "P7 ENV POTFILE_EXPORT_PATH → авто-выгрузка после flush",
        existsSync(backup2) && readFileSync(backup2, "utf8") === "eee:pw-e\n",
    );
    await s7b.close();
} finally {
    if (oldExportPath === undefined) delete process.env.POTFILE_EXPORT_PATH;
    else process.env.POTFILE_EXPORT_PATH = oldExportPath;
}

// ── P8. close() гарантирует flush ──────────────────────────────────────────
const p8 = dbPath("p8.json");
const s8 = new LocalPotfileStore(p8, {
    flushIntervalMs: 60_000,
    flushThreshold: 10_000,
});
await s8.put(entry("fff", "pw-f"));
await s8.close();
check(
    "P8 close() сбрасывает накопленный батч (данные не теряются при SIGINT/SIGTERM)",
    Object.keys(diskEntries(p8)).length === 1,
);

// ── P9. ENV-парсеры интервала/порога ───────────────────────────────────────
check(
    "P9 resolveFlushIntervalMs: значение/мусор",
    resolveFlushIntervalMs("1500") === 1500 &&
        resolveFlushIntervalMs("bad") === DEFAULT_POTFILE_FLUSH_INTERVAL_MS &&
        resolveFlushIntervalMs("") === DEFAULT_POTFILE_FLUSH_INTERVAL_MS,
);
check(
    "P9 resolveFlushThreshold: значение/мусор",
    resolveFlushThreshold("25") === 25 &&
        resolveFlushThreshold("-1") === DEFAULT_POTFILE_FLUSH_THRESHOLD &&
        resolveFlushThreshold(undefined) === DEFAULT_POTFILE_FLUSH_THRESHOLD,
);

// ── Итог ───────────────────────────────────────────────────────────────────
console.log(
    failures === 0 ? "\nALL POTFILE STORE CHECKS PASSED" : `\nFAILURES: ${failures}`,
);
process.exit(failures === 0 ? 0 : 1);
