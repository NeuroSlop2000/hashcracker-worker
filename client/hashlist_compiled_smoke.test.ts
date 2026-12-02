// client/hashlist_compiled_smoke.test.ts
//
// ── РЕГРЕСС: СКАЧИВАНИЕ СПИСКА ХЕШЕЙ В СОБРАННОМ БИНАРЕ ──
//
// Баг, который закрывает этот смокер (реальный инцидент на task 5):
//   `for await (const chunk of response.body)` в Bun 1.3.x идёт через
//   `ReadableStreamAsyncIterator` и ПЕРИОДИЧЕСКИ падает с
//   `TypeError: undefined is not a function`. В воркере ошибка ретраилась
//   (4 попытки) и чанк уходил в permanent abandoned → задача 0/100.
//
// Что проверяем:
//   C1. Реальный Bun.serve со СТРИМИНГОВЫМ text/plain: HashListCache.get()
//       скачивает файл, число непустых строк == hashCount.
//   C2. Кодировка: BOM, CRLF, пустые строки, последняя строка БЕЗ перевода.
//   C3. Атомарность: финальный файл есть, `*.tmp-*` не осталось.
//   C4. HOSTILE-поток: у тела есть `getReader()`, но `[Symbol.asyncIterator]`
//       бросает ровно `undefined is not a function` (как баг Bun). Код ОБЯЗАН
//       читать через getReader() и не возвращаться к `for await`.
//   C5. Тот же сценарий (C1–C4) прогоняется на СОБРАННОМ бинаре
//       (`bun build --compile`) — в отчёте печатаются команда и вывод.
//
// Запуск: bun run client/hashlist_compiled_smoke.test.ts
// GPU/hashcat не нужны: только HTTP-стрим, файлы и компиляция Bun.

import {
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
} from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { HashListCache } from "./adapters/driven/hashlist/HashListCache"

/** Дочерний режим: запускаемся как скомпилированный бинарь и печатаем итог. */
const COMPILED_CHILD = process.env.HASHLIST_COMPILED_CHILD === "1"

const LINES = 100
const EXPECTED = Array.from({ length: LINES }, (_, i) => `hash${i}`)
const EXPECTED_TEXT = EXPECTED.join("\n") + "\n"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

/**
 * Тело ответа с «грязной» кодировкой:
 *  • BOM в начале;
 *  • CRLF между строками;
 *  • пустая строка в середине;
 *  • последняя строка БЕЗ завершающего перевода.
 * Непустых строк ровно LINES.
 */
function dirtyBody(): string {
    const head = EXPECTED.slice(0, -1)
    const last = EXPECTED[EXPECTED.length - 1]
    return "\uFEFF" + head.join("\r\n") + "\r\n\r\n" + last
}

let taskSeq = 0
const nextTaskId = (prefix: string) =>
    `${prefix}-${process.pid}-${Date.now()}-${taskSeq++}`

/** Локальный сервер: отдаёт dirtyBody() кусками по `chunkSize` байт. */
function startStreamingServer(chunkSize = 7) {
    const bytes = new TextEncoder().encode(dirtyBody())
    const server = Bun.serve({
        port: 0,
        fetch(req) {
            const url = new URL(req.url)
            if (!/^\/api\/v1\/tasks\/[^/]+\/hashes$/.test(url.pathname)) {
                return new Response("not found", { status: 404 })
            }
            let offset = 0
            const stream = new ReadableStream<Uint8Array>({
                async pull(controller) {
                    if (offset >= bytes.length) {
                        controller.close()
                        return
                    }
                    controller.enqueue(bytes.slice(offset, offset + chunkSize))
                    offset += chunkSize
                    // Даём клиенту шанс получить НЕСКОЛЬКО чанков, а не один
                    // слитый буфер (проверяем границы строк/UTF-8).
                    await Bun.sleep(0)
                },
            })
            return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/plain; charset=utf-8" },
            })
        },
    })
    return { server, url: `http://127.0.0.1:${server.port}` }
}

/**
 * HOSTILE-ответ: `getReader()` работает, а `[Symbol.asyncIterator]` бросает
 * точную ошибку бага Bun. Если код вернётся к `for await` — тест упадёт.
 */
function hostileResponse(): Response {
    const bytes = new TextEncoder().encode(EXPECTED_TEXT)
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes.slice(0, 11))
            controller.enqueue(bytes.slice(11))
            controller.close()
        },
    })
    Object.defineProperty(stream, Symbol.asyncIterator, {
        value() {
            throw new TypeError("undefined is not a function")
        },
    })
    return {
        ok: true,
        status: 200,
        body: stream,
        text: async () => "",
    } as unknown as Response
}

interface ScenarioResult {
    ok: boolean
    compiled: boolean
    lines: number
    tmpLeftovers: number
    contentOk: boolean
    hostileOk: boolean
    detail: string
}

