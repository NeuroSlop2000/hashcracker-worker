// client/hashlist_cache_smoke.test.ts
//
// Смокер HashListCache (hashfile-режим воркера):
//   H1. Скачивание списка по taskId: URL, worker X-API-Key, text/plain.
//   H2. Атомарная запись: финальный файл появляется только целиком, tmp нет.
//   H3. Повторное использование: второй чанк той же задачи не качает снова.
//   H4. Число строк != hashCount → файл не принимается (понятная ошибка).
//   H5. TTL-очистка: старые файлы и СТАРЫЕ осиротевшие tmp удаляются; свежий
//       tmp (моложе HASHLIST_TMP_MIN_AGE_MS) не трогается.
//   H6. HTTP 403/500 ретраятся с backoff; после исчерпания — понятная ошибка.
//
// Запуск: bun run client/hashlist_cache_smoke.test.ts
// GPU/hashcat не нужны: только fetch-мок и файлы.

import {
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    utimesSync,
    writeFileSync,
} from "fs"
import { tmpdir } from "os"
import { join } from "path"
import {
    DEFAULT_HASHLIST_MAX_ATTEMPTS,
    DEFAULT_HASHLIST_TMP_MIN_AGE_MS,
    HashListCache,
    HashListError,
    resolveHashListMaxAttempts,
    resolveHashListTmpMinAgeMs,
    resolveHashListTtlMs,
} from "./adapters/driven/hashlist/HashListCache"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

const dir = mkdtempSync(join(tmpdir(), "hc-hashlist-"))
const TTL = 60_000

/** fetch-мок: отдаёт text/plain-тело, считает вызовы и запоминает заголовки. */
function mockFetch(body: string | (() => { status: number; body?: string })) {
    const calls: { url: string; init?: RequestInit }[] = []
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init })
        const result = typeof body === "function" ? body() : { status: 200, body }
        if (result.status !== 200) {
            return new Response(result.body ?? `status ${result.status}`, {
                status: result.status,
            })
        }
        return new Response(result.body ?? "", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
        })
    }) as unknown as typeof fetch
    return { impl, calls }
}

function makeCache(fetchImpl: typeof fetch, extra: { ttlMs?: number; maxRetries?: number } = {}) {
    return new HashListCache({
        dataDir: dir,
        httpUrl: "http://orchestrator:9090/",
        apiKey: "wk_test",
        fetchImpl,
        ttlMs: extra.ttlMs ?? TTL,
        maxRetries: extra.maxRetries ?? 1,
        retryBaseDelayMs: 1,
    })
}

// ── H1/H2: скачивание + атомарная запись ──
{
    const { impl, calls } = mockFetch("aaa\nbbb\nccc\n")
    const cache = makeCache(impl)
    const path = await cache.get("task-1", 3)
    check("H1 файл создан по taskId", existsSync(path) && path.endsWith("task-1.txt"))
    check(
        "H1 содержимое = 3 строки",
        readFileSync(path, "utf8") === "aaa\nbbb\nccc\n",
        JSON.stringify(readFileSync(path, "utf8")),
    )
    check("H1 один HTTP-вызов", calls.length === 1, `calls=${calls.length}`)
    check(
        "H1 URL /api/v1/tasks/task-1/hashes",
        calls[0].url === "http://orchestrator:9090/api/v1/tasks/task-1/hashes",
        calls[0].url,
    )
    const headers = (calls[0].init?.headers ?? {}) as Record<string, string>
    check("H1 worker X-API-Key передан", headers["x-api-key"] === "wk_test")
    const leftovers = readdirSync(join(dir, "hashes")).filter((n) => n.includes(".tmp-"))
    check("H2 нет tmp-файлов после rename", leftovers.length === 0, leftovers.join(","))

    // ── H3: повторное использование ──
    const again = await cache.get("task-1", 3)
    check("H3 путь тот же", again === path)
    check("H3 повторного скачивания нет", calls.length === 1, `calls=${calls.length}`)
    cache.stop()
}

// ── H4: число строк не совпало ──
{
    const { impl, calls } = mockFetch("aaa\nbbb\n")
    const cache = makeCache(impl, { maxRetries: 1 })
    let error: unknown
    try {
        await cache.get("task-mismatch", 3)
    } catch (err) {
        error = err
    }
    check("H4 брошена HashListError", error instanceof HashListError)
    check(
        "H4 сообщение про hashCount",
        error instanceof Error && error.message.includes("hashCount=3"),
        error instanceof Error ? error.message : String(error),
    )
    // Несовпадение hashCount — permanent: повтор бесполезен, попытка одна.
    check(
        "H4 класс ошибки permanent",
        error instanceof HashListError && error.errorClass === "permanent",
    )
    check("H4 без ретраев (одна попытка)", calls.length === 1, `calls=${calls.length}`)
    check(
        "H4 финального файла нет",
        !existsSync(cache.filePath("task-mismatch")),
    )
    cache.stop()
}

