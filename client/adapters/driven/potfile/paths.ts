// client/adapters/driven/potfile/paths.ts
//
// Расположение данных potfile воркера: ЛОКАЛЬНО на диске воркера (это «капитал
// воркера», центральной БД нет). Всё сходится в единый каталог рабочих данных.

import { join } from "path"
import { resolveWorkerConfigPath } from "../config/WorkerConfigFileStore"

/** Имя подкаталога данных по умолчанию рядом с конфигурационным файлом. */
const DEFAULT_DATA_DIRNAME = "data"

/**
 * Имя legacy-файла встроенного KV-хранилища potfile (JSON, НЕ RocksDB).
 * Историческое имя сохранено ради совместимости с уже накопленными данными
 * воркеров: при первом запуске SQLite-хранилища этот файл импортируется и
 * переименовывается в `<name>.migrated-<ts>` (не удаляется).
 */
export const POTFILE_DB_FILENAME = "potfile.rocksdb.json"

/** Имя файла основного SQLite-хранилища potfile воркера. */
export const POTFILE_SQLITE_FILENAME = "potfile.db"

/** Имя hashcat-потфайла воркера (передаётся hashcat через `--potfile-path`). */
export const HASHCAT_POTFILE_FILENAME = "hashcat.potfile"

/**
 * Каталог рабочих данных воркера (potfile-БД, ключи воркера, hashcat-потфайл,
 * кэш `hashes/` и `outfiles/`).
 * Приоритет: `WORKER_DATA_DIR` → `<каталог конфига>/data`.
 *
 * ВАЖНО для нескольких воркеров на одной машине (в т.ч. docker-compose):
 * каталог должен быть СВОЙ у каждого воркера, иначе они делят
 * `worker_ed25519.json` (одинаковый publicKey → подписи находок неразличимы,
 * ломаются роялти), `potfile.db` и `hashcat.potfile` (дублируются шарды и
 * потфайл-капитал). Задавайте `WORKER_DATA_DIR` (или отдельный volume на
 * сервис); дефолт `<каталог конфига>/data` рассчитан на одного воркера.
 */
export function resolveWorkerDataDir(): string {
    const fromEnv = process.env.WORKER_DATA_DIR?.trim()
    if (fromEnv) return fromEnv
    return join(resolveWorkerConfigPath(), "..", DEFAULT_DATA_DIRNAME)
}

/**
 * true — каталог данных задан явно (`WORKER_DATA_DIR`), а не выведен из
 * расположения конфигурации. Нужен для диагностики в `client/index.ts`:
 * несколько воркеров с одним конфигом без явного каталога делят данные.
 */
export function hasExplicitWorkerDataDir(): boolean {
    return Boolean(process.env.WORKER_DATA_DIR?.trim())
}

/** Полный путь к legacy JSON-хранилищу potfile (источник миграции). */
export function resolvePotfileDbPath(): string {
    return resolveDataFilePath(POTFILE_DB_FILENAME)
}

/**
 * Полный путь к SQLite-хранилищу potfile.
 * Приоритет: `POTFILE_DB_PATH` → `<WORKER_DATA_DIR>/potfile.db`.
 */
export function resolvePotfileSqlitePath(): string {
    const fromEnv = process.env.POTFILE_DB_PATH?.trim()
    if (fromEnv) return fromEnv
    return resolveDataFilePath(POTFILE_SQLITE_FILENAME)
}

/** Полный путь к hashcat-потфайлу воркера (который hashcat читает/пишет). */
export function resolveHashcatPotfilePath(): string {
    return resolveDataFilePath(HASHCAT_POTFILE_FILENAME)
}

/** Полный путь к файлу ключа воркера (Ed25519, JWK JSON). */
export function resolveWorkerKeyPath(): string {
    return resolveDataFilePath("worker_ed25519.json")
}

/**
 * Путь выгрузки/бэкапа hashcat-текста (`POTFILE_EXPORT_PATH`).
 * null — выгрузка отключена (по умолчанию). Триггер минимальный: при заданном
 * значении потфайл выгружается на старте, после каждого сброса и при close().
 */
export function resolvePotfileExportPath(): string | null {
    const fromEnv = process.env.POTFILE_EXPORT_PATH?.trim()
    return fromEnv ? fromEnv : null
}

function resolveDataFilePath(fileName: string): string {
    return join(resolveWorkerDataDir(), fileName)
}