/** Полный сценарий C1–C4 (используется и в dev, и в скомпилированном child). */
async function runScenario(): Promise<ScenarioResult> {
    const dir = mkdtempSync(join(tmpdir(), "hc-hashlist-compiled-"))
    const { server, url } = startStreamingServer(7)
    const cache = new HashListCache({
        dataDir: dir,
        httpUrl: url,
        apiKey: "wk_smoke",
        maxRetries: 0,
        retryBaseDelayMs: 1,
    })
    try {
        const taskId = nextTaskId("stream")
        const path = await cache.get(taskId, LINES)
        const content = existsSync(path) ? readFileSync(path, "utf8") : ""
        const contentOk = content === EXPECTED_TEXT
        const lines = content.split("\n").filter((l) => l.length > 0).length
        const tmpLeftovers = readdirSync(cache.directory).filter((n) =>
            n.includes(".tmp-"),
        ).length

        // C4: hostile-поток без asyncIterator.
        const hostileCache = new HashListCache({
            dataDir: dir,
            httpUrl: "http://hostile.invalid",
            apiKey: "wk_smoke",
            maxRetries: 0,
            fetchImpl: async () => hostileResponse(),
        })
        let hostileOk = false
        try {
            const hostilePath = await hostileCache.get(
                nextTaskId("hostile"),
                LINES,
            )
            hostileOk =
                existsSync(hostilePath) &&
                readFileSync(hostilePath, "utf8") === EXPECTED_TEXT
        } catch (err) {
            hostileOk = false
            console.log(
                "HOSTILE FAIL:",
                err instanceof Error ? err.message : String(err),
                err instanceof Error && err.cause instanceof Error
                    ? `cause=${err.cause.message}`
                    : "",
            )
        }
        hostileCache.stop()

        const compiled =
            typeof Bun.main === "string" && Bun.main.startsWith("/$bunfs")
        return {
            ok: contentOk && lines === LINES && tmpLeftovers === 0 && hostileOk,
            compiled,
            lines,
            tmpLeftovers,
            contentOk,
            hostileOk,
            detail: `path=${path} content=${contentOk} lines=${lines} tmp=${tmpLeftovers}`,
        }
    } finally {
        cache.stop()
        server.stop(true)
    }
}

// ── Дочерний режим (скомпилированный бинарь): только сценарий + JSON ──
if (COMPILED_CHILD) {
    try {
        const result = await runScenario()
        console.log(`COMPILED_SCENARIO ${JSON.stringify(result)}`)
        process.exit(result.ok ? 0 : 1)
    } catch (err) {
        console.log(
            `COMPILED_SCENARIO ${JSON.stringify({
                ok: false,
                error:
                    err instanceof Error
                        ? `${err.message}\n${err.stack}`
                        : String(err),
            })}`,
        )
        process.exit(1)
    }
}

// ── Основной режим: in-process + сборка и запуск скомпилированного бинаря ──

const direct = await runScenario()
check("C1/C2/C3/C4 dev-сценарий", direct.ok, direct.detail)
check(
    "C1 число непустых строк == hashCount",
    direct.lines === LINES,
    `lines=${direct.lines}`,
)
check("C2 BOM/CRLF/последняя строка без перевода", direct.contentOk)
check(
    "C3 нет *.tmp-* после атомарного rename",
    direct.tmpLeftovers === 0,
    `tmp=${direct.tmpLeftovers}`,
)
check(
    "C4 hostile-поток (asyncIterator бросает) прочитан через getReader",
    direct.hostileOk,
)
check("C5 основной процесс — dev-Bun (не compiled)", direct.compiled === false)

// C5: тот же сценарий на СОБРАННОМ бинаре.
function bunTarget(): string {
    const os =
        process.platform === "win32"
            ? "windows"
            : process.platform === "darwin"
              ? "darwin"
              : "linux"
    const arch = process.arch === "arm64" ? "arm64" : "x64"
    return `bun-${os}-${arch}`
}

const binDir = mkdtempSync(join(tmpdir(), "hc-hashlist-bin-"))
const outfile = join(
    binDir,
    process.platform === "win32" ? "smoke.exe" : "smoke",
)
const buildCmd = [
    "bun",
    "build",
    "--compile",
    `--target=${bunTarget()}`,
    `--outfile=${outfile}`,
    import.meta.path,
]
console.log(`\nCOMPILED BUILD CMD: ${buildCmd.join(" ")}`)
const build = Bun.spawnSync({ cmd: buildCmd, stdout: "pipe", stderr: "pipe" })
const buildOut = `${build.stdout.toString()}${build.stderr.toString()}`.trim()
console.log(`COMPILED BUILD OUTPUT:\n${buildOut}`)
check(
    "C5 сборочный бинарь создан",
    build.exitCode === 0 && existsSync(outfile),
    `exit=${build.exitCode}`,
)

let compiledResult: ScenarioResult | null = null
if (build.exitCode === 0 && existsSync(outfile)) {
    const runCmd = [outfile]
    console.log(
        `\nCOMPILED RUN CMD: HASHLIST_COMPILED_CHILD=1 ${runCmd.join(" ")}`,
    )
    const run = Bun.spawnSync({
        cmd: runCmd,
        env: { ...process.env, HASHLIST_COMPILED_CHILD: "1" },
        stdout: "pipe",
        stderr: "pipe",
    })
    const runOut = `${run.stdout.toString()}${run.stderr.toString()}`.trim()
    console.log(`COMPILED RUN OUTPUT:\n${runOut}`)
    const line = runOut
        .split("\n")
        .find((l) => l.startsWith("COMPILED_SCENARIO "))
    if (line) {
        try {
            compiledResult = JSON.parse(line.slice("COMPILED_SCENARIO ".length))
        } catch {}
    }
    check(
        "C5 compiled-child exit code 0",
        run.exitCode === 0,
        `exit=${run.exitCode}`,
    )
}
check("C5 compiled-child отчитался", compiledResult !== null)
check("C5 compiled-child действительно compiled", compiledResult?.compiled === true)
check(
    "C5 compiled-child: строки/атомарность/hostile",
    compiledResult?.ok === true &&
        compiledResult.lines === LINES &&
        compiledResult.tmpLeftovers === 0 &&
        compiledResult.contentOk === true &&
        compiledResult.hostileOk === true,
    compiledResult ? JSON.stringify(compiledResult) : "no result",
)

try {
    rmSync(binDir, { recursive: true, force: true })
} catch {}

console.log(failures === 0 ? "\nALL OK" : `\nFAILURES: ${failures}`)
process.exit(failures === 0 ? 0 : 1)

