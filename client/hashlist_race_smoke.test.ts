// client/hashlist_race_smoke.test.ts
//
// ── РЕГРЕСС: ГОНКИ КЭША СПИСКОВ ХЕШЕЙ (ENOENT при open(tmpPath)) ──
//
// Прод-инцидент (batch 100 хешей, keyspace 1 000 000): фоновый cleanupExpired
// (таймер каждые 1–60 с) удалял ЛЮБОЙ файл с `.tmp-` в имени — включая tmp
// АКТИВНОЙ загрузки. Затем `open(tmpPath, "w")` падал с ENOENT (каталог мог быть
// удалён извне), ошибка классифицировалась как permanent → все чанки ABANDONED.
//
// Проверяем:
//   R1. cleanupExpired НЕ удаляет СВЕЖИЙ tmp (моложе HASHLIST_TMP_MIN_AGE_MS).
//   R2. cleanupExpired НЕ удаляет tmp/финальный файл задачи, которая СЕЙЧАС
//       качается (inflight), даже если tmp «старый» и min-age = 0.
//   R3. Удалённый извне каталог кэша пересоздаётся перед open() — загрузка
//       проходит без ENOENT.
//   R4. remove() во время активного скачивания не ломает загрузку (никакого
//       ENOENT), удаление откладывается до конца.
//   R5. Повторный get() берёт кэш БЕЗ сети (один HTTP-запрос на задачу).
//   R6. Сам каталог кэша cleanupExpired НИКОГДА не удаляет.
//
// Запуск: bun run client/hashlist_race_smoke.test.ts
// GPU/hashcat не нужны: только управляемый HTTP-стрим и файлы.

import {
    existsSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { HashListCache } from "./adapters/driven/hashlist/HashListCache"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Дождаться условия (активная запись tmp, появление файла и т.п.). */
async function waitFor(
    label: string,
    cond: () => boolean,
    timeoutMs = 3000,
): Promise<boolean> {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
        if (cond()) return true
        await sleep(5)
    }
    console.log(`WAIT TIMEOUT: ${label}`)
    return false
}

/**
 * Управляемый стрим: отдаёт первый кусок сразу, затем ЖДЁТ `release()`.
 * Пока стрим не закрыт, HashListCache держит tmp-файл открытым (inflight).
 */
function gatedBody(first: string, rest: string) {
    const enc = new TextEncoder()
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
        releaseGate = () => resolve()
    })
    let sentFirst = false
    const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (!sentFirst) {
                sentFirst = true
                controller.enqueue(enc.encode(first))
                return
            }
            await gate
            if (rest.length > 0) controller.enqueue(enc.encode(rest))
            controller.close()
        },
    })
    return {
        response: new Response(stream, {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
        }),
        release: () => releaseGate(),
    }
}

/** Сколько tmp-файлов сейчас в каталоге кэша. */
function tmpFiles(cache: HashListCache): string[] {
    try {
        return readdirSync(cache.directory).filter((n) => n.includes(".tmp-"))
    } catch {
        return []
    }
}

const dir = mkdtempSync(join(tmpdir(), "hc-hashlist-race-"))

// ── R1/R2/R4: свежий tmp, inflight и remove() во время скачивания ──
{
    let calls = 0
    const body = gatedBody("aaa\n", "bbb\n")
    const cache = new HashListCache({
        dataDir: dir,
        httpUrl: "http://orchestrator:9090",
        apiKey: "wk_race",
        maxRetries: 0,
        retryBaseDelayMs: 1,
        fetchImpl: async () => {
            calls++
            return body.response
        },
        // min-age = 0: проверяем именно защиту inflight, а не возраст.
        tmpMinAgeMs: 0,
    })

    const pending = cache.get("task-race-1", 2)
    const tmpAppeared = await waitFor(
        "R1 tmp активной загрузки появился",
        () => tmpFiles(cache).length > 0,
    )
    check("R1 tmp активной загрузки создан", tmpAppeared)

    const tmpPath = join(cache.directory, tmpFiles(cache)[0] ?? "missing")
    // Делаем tmp «старым»: если бы защита inflight не работала, он был бы удалён.
    const old = new Date(Date.now() - 10 * 60_000)
    try {
        utimesSync(tmpPath, old, old)
    } catch {}

    const removed = cache.cleanupExpired(Date.now(), 60_000)
    check(
        "R1/R2 cleanupExpired не удаляет tmp активной загрузки",
        removed === 0 && existsSync(tmpPath),
        `removed=${removed}`,
    )
    check("R6 каталог кэша существует", existsSync(cache.directory))

    // R4: удаление во время скачивания — откладывается, загрузка не падает.
    let removeThrew: unknown = null
    try {
        cache.remove("task-race-1")
    } catch (err) {
        removeThrew = err
    }
    check("R4 remove() во время скачивания не бросает", removeThrew === null)
    check("R4 tmp на месте после remove()", existsSync(tmpPath))

    body.release()
    let path = ""
    let downloadError: unknown = null
    try {
        path = await pending
    } catch (err) {
        downloadError = err
    }
    check(
        "R4 загрузка завершилась без ENOENT",
        downloadError === null &&
            !(downloadError instanceof Error && downloadError.message.includes("ENOENT")),
        downloadError instanceof Error ? downloadError.message : "",
    )
    check("R4 tmp-файлов после rename не осталось", tmpFiles(cache).length === 0)
    check("R4 HTTP-запрос был один", calls === 1, `calls=${calls}`)
    // Отложенное удаление выполняется ПОСЛЕ успешной загрузки.
    check(
        "R4 отложенное удаление сработало после загрузки",
        path.length > 0 && !existsSync(path),
        `path=${path}`,
    )
    cache.stop()
}

