// client/adapters/driven/potfile/writeFile.ts
//
// Утилита атомарной записи текстового файла (hashcat-потфайл воркера,
// выгрузка-бэкап): tmp + fsync + rename, создание каталога при необходимости.

import {
    closeSync,
    fsyncSync,
    mkdirSync,
    openSync,
    renameSync,
    writeFileSync,
} from "fs"
import { dirname } from "path"

/**
 * Best-effort fsync каталога: фиксирует саму операцию rename в метаданных ФС.
 * Не бросает — на Windows/некоторых ФС каталог нельзя открыть на чтение.
 */
export function fsyncDirBestEffort(dir: string): void {
    try {
        const fd = openSync(dir, "r")
        try {
            fsyncSync(fd)
        } finally {
            closeSync(fd)
        }
    } catch {
        // fsync каталога — дополнительная гарантия, не критичная для работы.
    }
}

/**
 * Атомарно записать строку в файл (tmp + fsync + rename).
 * Бросает при ошибке (вызывающий решает, как реагировать).
 */
export function writeFileOrThrow(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true })
    const tmpPath = `${path}.tmp`
    const fd = openSync(tmpPath, "w")
    try {
        writeFileSync(fd, text, "utf8")
        // fsync ДО rename: после переименования на диске гарантированно
        // полный файл, а не частично записанный.
        fsyncSync(fd)
    } finally {
        closeSync(fd)
    }
    renameSync(tmpPath, path)
    fsyncDirBestEffort(dirname(path))
}
