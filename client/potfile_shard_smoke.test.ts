// client/potfile_shard_smoke.test.ts
//
// Смоукер КЛИЕНТСКОЙ фильтрации дельты potfile по шардам
// (PotfileSyncService). Проверяем, что:
//   C1. запись СВОЕГО шарда применяется в локальный store;
//   C2. запись ЧУЖОГО шарда НЕ попадает в store (и курсор при этом двигается —
//       дельта считается просмотренной);
//   C3. набор «своих» шардов считается по списку workerId из ответа сервера
//       (поле `workers`) — тем же расчётом, что и на сервере;
//   C4. при расхождении числа шардов используется СЕРВЕРНОЕ значение
//       (иначе воркер отбросил бы свои же записи);
//   C5. совместимость: если сервер не сообщил список воркеров, воркер
//       принимает всё (деградация вместо отказа).
// Запуск: bun run client/potfile_shard_smoke.test.ts

import { mkdtempSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { PotfileEntry, PotfileSyncResponse } from "../shared/potfile"
import {
    normalizeWorkerIds,
    ownerForShard,
    shardIndex,
} from "../shared/potfileShard"
import { PotfileSyncClient } from "./ports/PotfileSyncClient"
import { PotfileStore } from "./ports/PotfileStore"
import { PotfileSyncService } from "./adapters/driven/potfile/PotfileSyncService"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

/** In-memory potfile-стор (та же семантика дедупа, что у RocksDb-адаптера). */
class FakeStore implements PotfileStore {
    readonly entries = new Map<string, PotfileEntry>()
    async put(entry: PotfileEntry): Promise<boolean> {
        const key = `${entry.hash_mode}:${entry.hash}`
        if (this.entries.has(key)) return false
        this.entries.set(key, entry)
        return true
    }
    async has(hash: string, hashMode: number): Promise<boolean> {
        return this.entries.has(`${hashMode}:${hash}`)
    }
    async get(hash: string, hashMode: number): Promise<PotfileEntry | undefined> {
        return this.entries.get(`${hashMode}:${hash}`)
    }
    async all(): Promise<PotfileEntry[]> {
        return [...this.entries.values()]
    }
    async size(): Promise<number> {
        return this.entries.size
    }
    async exportHashcatText(): Promise<string> {
        return [...this.entries.values()]
            .map((e) => `${e.hash}:${e.password}`)
            .join("\n")
    }
    async close(): Promise<void> {}
}

/** Фейковый сетевой клиент: всегда возвращает заданный ответ. */
class FakeSyncClient implements PotfileSyncClient {
    calls: { publishCount: number; since: number }[] = []
    constructor(public response: PotfileSyncResponse) {}
    async sync(
        publish: PotfileEntry[],
        since: number,
    ): Promise<PotfileSyncResponse> {
        this.calls.push({ publishCount: publish.length, since })
        return this.response
    }
}

const entryFor = (hash: string, password = "pwd"): PotfileEntry => ({
    hash,
    password,
    hash_mode: 0,
    found_by: "w-a",
    signature: "sig",
    royalty_percent: 10,
})

/** Найти ключ, попадающий в заданный шард при данном shardCount. */
function keyForShard(target: number, shardCount: number): string {
    for (let i = 0; i < 100_000; i++) {
        const hash = `h${i}`
        if (shardIndex(0, hash, shardCount) === target) return hash
    }
    throw new Error(`не найден ключ для шарда ${target}`)
}

/** Тот же расчёт владения, что у сервера (shared-примитивы). */
const isOwn = (
    workerId: string,
    hash: string,
    workers: string[],
    shardCount: number,
): boolean =>
    ownerForShard(shardIndex(0, hash, shardCount), normalizeWorkerIds(workers)) ===
    workerId

const main = async () => {
    const potfilePath = join(
        mkdtempSync(join(tmpdir(), "potfile-shard-")),
        "hashcat.potfile",
    )

    // ── C1/C2/C3: свой шард сохраняется, чужой — нет ──
    {
        const shardCount = 8
        const workers = ["w-b", "w-a"] // сервер может прислать в любом порядке
        const ownHash = keyForShard(0, shardCount) // sorted[0] = w-a → шард 0
        const foreignHash = keyForShard(1, shardCount) // sorted[1] = w-b → чужой
        const response: PotfileSyncResponse = {
            records: [entryFor(ownHash, "own"), entryFor(foreignHash, "foreign")],
            next: 2,
            accepted: 0,
            workers,
            shardCount,
        }
        const store = new FakeStore()
        const client = new FakeSyncClient(response)
        const service = new PotfileSyncService(store, client, potfilePath, {
            getWorkerId: () => "w-a",
            shardCount,
        })

        await service.syncNow()

        check(
            "C1: запись своего шарда сохранена в store",
            await store.has(ownHash, 0),
        )
        check(
            "C2: запись чужого шарда НЕ попала в store",
            !(await store.has(foreignHash, 0)),
        )
        check(
            "C2: в store ровно одна запись",
            (await store.size()) === 1,
            `size=${await store.size()}`,
        )
        check(
            "C3: своя запись принадлежит воркеру по расчёту сервера, чужая — нет",
            isOwn("w-a", ownHash, workers, shardCount) &&
                !isOwn("w-a", foreignHash, workers, shardCount),
        )
        check("C3: курсор дельты сдвинут на next=2", service.lastCursor === 2)
        check("C3: sync вызван с since=0", client.calls[0]?.since === 0)
    }

    // ── C4: расхождение shardCount → считаем по серверному значению ──
    {
        const serverShardCount = 8
        const localShardCount = 16
        const workers = ["w-a", "w-b"]
        // Записи, которые сервер (при своём shardCount=8) считает своими для w-a.
        const ownHashes: string[] = []
        const foreignHashes: string[] = []
        for (let shard = 0; shard < serverShardCount; shard++) {
            const hash = keyForShard(shard, serverShardCount)
            if (shard % workers.length === 0) ownHashes.push(hash)
            else foreignHashes.push(hash)
        }
        const response: PotfileSyncResponse = {
            records: [
                ...ownHashes.map((h) => entryFor(h)),
                ...foreignHashes.map((h) => entryFor(h)),
            ],
            next: serverShardCount,
            accepted: 0,
            workers,
            shardCount: serverShardCount,
        }
        const store = new FakeStore()
        const service = new PotfileSyncService(
            store,
            new FakeSyncClient(response),
            potfilePath,
            { getWorkerId: () => "w-a", shardCount: localShardCount },
        )
        await service.syncNow()
        const stored = await store.all()
        check(
            "C4: при расхождении shardCount свои записи не теряются",
            ownHashes.length > 0 &&
                ownHashes.every((h) => stored.some((e) => e.hash === h)),
            `own=${ownHashes.length}, stored=${stored.length}`,
        )
        check(
            "C4: чужие записи всё равно отброшены",
            foreignHashes.every((h) => !stored.some((e) => e.hash === h)),
        )
    }

    // ── C5: список воркеров неизвестен → принимаем всё (деградация) ──
    {
        const records = [entryFor("a1"), entryFor("a2"), entryFor("a3")]
        const store = new FakeStore()
        const service = new PotfileSyncService(
            store,
            new FakeSyncClient({ records, next: 3, accepted: 0 }),
            potfilePath,
            { getWorkerId: () => "w-a", shardCount: 8 },
        )
        await service.syncNow()
        check(
            "C5: без списка воркеров принимаются все записи (совместимость)",
            (await store.size()) === records.length,
            `size=${await store.size()}`,
        )
    }

    // ── C5b: воркер отсутствует в реестре → принимаем всё (деградация) ──
    {
        const records = [entryFor("b1"), entryFor("b2")]
        const store = new FakeStore()
        const service = new PotfileSyncService(
            store,
            new FakeSyncClient({
                records,
                next: 2,
                accepted: 0,
                workers: ["w-b", "w-c"],
                shardCount: 8,
            }),
            potfilePath,
            { getWorkerId: () => "w-a", shardCount: 8 },
        )
        await service.syncNow()
        check(
            "C5b: воркер вне реестра принимает всё (иначе потерял бы данные)",
            (await store.size()) === records.length,
        )
    }

    console.log(`\nclient potfile_shard_smoke: ${failures} failures`)
}

await main()
console.log(
    failures === 0
        ? "\nALL CLIENT POTFILE SHARD SMOKE CHECKS PASSED"
        : `\nFAILURES: ${failures}`,
)
process.exit(failures === 0 ? 0 : 1)
