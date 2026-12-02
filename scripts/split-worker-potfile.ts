#!/usr/bin/env bun
// scripts/split-worker-potfile.ts
//
// ── РАЗДЕЛЕНИЕ ОБЩЕГО ПОТФАЙЛА МЕЖДУ ВОРКЕРАМИ ПО ШАРДАМ ──
// Однократная миграция для ситуации, когда несколько воркеров работали с ОДНИМ
// каталогом данных (общий `potfile.db`). После перевода каждого воркера на свой
// `WORKER_DATA_DIR` старый общий потфайл нужно разложить по владельцам шардов —
// иначе воркеры либо теряют накопленный капитал, либо продолжают хранить
// дубликаты чужих шардов.
//
// Раскладка ДЕТЕРМИНИРОВАННАЯ и совпадает с рантаймом
// (`shared/potfileShard.ts`): `shard = shardIndex(hash_mode, hash, shardCount)`,
// владелец = `ownerForShard(shard, sortedWorkerIds)`. Тот же расчёт делает
// сервер при фильтрации дельты potfile-sync, поэтому после миграции каждый
// воркер держит ровно СВОИ шарды.
//
// Что НЕ делает скрипт: не меняет подписи/автора находок (это исторические
// записи; повторно они не публикуются — sync отправляет только НОВЫЕ находки),
// не удаляет исходный файл и не запускает контейнеры. Воркеры лучше ОСТАНОВИТЬ
// на время миграции, чтобы SQLite не боролся за блокировки.
//
// ── ЗАПУСК ──
//   bun run scripts/split-worker-potfile.ts \
//       --source client/adapters/data/potfile.db \
//       --target acc-35d0b19d=/worker-1-data \
//       --target acc-429e4e4f=/worker-2-data \
//       --shard-count 256
//
//   # посмотреть план, ничего не записывая
//   bun run scripts/split-worker-potfile.ts --source ... --target ... --dry-run
//
// В Docker (тома воркеров подключены к одноразовому контейнеру):
//   docker run --rm \
//       -v "$PWD:/app" \
//       -v hashcatdistributed_worker-1-data:/w1 \
//       -v hashcatdistributed_worker-2-data:/w2 \
//       --entrypoint bun hashcatdistributed-worker-1 \
//       run /app/scripts/split-worker-potfile.ts \
//       --source /app/client/adapters/data/potfile.db \
//       --target acc-35d0b19d=/w1 --target acc-429e4e4f=/w2
//
// Коды возврата: 0 — успех (или dry-run), 1 — ошибка чтения/записи, 2 — аргументы.

import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { join, resolve } from "path";
import { PotfileEntry } from "../shared/potfile";
import {
    normalizePotfileShardCount,
    normalizeWorkerIds,
    ownerForShard,
    resolvePotfileShardCount,
    shardIndex,
} from "../shared/potfileShard";
import { SqlitePotfileStore } from "../client/adapters/driven/potfile/SqlitePotfileStore";

interface Target {
    workerId: string;
    dir: string;
}

interface Options {
    source: string;
    targets: Target[];
    shardCount: number;
    dryRun: boolean;
}

function usage(message?: string): never {
    if (message) console.error(`split-worker-potfile: ${message}`);
    console.error(
        [
            "Использование:",
            "  bun run scripts/split-worker-potfile.ts --source <potfile.db> \\",
            "      --target <workerId>=<dataDir> [--target ...] [--shard-count N] [--dry-run]",
        ].join("\n"),
    );
    process.exit(2);
}

function parseArgs(argv: string[]): Options {
    let source = "";
    let shardCount = resolvePotfileShardCount();
    let dryRun = false;
    const targets: Target[] = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--source" || arg === "--target" || arg === "--shard-count") {
            const value = argv[++i];
            if (value === undefined) usage(`${arg} требует значение`);
            if (arg === "--source") source = value;
            else if (arg === "--shard-count") shardCount = Number(value);
            else {
                const eq = value.indexOf("=");
                if (eq <= 0 || eq === value.length - 1) {
                    usage(`--target ожидает <workerId>=<dataDir>, получено '${value}'`);
                }
                targets.push({
                    workerId: value.slice(0, eq).trim(),
                    dir: resolve(value.slice(eq + 1).trim()),
                });
            }
        } else if (arg === "--dry-run") {
            dryRun = true;
        } else if (arg === "--help" || arg === "-h") {
            usage();
        } else {
            usage(`неизвестный аргумент '${arg}'`);
        }
    }

    if (!source) usage("не задан --source");
    if (targets.length === 0) usage("не задан ни один --target");
    const ids = targets.map((t) => t.workerId);
    if (new Set(ids).size !== ids.length) usage("повторяющийся workerId в --target");
    if (new Set(targets.map((t) => t.dir)).size !== targets.length) {
        usage("два --target указывают на один каталог данных");
    }
    if (!Number.isFinite(shardCount) || shardCount < 1) {
        usage(`некорректный --shard-count '${shardCount}'`);
    }
    return {
        source: resolve(source),
        targets,
        shardCount: normalizePotfileShardCount(shardCount),
        dryRun,
    };
}

function readEntries(source: string): PotfileEntry[] {
    const db = new Database(source, { readonly: true });
    try {
        const rows = db
            .query(
                "SELECT hash_mode, hash, password, found_by, signature, royalty FROM entries",
            )
            .all() as Array<{
            hash_mode: number;
            hash: string;
            password: string;
            found_by: string;
            signature: string;
            royalty: number;
        }>;
        return rows.map((row) => ({
            hash_mode: row.hash_mode,
            hash: row.hash,
            password: row.password,
            found_by: row.found_by,
            signature: row.signature,
            royalty_percent: row.royalty,
        }));
    } finally {
        db.close();
    }
}

async function main(): Promise<void> {
    const options = parseArgs(process.argv.slice(2));
    if (!existsSync(options.source)) {
        console.error(`split-worker-potfile: нет файла --source ${options.source}`);
        process.exit(1);
    }

    const entries = readEntries(options.source);
    const workerIds = normalizeWorkerIds(options.targets.map((t) => t.workerId));
    console.log(
        `[split] записей: ${entries.length}, воркеров: ${workerIds.length} ` +
            `(${workerIds.join(", ")}), shardCount=${options.shardCount}`,
    );

    const byWorker = new Map<string, PotfileEntry[]>();
    for (const id of workerIds) byWorker.set(id, []);
    for (const entry of entries) {
        const shard = shardIndex(entry.hash_mode, entry.hash, options.shardCount);
        const owner = ownerForShard(shard, workerIds);
        byWorker.get(owner)!.push(entry);
    }
    for (const target of options.targets) {
        console.log(
            `[split] ${target.workerId}: ${byWorker.get(target.workerId)!.length} записей → ${target.dir}`,
        );
    }
    if (options.dryRun) {
        console.log("[split] dry-run: ничего не записано");
        return;
    }

    for (const target of options.targets) {
        const store = new SqlitePotfileStore({
            dbPath: join(target.dir, "potfile.db"),
            mirrorPath: join(target.dir, "hashcat.potfile"),
            legacyJsonPath: join(target.dir, "potfile.rocksdb.json"),
        });
        let added = 0;
        for (const entry of byWorker.get(target.workerId)!) {
            if (await store.put(entry)) added++;
        }
        await store.close();
        console.log(
            `[split] ${target.workerId}: добавлено ${added} (дубликаты пропущены), ` +
                `БД: ${store.filePath}`,
        );
    }
    console.log("[split] Готово. Исходный файл НЕ изменён.");
}

await main();

