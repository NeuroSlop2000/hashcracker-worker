// client/sqlite_potfile_store_smoke.test.ts
//
// Смокер SQLite-хранилища локального потфайла (SqlitePotfileStore):
//   S1. put/get/has/all/size + дедупликация (hash_mode, hash) + hash:password.
//   S2. Переживание рестарта (данные читаются новым экземпляром).
//   S3. PRAGMA integrity_check: повреждённая БД → .corrupt-<ts> + пустой старт.
//   S4. Append-only hashcat-зеркало: файл растёт, старый префикс не меняется;
//       отсутствующий файл однократно пересобирается из БД.
//   S5. Миграция legacy JSON: импорт в одной транзакции + rename в .migrated.
//   S6. Лимит записей POTFILE_MAX_ENTRIES.
//   S7. Стриминговый exportToFile + лимит exportHashcatText.
//   S8. Производительность: 100k вставок < 3 с, точечный get < 1 мс (медиана).
//
// Запуск: bun run client/sqlite_potfile_store_smoke.test.ts

import {
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { PotfileEntry } from "../shared/potfile"
import { SqlitePotfileStore } from "./adapters/driven/potfile/SqlitePotfileStore"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

const dir = mkdtempSync(join(tmpdir(), "hc-sqlite-potfile-"))
const dbPath = (name: string) => join(dir, name)
const mirrorPath = (name: string) => join(dir, `${name}.pot`)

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
    }
}

function lineCount(path: string): number {
    if (!existsSync(path)) return 0
    const text = readFileSync(path, "utf8")
    if (!text) return 0
    return text.split("\n").filter((line) => line.length > 0).length
}

/** Fast store for tests: без таймеров и авто-экспорта. */
function open(db: string, mirror: string, extra = {}) {
    return new SqlitePotfileStore({
        dbPath: db,
        mirrorPath: mirror,
        flushIntervalMs: 60_000,
        flushThreshold: 100_000,
        exportPath: null,
        ...extra,
    })
}

// ── S1. Базовый API и дедупликация ─────────────────────────────────────────
{
    const db = dbPath("s1.db")
    const pot = mirrorPath("s1")
    const store = open(db, pot)
    check("S1 put новой записи → true", (await store.put(entry("aaa", "pw-a"))) === true)
    check(
        "S1 повторный put того же hash_mode+hash → false (дедуп)",
        (await store.put(entry("aaa", "other-pw"))) === false,
    )
    check(
        "S1 тот же hash в другом режиме → true",
        (await store.put(entry("aaa", "pw-a-1400", 1400))) === true,
    )
    check("S1 has/get", (await store.has("aaa", 0)) === true)
    check("S1 get возвращает первую запись", (await store.get("aaa", 0))?.password === "pw-a")
    check("S1 all/size", (await store.size()) === 2 && (await store.all()).length === 2)
    check(
        "S1 пустой hash не сохраняется",
        (await store.put(entry("", "no-hash"))) === false,
    )
    check(
        "S1 формат hashcat-текста hash:password",
        (await store.exportHashcatText()).split("\n").filter(Boolean).sort().join("\n") ===
            ["aaa:pw-a", "aaa:pw-a-1400"].sort().join("\n"),
    )
    await store.flush()
    check("S1 после flush зеркало содержит 2 строки", lineCount(pot) === 2)
    await store.close()
}

// ── S2. Переживание рестарта ───────────────────────────────────────────────
{
    const db = dbPath("s2.db")
    const pot = mirrorPath("s2")
    const first = open(db, pot)
    await first.put(entry("bbb", "pw-b"))
    await first.put(entry("ccc", "pw-c", 1400))
    await first.close()

    const second = open(db, pot)
    check("S2 после рестарта записи на месте", (await second.size()) === 2)
    check("S2 после рестарта get возвращает пароль", (await second.get("bbb", 0))?.password === "pw-b")
    check("S2 после рестарта зеркало не пересобиралось (те же 2 строки)", lineCount(pot) === 2)
    await second.close()
}