// ── R1 (положительный контроль): СТАРЫЙ осиротевший tmp удаляется ──
{
    const cache = new HashListCache({
        dataDir: dir,
        httpUrl: "http://orchestrator:9090",
        apiKey: "wk_race",
        fetchImpl: async () => new Response("x\n", { status: 200 }),
    })
    const orphan = join(cache.directory, "task-orphan.txt.tmp-999-1-0")
    writeFileSync(orphan, "partial")
    const old = new Date(Date.now() - 10 * 60_000)
    utimesSync(orphan, old, old)
    const removed = cache.cleanupExpired(Date.now(), 60_000)
    check(
        "R1 старый осиротевший tmp удалён",
        removed === 1 && !existsSync(orphan),
        `removed=${removed}`,
    )
    cache.stop()
}


// ── R3: каталог удалён извне → пересоздаётся перед open ──
{
    let calls = 0
    const cache = new HashListCache({
        dataDir: dir,
        httpUrl: "http://orchestrator:9090",
        apiKey: "wk_race",
        maxRetries: 0,
        retryBaseDelayMs: 1,
        fetchImpl: async () => {
            calls++
            return new Response("zzz\n", { status: 200 })
        },
    })
    rmSync(cache.directory, { recursive: true, force: true })
    check("R3 каталог удалён перед загрузкой", !existsSync(cache.directory))

    let error: unknown = null
    let path = ""
    try {
        path = await cache.get("task-race-dir", 1)
    } catch (err) {
        error = err
    }
    check(
        "R3 загрузка после удаления каталога прошла (ENOENT нет)",
        error === null && existsSync(path),
        error instanceof Error ? error.message : "",
    )
    check("R3 каталог пересоздан", existsSync(cache.directory))
    check("R3 один HTTP-запрос", calls === 1, `calls=${calls}`)
    cache.stop()
}

// ── R5: повторный get() — из кэша, без сети ──
{
    let calls = 0
    const cache = new HashListCache({
        dataDir: dir,
        httpUrl: "http://orchestrator:9090",
        apiKey: "wk_race",
        maxRetries: 0,
        fetchImpl: async () => {
            calls++
            return new Response("one\ntwo\n", { status: 200 })
        },
    })
    const first = await cache.get("task-race-cache", 2)
    const second = await cache.get("task-race-cache", 2)
    check("R5 повторный get() — тот же файл", first === second)
    check("R5 повторный get() не ходит в сеть", calls === 1, `calls=${calls}`)
    cache.stop()
}

// ── R6: каталог не удаляется даже «полной» очисткой ──
{
    const cache = new HashListCache({
        dataDir: dir,
        httpUrl: "http://orchestrator:9090",
        apiKey: "wk_race",
        fetchImpl: async () => new Response("q\n", { status: 200 }),
    })
    cache.cleanupExpired(Date.now() + 10 * 60_000, 1)
    check("R6 cleanupExpired не удаляет каталог", existsSync(cache.directory))
    cache.stop()
}

console.log(failures === 0 ? "\nALL OK" : `\nFAILURES: ${failures}`)
process.exit(failures === 0 ? 0 : 1)

