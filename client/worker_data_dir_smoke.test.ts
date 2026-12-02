// client/worker_data_dir_smoke.test.ts
//
// Смоукер изоляции локальных данных воркера (WORKER_DATA_DIR). Проверяем:
//   W1. без env каталог данных выводится из расположения конфигурации
//       (`<каталог worker.config.json>/data`);
//   W2. WORKER_DATA_DIR переопределяет каталог (trim) и в него попадают ВСЕ
//       артефакты: potfile.db, hashcat.potfile, worker_ed25519.json;
//   W3. POTFILE_DB_PATH переопределяет только SQLite-БД;
//   W4. кэш списков хешей (`hashes/`) и outfile-файлы (`outfiles/`) тоже живут
//       в WORKER_DATA_DIR;
//   W5. два воркера с РАЗНЫМИ WORKER_DATA_DIR получают разные файлы ключей и
//       РАЗНЫЕ публичные ключи Ed25519 (иначе подписи находок неразличимы и
//       ломаются рояли) — ключ переиспользуется в рамках своего каталога.
//
// Запуск: bun run client/worker_data_dir_smoke.test.ts

import { existsSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
    hasExplicitWorkerDataDir,
    resolveHashcatPotfilePath,
    resolvePotfileSqlitePath,
    resolveWorkerDataDir,
    resolveWorkerKeyPath,
} from "./adapters/driven/potfile/paths";
import {
    HashListCache,
    resolveHashOutfilePath,
} from "./adapters/driven/hashlist/HashListCache";
import { Ed25519PotfileSigner } from "./adapters/driven/potfile/Ed25519PotfileSigner";

let failures = 0;
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
    if (!cond) failures++;
};

const root = mkdtempSync(join(tmpdir(), "hc-worker-data-dir-"));

// Сохраняем окружение, чтобы не влиять на другие проверки в этом процессе.
const ENV_KEYS = [
    "WORKER_DATA_DIR",
    "POTFILE_DB_PATH",
    "WORKER_CONFIG_FILE",
    "WORKER_NAME",
] as const;
const savedEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof ENV_KEYS)[number], string | undefined>;

function restoreEnv(): void {
    for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
}

try {
    // ── W1. Дефолт: <каталог конфига>/data ─────────────────────────────────
    delete process.env.WORKER_DATA_DIR;
    delete process.env.POTFILE_DB_PATH;
    process.env.WORKER_CONFIG_FILE = join(root, "default-config", "worker.config.json");
    check(
        "W1 без WORKER_DATA_DIR каталог = <каталог конфига>/data",
        resolveWorkerDataDir() === join(root, "default-config", "data"),
        resolveWorkerDataDir(),
    );
    check("W1 hasExplicitWorkerDataDir=false", hasExplicitWorkerDataDir() === false);

    // ── W2. WORKER_DATA_DIR переопределяет ВСЕ артефакты ───────────────────
    const worker1Dir = join(root, "worker-1");
    process.env.WORKER_DATA_DIR = `  ${worker1Dir}  `;
    check(
        "W2 WORKER_DATA_DIR (trim) — каталог данных",
        resolveWorkerDataDir() === worker1Dir,
        resolveWorkerDataDir(),
    );
    check("W2 hasExplicitWorkerDataDir=true", hasExplicitWorkerDataDir() === true);
    check(
        "W2 potfile.db внутри каталога",
        resolvePotfileSqlitePath() === join(worker1Dir, "potfile.db"),
        resolvePotfileSqlitePath(),
    );
    check(
        "W2 hashcat.potfile внутри каталога",
        resolveHashcatPotfilePath() === join(worker1Dir, "hashcat.potfile"),
        resolveHashcatPotfilePath(),
    );
    check(
        "W2 worker_ed25519.json внутри каталога",
        resolveWorkerKeyPath() === join(worker1Dir, "worker_ed25519.json"),
        resolveWorkerKeyPath(),
    );


    // ── W3. POTFILE_DB_PATH переопределяет только БД ───────────────────────
    const customDb = join(root, "custom", "worker-1.db");
    process.env.POTFILE_DB_PATH = customDb;
    check(
        "W3 POTFILE_DB_PATH переопределяет БД",
        resolvePotfileSqlitePath() === customDb,
        resolvePotfileSqlitePath(),
    );
    check(
        "W3 POTFILE_DB_PATH не влияет на ключ",
        resolveWorkerKeyPath() === join(worker1Dir, "worker_ed25519.json"),
    );
    delete process.env.POTFILE_DB_PATH;

    // ── W4. hashes/ и outfiles/ внутри WORKER_DATA_DIR ─────────────────────
    const cache = new HashListCache({
        dataDir: resolveWorkerDataDir(),
        httpUrl: "http://127.0.0.1:1",
        apiKey: "test",
        maxRetries: 0,
    });
    check(
        "W4 кэш хешей: <WORKER_DATA_DIR>/hashes",
        cache.directory === join(worker1Dir, "hashes"),
        cache.directory,
    );
    check(
        "W4 путь списка хешей задачи",
        cache.filePath("task-1") === join(worker1Dir, "hashes", "task-1.txt"),
        cache.filePath("task-1"),
    );
    check(
        "W4 outfile чанка: <WORKER_DATA_DIR>/outfiles",
        resolveHashOutfilePath(resolveWorkerDataDir(), "chunk-1") ===
            join(worker1Dir, "outfiles", "chunk-1.out"),
        resolveHashOutfilePath(resolveWorkerDataDir(), "chunk-1"),
    );
    check("W4 каталог hashes создан", existsSync(join(worker1Dir, "hashes")));

    // ── W5. Два воркера — разные каталоги, разные ключи Ed25519 ────────────
    const worker2Dir = join(root, "worker-2");
    process.env.WORKER_DATA_DIR = worker1Dir;
    const signer1 = new Ed25519PotfileSigner(resolveWorkerKeyPath());
    process.env.WORKER_DATA_DIR = worker2Dir;
    const signer2 = new Ed25519PotfileSigner(resolveWorkerKeyPath());
    const [key1, key2] = await Promise.all([
        signer1.getPublicKeyBase64(),
        signer2.getPublicKeyBase64(),
    ]);
    check(
        "W5 ключи лежат в РАЗНЫХ каталогах",
        resolveWorkerKeyPath() === join(worker2Dir, "worker_ed25519.json") &&
            existsSync(join(worker1Dir, "worker_ed25519.json")) &&
            existsSync(join(worker2Dir, "worker_ed25519.json")),
    );
    check(
        "W5 публичные ключи воркеров РАЗЛИЧАЮТСЯ",
        key1.length > 0 && key2.length > 0 && key1 !== key2,
        `${key1.slice(0, 12)}… vs ${key2.slice(0, 12)}…`,
    );

    // Ключ переиспользуется в своём каталоге (идентичность стабильна).
    const signer1Again = new Ed25519PotfileSigner(
        join(worker1Dir, "worker_ed25519.json"),
    );
    check(
        "W5 ключ воркера-1 переиспользуется после рестарта",
        (await signer1Again.getPublicKeyBase64()) === key1,
    );
} finally {
    restoreEnv();
}

// ── Итог ───────────────────────────────────────────────────────────────────
console.log(
    failures === 0
        ? "\nALL WORKER DATA DIR SMOKE CHECKS PASSED"
        : `\nFAILURES: ${failures}`,
);
process.exit(failures === 0 ? 0 : 1);