// ── S3. integrity_check → .corrupt + пустой старт ──────────────────────────
{
    const db = dbPath("s3.db")
    const pot = mirrorPath("s3")
    const store = open(db, pot)
    await store.put(entry("ddd", "pw-d"))
    await store.close()

    // Портим основной файл (как после обрыва питания/ручной правки).
    writeFileSync(db, "this is not a sqlite database", "utf8")
    for (const side of [`${db}-wal`, `${db}-shm`]) {
        if (existsSync(side)) unlinkSync(side)
    }

    const recovered = open(db, pot)
    check("S3 повреждённая БД → старт с пустой", (await recovered.size()) === 0)
    check(
        "S3 повреждённый файл сохранён как .corrupt-<ts>",
        readdirSync(dir).some((name) => name.startsWith("s3.db.corrupt-")),
    )
    check("S3 после восстановления можно писать", (await recovered.put(entry("eee", "pw-e"))) === true)
    await recovered.close()
}

// ── S4. Append-only hashcat-зеркало ────────────────────────────────────────
{
    const db = dbPath("s4.db")
    const pot = mirrorPath("s4")
    const store = open(db, pot)
    await store.put(entry("h1", "p1"))
    await store.flush()
    const prefix = readFileSync(pot, "utf8")
    check("S4 зеркало создано", prefix.includes("h1:p1"))

    await store.put(entry("h2", "p2"))
    await store.put(entry("h3", "p3"))
    await store.flush()
    const afterAppend = readFileSync(pot, "utf8")
    check("S4 после put файл вырос", afterAppend.length > prefix.length)
    check("S4 старый префикс НЕ изменился (append-only)", afterAppend.startsWith(prefix))
    check(
        "S4 новые строки дописаны",
        afterAppend.includes("h2:p2") && afterAppend.includes("h3:p3"),
    )

    // Рестарт: зеркало уже содержит все строки — пересборки нет, append продолжается.
    await store.close()
    const restarted = open(db, pot)
    await restarted.put(entry("h4", "p4"))
    await restarted.flush()
    const afterRestart = readFileSync(pot, "utf8")
    check("S4 после рестарта префикс сохранён", afterRestart.startsWith(afterAppend))
    check("S4 после рестарта новая строка дописана", afterRestart.includes("h4:p4"))
    await restarted.close()

    // Файла нет → однократная потоковая перестройка из БД.
    unlinkSync(pot)
    const rebuilt = open(db, pot)
    const rebuiltText = readFileSync(pot, "utf8")
    check(
        "S4 отсутствующее зеркало пересобрано из БД (4 строки)",
        lineCount(pot) === 4,
        `lines=${lineCount(pot)}`,
    )
    check(
        "S4 пересобранное зеркало содержит все записи",
        ["h1:p1", "h2:p2", "h3:p3", "h4:p4"].every((line) => rebuiltText.includes(line)),
    )
    await rebuilt.close()
}


