// client/webui_batch_proxy_smoke.test.ts
//
// Смокер локального HTTP-прокси воркера для веб-интерфейса:
//   W1. POST /api/v1/batch → forwardBatch получает ТЕЛО запроса и возвращает
//       ответ оркестратора как есть (201 + счётчики).
//   W2. GET /api/v1/orders/:id/results?limit&offset → прокси с параметрами,
//       ответ как есть (JSON hash:password), cache-control: no-store.
//   W3. Нет WorkerOrdersAccess → 503 с понятной ошибкой.
//   W4. Неверный метод → 405.
//   W5. Ошибка транспорта forwardBatch → 502 (воркер не падает).
//
// Запуск: bun run client/webui_batch_proxy_smoke.test.ts
// GPU/hashcat и оркестратор не нужны: фейковый WorkerOrdersAccess + Bun.serve.

import { mkdtempSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import {
    WorkerWebUiServer,
    unavailableOrdersState,
    type WorkerOrdersAccess,
} from "./adapters/driven/webui/WorkerWebUiServer"
import type {
    WebUiCreateOrderRequest,
    WebUiOrderEstimate,
    WebUiOrdersState,
    WebUiProbeRequest,
    WebUiProbeState,
} from "../shared/webUiProtocol"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

class FakeOrders implements WorkerOrdersAccess {
    forwardCalls: Request[] = []
    resultsCalls: { jobId: string; opts?: { limit?: number; offset?: number } }[] = []

    constructor(private readonly mode: "ok" | "throw" = "ok") {}

    getState(): WebUiOrdersState {
        return unavailableOrdersState("")
    }
    async login(): Promise<WebUiOrdersState> {
        return this.getState()
    }
    async register(): Promise<WebUiOrdersState> {
        return this.getState()
    }
    async logout(): Promise<WebUiOrdersState> {
        return this.getState()
    }
    async refresh(): Promise<WebUiOrdersState> {
        return this.getState()
    }
    async createOrder(_order: WebUiCreateOrderRequest): Promise<WebUiOrdersState> {
        return this.getState()
    }
    async cancelOrder(): Promise<WebUiOrdersState> {
        return this.getState()
    }
    async estimateOrder(): Promise<WebUiOrderEstimate> {
        throw new Error("not used")
    }
    async probePool(_request: WebUiProbeRequest): Promise<WebUiProbeState> {
        throw new Error("not used")
    }

    async forwardBatch(request: Request): Promise<Response> {
        this.forwardCalls.push(request)
        if (this.mode === "throw") throw new Error("orchestrator offline")
        const body = await request.arrayBuffer()
        return new Response(
            JSON.stringify({
                taskId: "42",
                hashCount: 3,
                duplicatesIgnored: 1,
                keyspacePerHash: 1000,
                price: 5,
                receivedBytes: body.byteLength,
            }),
            { status: 201, headers: { "content-type": "application/json" } },
        )
    }

    async fetchOrderResults(
        jobId: string,
        opts?: { limit?: number; offset?: number },
    ): Promise<Response> {
        this.resultsCalls.push({ jobId, opts })
        return new Response(
            JSON.stringify({
                hashCount: 3,
                foundCount: 1,
                items: ["5f4dcc3b5aa765d61d8327deb882cf99:password"],
                nextOffset: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
        )
    }
}

const uiDir = mkdtempSync(join(tmpdir(), "hc-webui-"))
writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>ui</title>")

const port = 19000 + Math.floor(Math.random() * 1000)
const fake = new FakeOrders()
const server = new WorkerWebUiServer(port, undefined, fake, undefined, undefined)
server.start(uiDir)
const base = `http://127.0.0.1:${port}`

try {
    // W1. Batch-загрузка: тело доходит до forwardBatch, ответ — как есть.
    const form = new FormData()
    form.append("file", new Blob(["hash1\nhash2\n"], { type: "text/plain" }), "list.txt")
    form.append("hashType", "0")
    form.append("mask", "?d?d")
    const batchRes = await fetch(`${base}/api/v1/batch`, { method: "POST", body: form })
    const batchBody = (await batchRes.json()) as Record<string, unknown>
    check("W1: batch → 201", batchRes.status === 201, `status=${batchRes.status}`)
    check(
        "W1: ответ оркестратора как есть",
        batchBody.taskId === "42" && batchBody.hashCount === 3 && batchBody.price === 5,
        JSON.stringify(batchBody),
    )
    check(
        "W1: тело запроса передано (не пустое)",
        Number(batchBody.receivedBytes) > 0 && fake.forwardCalls.length === 1,
        `bytes=${batchBody.receivedBytes}`,
    )

    // W2. Результаты: параметры limit/offset доходят, ответ как есть.
    const res = await fetch(`${base}/api/v1/orders/abc%2Fdef/results?limit=10&offset=5`)
    const resBody = (await res.json()) as Record<string, unknown>
    check("W2: results → 200", res.status === 200, `status=${res.status}`)
    check(
        "W2: ответ как есть (hash:password)",
        Array.isArray(resBody.items) &&
            (resBody.items as string[])[0] === "5f4dcc3b5aa765d61d8327deb882cf99:password",
        JSON.stringify(resBody),
    )
    check(
        "W2: limit/offset/jobId переданы",
        fake.resultsCalls.length === 1 &&
            fake.resultsCalls[0].jobId === "abc/def" &&
            fake.resultsCalls[0].opts?.limit === 10 &&
            fake.resultsCalls[0].opts?.offset === 5,
        JSON.stringify(fake.resultsCalls[0]),
    )
    check(
        "W2: cache-control no-store",
        res.headers.get("cache-control") === "no-store",
        String(res.headers.get("cache-control")),
    )

    // W4. Неверный метод.
    const wrongMethod = await fetch(`${base}/api/v1/batch`)
    check("W4: GET /api/v1/batch → 405", wrongMethod.status === 405, `status=${wrongMethod.status}`)

    // W5. Ошибка транспорта → 502, воркер жив.
    const throwing = new FakeOrders("throw")
    const port2 = port + 1
    const server2 = new WorkerWebUiServer(port2, undefined, throwing, undefined, undefined)
    server2.start(uiDir)
    try {
        const form2 = new FormData()
        form2.append("file", new Blob(["x\n"]), "x.txt")
        const failed = await fetch(`http://127.0.0.1:${port2}/api/v1/batch`, {
            method: "POST",
            body: form2,
        })
        const failedBody = (await failed.json()) as { error?: string }
        check("W5: ошибка транспорта → 502", failed.status === 502, `status=${failed.status}`)
        check(
            "W5: понятная ошибка",
            /оркестратор/i.test(failedBody.error ?? ""),
            failedBody.error,
        )
    } finally {
        server2.stop()
    }

    // W3. Нет доступа к площадке заказов → 503.
    const port3 = port + 2
    const server3 = new WorkerWebUiServer(port3, undefined, undefined, undefined, undefined)
    server3.start(uiDir)
    try {
        const unavailable = await fetch(`http://127.0.0.1:${port3}/api/v1/batch`, {
            method: "POST",
            body: new FormData(),
        })
        check("W3: нет ordersAccess → 503", unavailable.status === 503, `status=${unavailable.status}`)
    } finally {
        server3.stop()
    }
} finally {
    server.stop()
}

console.log(failures === 0 ? "\nALL OK" : `\n${failures} FAILURE(S)`)
if (failures > 0) process.exit(1)
