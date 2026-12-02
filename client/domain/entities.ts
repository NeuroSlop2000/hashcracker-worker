import { ChunkStatus } from "../../shared/types"

export class Chunk {
    constructor(
        public readonly id: string,
        public readonly taskId: string,
        public readonly hashType: number,
        /** Одиночный хеш задачи. Для batch-задачи — пустая строка. */
        public readonly hashValue: string,
        public readonly mask: string,
        /**
         * Начало диапазона в ЦИКЛАХ hashcat (`--keyspace`). Уходит в `--skip`.
         */
        public readonly skip: number,
        /**
         * Длина диапазона в ЦИКЛАХ hashcat. Уходит в `--limit`; skip+limit
         * никогда не превышает keyspace (иначе hashcat exit 2).
         */
        public readonly limit: number,
        public readonly label?: string,
        public status: ChunkStatus = ChunkStatus.PENDING,
        /** Сколько хешей в задаче (batch — уникальных, одиночная — 1). */
        public readonly hashCount: number = 1,
        /**
         * true — работать по списку хешей (hashfile-режим). Сами хеши скачивает
         * и кэширует HashListCache (в WS они не приходят).
         */
        public readonly hasHashList: boolean = false,
        /**
         * Путь к локальному файлу со списком хешей. Заполняется воркером перед
         * запуском (после скачивания/из кэша). Используется BunHashcatRunner.
         */
        public hashFile?: string,
        /**
         * Путь к временному outfile hashcat (`--outfile`, `--outfile-format 1,2`)
         * для hashfile-режима. Создаётся воркером, читается инкрементально,
         * удаляется после чанка.
         */
        public outfilePath?: string,
        /**
         * Истинный keyspace ВСЕЙ задачи в КАНДИДАТАХ (из `assign_chunk`).
         * Используется runner'ом для корректного множителя.
         * `undefined` — старый сервер: множитель не вычисляется (multiplier = 1).
         */
        public totalKeyspace?: number,
        /**
         * Кандидатов на один ЦИКЛ hashcat (`totalCandidates / keyspaceLoops`).
         * `skip`/`limit` — в ЦИКЛАХ, а прогресс hashcat — в КАНДИДАТАХ, поэтому
         * границы чанка в кандидатах: `skip × loopSize` и `limit × loopSize`.
         * `undefined`/≤0 — старый сервер: loopSize = 1 (обратная совместимость).
         */
        public readonly loopSize: number = 1,
    ) {}

    /** Границы чанка в КАНДИДАТАХ (прогресс/работа) — для runner'а. */
    get candidateSkip(): number {
        return this.skip * (this.loopSize > 0 ? this.loopSize : 1)
    }

    /** Размер чанка в КАНДИДАТАХ. */
    get candidateSpan(): number {
        return this.limit * (this.loopSize > 0 ? this.loopSize : 1)
    }
}

export class Worker {
    constructor(
        public readonly id: string,
        public status: "idle" | "busy" | "disconnected" = "idle",
        public currentChunk?: Chunk,
    ) {}
}