// ── S5. Миграция legacy JSON ───────────────────────────────────────────────
{
    const db = dbPath("s5.db")
    const pot = mirrorPath("s5")
    const legacy = dbPath("s5-legacy.json")
    writeFileSync(
        legacy,
        JSON.stringify({
            version: 1,
            entries: {
                "0:legacy-a": entry("legacy-a", "pa"),
                "1400:legacy-b": entry("legacy-b", "pb", 1400),
                "broken": { hash: "", password: "x", hash_mode: 0 },
            },
        }),
        "utf8",
    )

    const store = open(db, pot, { legacyJsonPath: legacy })
    check("S5 legacy JSON импортирован", (await store.size()) === 2)
    check("S5 запись legacy доступна по ключу", (await store.get("legacy-b", 1400))?.password === "pb")
    check("S5 legacy JSON переименован в .migrated-<ts>", !existsSync(legacy))
    check(
        "S5 .migrated-файл существует",
        readdirSync(dir).some((name) => name.startsWith("s5-legacy.json.migrated-")),
    )
    await store.close()

    // Повторный запуск ничего не ломает и не дублирует.
    const again = open(db, pot, { legacyJsonPath: legacy })
    check("S5 повторный запуск не дублирует записи", (await again.size()) === 2)
    await again.close()

    // Битый legacy JSON обрабатывается как раньше: .corrupt + пустой старт.
    const brokenLegacy = dbPath("s5-broken.json")
    writeFileSync(brokenLegacy, '{"version":1,"entries":{"0:a":', "utf8")
    const broken = open(dbPath("s5b.db"), mirrorPath("s5b"), { legacyJsonPath: brokenLegacy })
    check("S5 битый legacy JSON → пустой старт", (await broken.size()) === 0)
    check(
        "S5 битый legacy JSON сохранён как .corrupt-<ts>",
        readdirSync(dir).some((name) => name.startsWith("s5-broken.json.corrupt-")),
    )
    await broken.close()
}

// ── S6. Лимит записей ──────────────────────────────────────────────────────
{
    const store = open(dbPath("s6.db"), mirrorPath("s6"), { maxEntries: 2 })
    check("S6 лимит действует", store.maxEntriesLimit === 2)
    check("S6 запись 1 принята", (await store.put(entry("one", "1"))) === true)
    check("S6 запись 2 принята", (await store.put(entry("two", "2"))) === true)
    check("S6 запись сверх лимита НЕ принята", (await store.put(entry("three", "3"))) === false)
    check("S6 размер не превышает лимит", (await store.size()) === 2 && !(await store.has("three", 0)))
    await store.close()
}

// ── S7. exportToFile (стриминг) и лимит exportHashcatText ──────────────────
{
    const store = open(dbPath("s7.db"), mirrorPath("s7"), { exportTextMaxBytes: 8 })
    await store.put(entry("hash-a", "password-a"))
    await store.flush()
    const backup = dbPath("s7-backup.pot")
    check("S7 exportToFile пишет файл", (await store.exportToFile(backup)) === backup)
    check("S7 exportToFile пишет hash:password", readFileSync(backup, "utf8").includes("hash-a:password-a"))

    let limited = false
    try {
        await store.exportHashcatText()
    } catch (err) {
        limited = err instanceof Error && err.message.includes("exportToFile")
    }
    check("S7 exportHashcatText превышает лимит → понятная ошибка", limited)
    await store.close()
}


// ── S8. Производительность ─────────────────────────────────────────────────
{
    const store = open(dbPath("s8.db"), mirrorPath("s8"), { flushThreshold: 200 })
    const total = 100_000
    const started = performance.now()
    for (let i = 0; i < total; i++) {
        await store.put(entry(`perf-${i}`, `p${i}`))
    }
    await store.flush()
    const elapsedMs = performance.now() - started
    check(
        "S8 100k вставок < 3 с",
        elapsedMs < 3_000,
        `${elapsedMs.toFixed(0)} мс`,
    )
    check("S8 все 100k записей в БД", (await store.size()) === total)

    const samples = 2_000
    const durations: number[] = []
    for (let i = 0; i < samples; i++) {
        const index = (i * 7919) % total
        const t0 = performance.now()
        const found = await store.get(`perf-${index}`, 0)
        durations.push(performance.now() - t0)
        if (!found) throw new Error(`S8 потеряна запись perf-${index}`)
    }
    durations.sort((a, b) => a - b)
    const median = durations[Math.floor(durations.length / 2)]
    check("S8 точечный get < 1 мс (медиана)", median < 1, `${(median * 1000).toFixed(1)} мкс`)
    await store.close()
}

console.log(
    failures === 0
        ? "\nALL SQLITE POTFILE STORE CHECKS PASSED"
        : `\nFAILURES: ${failures}`,
)
process.exit(failures === 0 ? 0 : 1)

