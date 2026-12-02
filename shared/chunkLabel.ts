// shared/chunkLabel.ts
// Парсинг внутреннего label батча вида "1/2-2bbbba" в читаемые поля для логов.
// Единственный источник истины для разборки label — используется и сервером,
// и клиентом.

// ── СТРОГОЕ ПРАВИЛО ТЕРМИНОЛОГИИ (для логов, комментариев и документации) ──
//
//   batch — ключевое пространство, нарезанное ПРИ ПРИЁМЕ задачи на число
//           срезов, равное числу воркеров. В label это префикс "X/Y":
//           X — номер батча (1-основа), Y — всего батчей (= число воркеров).
//           Количество батчей известно сразу, они все создаются в
//           handleTaskIngestion.
//
//   chunk — адаптивный кусок, который реально ОТПРАВЛЯЕТСЯ воркеру (размер
//           определяет BatchSizer). Порядковый номер — длина a/b-суффикса
//           label ("b"×N + "a"/"b"): каждая нарезка батча добавляет один
//           символ к label остатка. Количество чанков заранее НЕ известно.
//           0 — батч отдан воркеру целиком, без нарезки.
//
//   NB: идентификаторы внутренних классов/API (Chunk, chunkRepo, chunkId,
//       batchSize в BatchSizer) исторически НЕ соответствуют этому правилу —
//       правило обязательно для логов, комментариев, документации и нового кода.
// ─────────────────────────────────────────────────────────────────────────────

export interface ChunkLabelMeta {
    /** Номер батча (среза по воркерам) в задаче, 1-основа. */
    batchIndex: number
    /** Всего батчей (срезов по воркерам) = числу воркеров на момент приёма задачи. */
    batchTotal: number
    /** Порядковый номер адаптивного куска (chunk) в цепочке батча, 1-основа; 0 — батч отдан целиком. */
    chunkOrdinal: number
}

export function parseChunkLabel(
    label: string | undefined | null,
): ChunkLabelMeta | null {
    if (!label) return null
    const m = label.match(/^(\d+)\/(\d+)-(.*)$/)
    if (!m) return null
    const suffix = m[3].match(/([ab]*)$/)?.[1] ?? ""
    return {
        batchIndex: Number(m[1]),
        batchTotal: Number(m[2]),
        chunkOrdinal: suffix.length,
    }
}

/** Человекочитаемое представление label для логов: "batch: 1/2, chunk: 27". */
export function formatChunkLabel(
    label: string | undefined | null,
): string {
    const meta = parseChunkLabel(label)
    if (!meta) return "batch: ?, chunk: ?"
    return `batch: ${meta.batchIndex}/${meta.batchTotal}, chunk: ${meta.chunkOrdinal}`
}

/**
 * Человекочитаемое представление позиции чанка для логов.
 * Бенчмарк-чанки (`taskId` с префиксом "bench_") создаются без label и не
 * имеют batch/chunk-семантики — для них показываем "batch: bench, chunk: -".
 */
export function formatChunkPosition(
    label: string | undefined | null,
    taskId?: string | null,
): string {
    if (taskId && taskId.startsWith("bench_")) {
        return "batch: bench, chunk: -"
    }
    if (taskId && taskId.startsWith("test_")) {
        // Тестовый чанк (проверка конфигурации воркера) — без batch/chunk-семантики.
        return "batch: test, chunk: -"
    }
    return formatChunkLabel(label)
}