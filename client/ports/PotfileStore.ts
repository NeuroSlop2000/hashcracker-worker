// client/ports/PotfileStore.ts
//
// Порт локального potfile воркера — «капитал воркера». Абстрагирует хранилище
// ключ-значение (записи находок), дедупликацию и экспорт в формат hashcat.
// Реализация — `client/adapters/driven/potfile/RocksDbPotfileStore.ts`
// (`LocalPotfileStore`: встроенное persistent JSON-KV; точка подмены на нативный
// RocksDB без изменения вызывающего кода).

import { PotfileEntry } from "../../shared/potfile"

/** Результат уплотнения потфайла (`compact()`). */
export interface PotfileCompactResult {
    /** Записей до уплотнения. */
    before: number
    /** Записей после уплотнения. */
    after: number
    /** Сколько записей убрано (дубли/невалидные). */
    removed: number
}

export interface PotfileStore {
    /**
     * Сохранить находку. ДЕДУПЛИКАЦИЯ по `hash + hash_mode`: если запись с таким
     * ключом уже есть, ничего не меняется и возвращается `false`; иначе `true`.
     */
    put(entry: PotfileEntry): Promise<boolean>

    /** Есть ли в potfile запись для данного хеша в данном hash-mode. */
    has(hash: string, hashMode: number): Promise<boolean>

    /** Получить запись (если известна) или undefined. */
    get(hash: string, hashMode: number): Promise<PotfileEntry | undefined>

    /** Все записи potfile (для веб-интерфейса / экспорта). */
    all(): Promise<PotfileEntry[]>

    /** Сколько записей (находок) хранит potfile. */
    size(): Promise<number>

    /**
     * Экспорт в текстовый hashcat-потфайл: строки `hash:password` построчно.
     * Именно этот текст воркер пишет в файл и передаёт hashcat через
     * `--potfile-path`, чтобы тот пропустил уже известные хеши.
     */
    exportHashcatText(): Promise<string>

    /** Закрыть хранилище (сбросить буферы/файловые дескрипторы). */
    close(): Promise<void>

    /**
     * Принудительный сброс накопленных изменений на диск (опционально).
     * Реализации с батчевой записью используют его перед пересборкой
     * hashcat-потфайла и при shutdown.
     */
    flush?(): Promise<void>

    /** Уплотнение (дедуп/нормализация) — опционально. */
    compact?(): Promise<PotfileCompactResult>

    /**
     * Стриминговый экспорт `hash:password` в файл (для больших потфайлов).
     * Без аргумента — путь из `POTFILE_EXPORT_PATH`; null — выгрузка выключена.
     */
    exportToFile?(path?: string): Promise<string | null>

    /** Удалить запись (опционально; не все хранилища поддерживают). */
    delete?(hash: string, hashMode: number): Promise<boolean>

    /** Итерация по записям без загрузки всех в память (опционально). */
    iterate?(): AsyncIterable<PotfileEntry>
}