// ── H5: TTL-очистка ──
{
    const { impl } = mockFetch("aaa\n")
    const cache = makeCache(impl, { ttlMs: 1000 })
    const path = await cache.get("task-ttl", 1)
    const freshRemoved = cache.cleanupExpired(Date.now(), 1000)
    check("H5 свежий файл не удаляется", freshRemoved === 0 && existsSync(path))

    // СВЕЖИЙ tmp (идёт запись) НЕ удаляется: моложе HASHLIST_TMP_MIN_AGE_MS.
    const tmpPath = join(cache.directory, "task-ttl.txt.tmp-orphan")
    writeFileSync(tmpPath, "partial")
    const removedFreshTmp = cache.cleanupExpired(Date.now(), 1000)
    check(
        "H5 свежий tmp не удаляется",
        removedFreshTmp === 0 && existsSync(tmpPath),
        `removed=${removedFreshTmp}`,
    )

    // Осиротевший (СТАРЫЙ) tmp от прерванного скачивания удаляется.
    const old = new Date(Date.now() - 5 * 60_000)
    utimesSync(tmpPath, old, old)
    const removedOldTmp = cache.cleanupExpired(Date.now(), 1000)
    check(
        "H5 старый осиротевший tmp удалён",
        removedOldTmp === 1 && !existsSync(tmpPath),
        `removed=${removedOldTmp}`,
    )

    // Старый файл: сдвигаем «сейчас» вперёд за TTL.
    // (каталог общий с другими кейсами: проверяем именно свой файл)
    const removedOld = cache.cleanupExpired(Date.now() + 5000, 1000)
    check("H5 старый файл удалён по TTL", removedOld >= 1 && !existsSync(path), `removed=${removedOld}`)
    cache.stop()
}

// ── H6: 403/500 → ретрай и понятная ошибка ──
{
    let attempt = 0
    const { impl, calls } = mockFetch(() => {
        attempt++
        // Первый ответ 403, второй — успех.
        return attempt === 1
            ? { status: 403, body: "Forbidden: worker has no chunk" }
            : { status: 200, body: "aaa\n" }
    })
    const cache = makeCache(impl, { maxRetries: 2 })
    const path = await cache.get("task-retry", 1)
    check("H6 403 повторён и затем успех", existsSync(path) && calls.length === 2, `calls=${calls.length}`)
    cache.stop()
}

{
    const { impl, calls } = mockFetch(() => ({ status: 500, body: "boom" }))
    const cache = makeCache(impl, { maxRetries: 2 })
    let error: unknown
    try {
        await cache.get("task-500", 2)
    } catch (err) {
        error = err
    }
    check("H6 500 → HashListError после всех попыток", error instanceof HashListError)
    check("H6 число попыток = 3", calls.length === 3, `calls=${calls.length}`)
    check(
        "H6 сообщение содержит HTTP 500 и taskId",
        error instanceof Error &&
            error.message.includes("HTTP 500") &&
            error.message.includes("task-500"),
        error instanceof Error ? error.message : String(error),
    )
    cache.stop()
}

// ── env TTL / попытки / возраст tmp ──
check("ENV HASHLIST_TTL_MS: дефолт 1 час", resolveHashListTtlMs(undefined) === 3_600_000)
check("ENV HASHLIST_TTL_MS: значение", resolveHashListTtlMs("5000") === 5000)
check("ENV HASHLIST_TTL_MS: мусор → дефолт", resolveHashListTtlMs("abc") === 3_600_000)
check(
    "ENV HASHLIST_MAX_ATTEMPTS: дефолт 6",
    resolveHashListMaxAttempts(undefined) === 6 &&
        DEFAULT_HASHLIST_MAX_ATTEMPTS === 6,
)
check("ENV HASHLIST_MAX_ATTEMPTS: значение", resolveHashListMaxAttempts("9") === 9)
check(
    "ENV HASHLIST_MAX_ATTEMPTS: мусор/0 → дефолт",
    resolveHashListMaxAttempts("x") === 6 && resolveHashListMaxAttempts("0") === 6,
)
check(
    "ENV HASHLIST_TMP_MIN_AGE_MS: дефолт 60000",
    resolveHashListTmpMinAgeMs(undefined) === 60_000 &&
        DEFAULT_HASHLIST_TMP_MIN_AGE_MS === 60_000,
)
check("ENV HASHLIST_TMP_MIN_AGE_MS: значение", resolveHashListTmpMinAgeMs("500") === 500)
check("ENV HASHLIST_TMP_MIN_AGE_MS: 0 разрешён", resolveHashListTmpMinAgeMs("0") === 0)
check(
    "ENV HASHLIST_TMP_MIN_AGE_MS: мусор → дефолт",
    resolveHashListTmpMinAgeMs("abc") === 60_000,
)

console.log(failures === 0 ? "\nALL OK" : `\nFAILURES: ${failures}`)
process.exit(failures === 0 ? 0 : 1)

