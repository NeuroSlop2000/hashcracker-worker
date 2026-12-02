// client/adapters/driven/potfile/PotfileStoreFactory.ts
//
// Выбор реализации локального потфайла воркера:
//   • `POTFILE_STORE=sqlite` (по умолчанию) — `SqlitePotfileStore` (bun:sqlite);
//   • `POTFILE_STORE=json` — прежний `LocalPotfileStore` (JSON-KV) как АВАРИЙНЫЙ
//     fallback на время выката; данные читаются из `potfile.rocksdb.json`.
//
// Фабрика также отдаёт `refreshMirror()`: для SQLite — append-only обновление
// hashcat .pot-зеркала (полная пересборка только при отсутствии файла/ошибке),
// для JSON — прежняя полная перезапись `hashcat.potfile` из хранилища.

import { workerLogger } from "../../../../shared/logger"
import { PotfileStore } from "../../../ports/PotfileStore"
import { LocalPotfileStore } from "./RocksDbPotfileStore"
import { SqlitePotfileStore } from "./SqlitePotfileStore"
import {
    resolveHashcatPotfilePath,
    resolvePotfileDbPath,
    resolvePotfileSqlitePath,
} from "./paths"

/** Тип хранилища воркера. */
export type PotfileStoreKind = "sqlite" | "json"

/** Выбранное хранилище + способ обновления hashcat-зеркала. */
export interface PotfileStoreHandle {
    kind: PotfileStoreKind
    /** Основной файл хранилища (БД или JSON). */
    location: string
    store: PotfileStore
    /** Привести `hashcat.potfile` в актуальное состояние (без полной пересборки на атаку). */
    refreshMirror(): Promise<void>
}

/**
 * Разобрать `POTFILE_STORE`. Пусто/некорректное значение → `sqlite`
 * (неизвестное значение логируем, чтобы опечатка не осталась незамеченной).
 */
export function resolvePotfileStoreKind(
    raw: string | undefined = process.env.POTFILE_STORE,
): PotfileStoreKind {
    const value = (raw ?? "").trim().toLowerCase()
    if (!value) return "sqlite"
    if (value === "sqlite" || value === "json") return value
    workerLogger.warn(
        `[POTFILE] Неизвестный POTFILE_STORE="${raw}" — использую sqlite ` +
            `(допустимо: sqlite | json).`,
    )
    return "sqlite"
}

/**
 * Создать хранилище потфайла по env. `hashcatPotfilePath` — путь .pot-зеркала
 * (по умолчанию `WORKER_DATA_DIR/hashcat.potfile`).
 */
export function createPotfileStore(
    options: { hashcatPotfilePath?: string } = {},
): PotfileStoreHandle {
    const kind = resolvePotfileStoreKind()
    const mirrorPath = options.hashcatPotfilePath ?? resolveHashcatPotfilePath()

    if (kind === "json") {
        const location = resolvePotfileDbPath()
        const store = new LocalPotfileStore(location)
        return {
            kind,
            location,
            store,
            refreshMirror: async () => {
                await store.flush?.()
                await store.exportToFile?.(mirrorPath)
            },
        }
    }

    const location = resolvePotfileSqlitePath()
    const store = new SqlitePotfileStore({
        dbPath: location,
        mirrorPath,
    })
    return {
        kind,
        location,
        store,
        refreshMirror: () => store.refreshHashcatMirror(),
    }
}
