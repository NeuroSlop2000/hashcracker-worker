// ─────────────────────────────────────────────────────────────────────────────
// ЕДИНИЦЫ ИЗМЕРЕНИЯ (важно — не путать; см. легенду в shared/types.ts)
//
//  1. ЦИКЛЫ hashcat (`--keyspace`) — ЕДИНИЦА НАРЕЗКИ: `chunk.skip`/`chunk.limit`
//     приходят в ЦИКЛАХ и уходят в `--skip`/`--limit` как есть. Сумма limit
//     по чанкам равна keyspace задачи, skip+limit никогда его не превышает
//     (иначе hashcat: exit 2 «Restore value is greater than keyspace»).
//
//  2. КАНДИДАТЫ — реальные проверяемые строки маски (ключевое пространство).
//     `?d?d` = 100. В КАНДИДАТАХ считаются:
//       • totalKeyspace задачи (chunk.totalKeyspace);
//       • границы чанка: skip×loopSize .. (skip+limit)×loopSize;
//       • position, percentage и hashesProcessed (прогресс/работа).
//     `loopSize = totalCandidates / keyspaceLoops` вычисляет сервер (chunk.loopSize).
//
//  3. ИТЕРАЦИИ hashcat — внутренний счётчик (`progress[0]/[1]`) и speed
//     (`devices[0].speed`) с учётом AVX/векторизации. Итераций в `multiplier`
//     раз БОЛЬШЕ кандидатов:
//       итерации = кандидаты × multiplier;  кандидаты = итерации / multiplier.
//     progress[1] — верхняя граница ЧАНКА в кандидатах × multiplier, поэтому
//     multiplier = max(1, round(progress[1] / chunkSpanCandidates)). Делить на
//     полный keyspace задачи нельзя для частичного чанка, а на голые skip+limit
//     нельзя, когда loopSize > 1.
//
//  3. ХЕШ-ПРОВЕРКИ (только hashfile-режим) — кандидаты × число хешей:
//       work_checks = кандидаты × hashCount.
//     Это объём работы по списку хешей. НО hcSpeed и multiplier от hashCount
//     НЕ зависят, и скорость воркера НЕЛЬЗЯ делить на hashCount (иначе
//     пул-статистика/supply поедет).
// ─────────────────────────────────────────────────────────────────────────────

import { existsSync, readFileSync, unlinkSync } from "fs";
import { workerLogger } from "../../../../shared/logger";
import { FoundHashPair } from "../../../../shared/types";
import { Chunk } from "../../../domain/entities";
import {
  HashcatRunner,
  HashcatProgress,
  HashcatResult,
  HashcatRunOptions,
} from "../../../ports/HashcatRunner";
import { resolveHashcatBinary } from "./hashcatLocator";

/**
 * Множитель: во сколько раз внутренний счётчик hashcat больше числа КАНДИДАТОВ.
 *
 *   multiplier = max(1, round(progressTotal / totalKeyspace))
 *
 * где `progressTotal` — progress[1] из status-json (в единицах счётчика
 * hashcat), `totalKeyspace` — опорный размер в КАНДИДАТАХ. В runner'е это
 * ВСЕГДА размер ТЕКУЩЕГО чанка в кандидатах (`chunk.candidateSpan =
 * chunk.limit × loopSize`), потому что progress[1] — верхняя граница именно
 * чанка. Делить на `skip + limit` нельзя, когда loopSize > 1.
 *
 * Guard'ы:
 *  - totalKeyspace отсутствует/≤0/NaN → 1 (множитель не вычисляем —
 *    обратная совместимость со старым сервером);
 *  - progressTotal некорректен (≤0/NaN) → 1;
 *  - progressTotal < totalKeyspace (счётчик меньше keyspace) → 1;
 *  - дробный множитель (ratio не целое) → округляем и пишем warn.
 */
export function computeMultiplier(
  progressTotal: number,
  totalKeyspace: number | undefined | null,
): number {
  if (!Number.isFinite(progressTotal) || progressTotal <= 0) return 1;
  if (
    totalKeyspace === undefined ||
    totalKeyspace === null ||
    !Number.isFinite(totalKeyspace) ||
    totalKeyspace <= 0
  ) {
    return 1;
  }
  const ratio = progressTotal / totalKeyspace;
  if (!Number.isFinite(ratio) || ratio < 1) return 1;
  const rounded = Math.round(ratio);
  // Предупреждение, если множитель не целый (ratio не близко к целому):
  // это сигнал, что totalKeyspace или progress[1] в неожиданных единицах.
  const tolerance = 1e-6 * Math.max(1, rounded);
  if (Math.abs(ratio - rounded) > tolerance) {
    workerLogger.warn(
      `[HASHCAT] Множитель не целый: progress[1]=${progressTotal}, ` +
        `totalKeyspace=${totalKeyspace}, ratio=${ratio.toFixed(6)} → ${rounded}`,
    );
  }
  return Math.max(1, rounded);
}

/**
 * Процент выполнения ЧАНКА по КАНДИДАТАМ (0..100).
 *
 *   doneCandidates = (current - start) / multiplier
 *   percentage     = doneCandidates / limit × 100
 *
 * Кламп 0..100 гарантирует: при mult>1 и переполнении счётчика процент не
 * уйдёт выше 100, а к концу чанка (current − start = limit × multiplier)
 * будет РОВНО 100.
 */
export function computeChunkPercentage(
  current: number,
  start: number,
  limit: number,
  multiplier: number,
): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  const mult = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  const doneCandidates = (current - start) / mult;
  const percentage = (doneCandidates * 100) / limit;
  return Math.max(0, Math.min(100, percentage));
}

/**
 * Отработано КАНДИДАТОВ в чанке: `current / multiplier - chunk.skip`.
 *
 * `position` hashcat (`current / multiplier`) — АБСОЛЮТНАЯ координата в
 * keyspace (включает skip; так же считает сервер: `done - chunk.skip`).
 * Результат клампится в `[0, limit]`: при отсутствии прогресса/переполнении
 * счётчика не уходит в минус и не превышает размер чанка.
 */
export function computeDoneCandidates(
  current: number,
  skip: number,
  multiplier: number,
  limit: number,
): number {
  const mult = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  const done = current / mult - skip;
  if (!Number.isFinite(done)) return 0;
  const bounded = Math.max(0, done);
  return Number.isFinite(limit) && limit > 0
    ? Math.min(limit, bounded)
    : bounded;
}

/**
 * Разобрать содержимое hashcat-outfile (`--outfile-format 1,2` → `hash:plain`).
 *
 * Правила:
 *  - строка режется по ПЕРВОМУ `:` (пароль может содержать двоеточия);
 *  - пустые строки, строки без `:` и строки с пустым хешем/паролем
 *    ИГНОРИРУЮТСЯ (мусор в outfile не должен ломать чанк);
 *  - CRLF нормализуется.
 */
export function parseOutfileLines(text: string): FoundHashPair[] {
  const pairs: FoundHashPair[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    const hash = line.slice(0, sep).trim();
    const password = line.slice(sep + 1);
    if (!hash || password.length === 0) continue;
    pairs.push({ hash, password });
  }
  return pairs;
}

/**
 * Свести найденные пары к контракту результата.
 *
 * Обратная совместимость: для одиночного режима (`hashCount === 1`) по-прежнему
 * заполняются `found`/`password`; hashfile-режим отдаёт массив `foundHashes`
 * (и `found=true`, если есть хоть одна пара).
 */
export function summarizeFindings(
  findings: readonly FoundHashPair[],
  hashCount: number,
): Pick<HashcatResult, "found" | "password" | "foundHashes"> {
  if (findings.length === 0) return { found: false };
  if (hashCount <= 1) {
    return {
      found: true,
      password: findings[0].password,
      foundHashes: [...findings],
    };
  }
  return { found: true, foundHashes: [...findings] };
}

/**
 * Собрать argv hashcat для чанка (ЧИСТАЯ функция — используется и в тестах,
 * hashcat при этом не запускается).
 *
 * Одиночный режим (по умолчанию): `-m <mode> -a 3 <hashValue> <mask> ...`.
 * Hashfile-режим (`chunk.hasHashList`): вместо хеша передаётся ФАЙЛ со списком
 * (`-m <mode> <hashfile> -a 3 <mask> --skip --limit --outfile <tmp>
 * --outfile-format 1,2`). Прогресс/keyspace считаются по маске — без изменений.
 */
export function buildHashcatArgs(
  chunk: Chunk,
  options: HashcatRunOptions,
): string[] {
  const useHashfile = chunk.hasHashList === true;
  if (useHashfile && (!chunk.hashFile || !chunk.outfilePath)) {
    throw new Error(
      "[HASHCAT] hashfile-режим требует hashFile и outfilePath в чанке",
    );
  }
  const target = useHashfile ? chunk.hashFile! : chunk.hashValue;

  return [
    "-m",
    chunk.hashType.toString(),
    "-a",
    "3",
    target,
    chunk.mask,
    "--skip",
    chunk.skip.toString(),
    "--limit",
    chunk.limit.toString(),
    // Hashfile-режим: hashcat пишет найденные пары `hash:plain` в файл,
    // который воркер читает инкрементально. ВАЖНО: `--outfile-format 2`
    // означает ТОЛЬКО plain (без хеша) — проверено на hashcat 7.1.2, и тогда
    // parseOutfileLines не может сопоставить пароль хешу. Формат 1,2 = hash+plain.
    ...(useHashfile
      ? ["--outfile", chunk.outfilePath!, "--outfile-format", "1,2"]
      : []),
    "--status",
    "--status-json",
    "--status-timer",
    "10",
    // Potfile: локальный potfile воркера («капитал») → --potfile-path,
    // иначе potfile отключаем. --restore-disable — всегда.
    ...(options.potfilePath
      ? ["--potfile-path", options.potfilePath]
      : ["--potfile-disable"]),
    "--restore-disable",
    // Уникальная сессия на чанк (см. комментарий в run()).
    "--session",
    `hc_chunk_${chunk.id.slice(0, 8)}`,
    "--quiet",
    // ── Настройки из конфигурации воркера ──
    ...(options.deviceTypes.length > 0
      ? ["-D", options.deviceTypes.join(",")]
      : []),
    ...(options.deviceIds.length > 0
      ? ["-d", options.deviceIds.join(",")]
      : []),
    ...(options.workloadProfile !== null
      ? ["-w", options.workloadProfile.toString()]
      : []),
    ...(options.force ? ["--force"] : []),
    ...options.extraArgs,
  ];
}

/**
 * Исключение, выбрасываемое при сбое GPU (exit code 255 без признаков
 * конфликта процессов). Сигнализирует о том, что GPU в нерабочем состоянии
 * и требуется восстановление.
 */
export class HashcatGpuError extends Error {
  public readonly exitCode = 255;
  constructor(stderr: string) {
    super(`GPU or Instance error (exit code 255): ${stderr.trim()}`);
    this.name = "HashcatGpuError";
  }
}

/**
 * Ошибка КОНФИГУРАЦИИ hashcat (неверные входные данные/аргументы): например,
 * «Token length exception» (битый хеш), «No hashes loaded», «Syntax error in
 * mask». hashcat возвращает для них exit code 255 — ТОТ ЖЕ код, что и при сбое
 * GPU/инстанса. Без отдельного различения такие ошибки ошибочно помечали
 * воркер как degraded («Ошибка GPU») и блокировали повторный тестовый чанк.
 *
 * Это НЕ сбой аппаратуры: повтор того же чанка с теми же данными бесполезен,
 * пока оператор не исправит хеш/маску/аргументы.
 */
export class HashcatConfigError extends Error {
  public readonly exitCode = 255;
  constructor(detail: string) {
    super(`Ошибка конфигурации hashcat (exit code 255): ${detail.trim()}`);
    this.name = "HashcatConfigError";
  }
}

/**
 * Признаки ошибки КОНФИГУРАЦИИ/ВХОДНЫХ ДАННЫХ в выводе hashcat (а не сбоя
 * GPU/инстанса). Используются, чтобы отличить usage/input-ошибки от реального
 * сбоя аппаратуры при одном и том же exit code 255.
 */
const HASHCAT_CONFIG_ERROR_MARKERS = [
  "No hashes loaded",
  "Token length exception",
  "Syntax error in mask",
  "Separator unmatched",
  "Signature unmatched",
  "Invalid hash",
  "Invalid argument specified",
  "unrecognized option",
  "Unknown option",
  "Unknown hash-mode",
  "No matching hash-mode",
  // Несуществующий/неподдерживаемый hash-mode (hashcat не смог загрузить
  // module_<mode>.so или отверг номер режима). Иначе такой exit 255 ошибочно
  // классифицировался бы как сбой GPU и деградировал воркер.
  "Invalid -m (hash type) value",
  "does not exist in the official repository",
  "cannot open shared object file",
];

/** true — вывод hashcat содержит признак ошибки конфигурации/входных данных. */
function hasHashcatConfigErrorMarker(output: string): boolean {
  return HASHCAT_CONFIG_ERROR_MARKERS.some((marker) => output.includes(marker));
}

export class BunHashcatRunner implements HashcatRunner {
  private process: Bun.Subprocess | null = null;
  private previousProcessExited: Promise<void> = Promise.resolve();
  private processGeneration = 0;
  private abortGeneration: number | null = null;
  /** Актуальные настройки запуска hashcat (из конфигурации воркера). */
  private options: HashcatRunOptions = {
    deviceTypes: [],
    deviceIds: [],
    workloadProfile: null,
    force: false,
    extraArgs: [],
    potfilePath: undefined,
  };

  /** Установить настройки запуска; применяются со следующего чанка. */
  setOptions(options: HashcatRunOptions): void {
    this.options = {
      deviceTypes: [...options.deviceTypes],
      deviceIds: [...options.deviceIds],
      workloadProfile: options.workloadProfile,
      force: options.force,
      extraArgs: [...options.extraArgs],
      // Локальный potfile воркера («капитал») — иначе hashcat терял бы
      // --potfile-path со следующего чанка (был пропущен при копировании).
      potfilePath: options.potfilePath,
    };
  }

  async *run(
    chunk: Chunk,
  ): AsyncGenerator<HashcatProgress, HashcatResult, undefined> {
    // ИТЕРАЦИИ (префикс hc*): сырые значения hashcat — progress[0]/progress[1].
    // Прогресс hashcat считает РЕАЛЬНЫЕ ИТЕРАЦИИ (единиц работы, включая
    // оптимизации вроде AVX), поэтому они могут сильно превышать число
    // проверенных хешей/кандидатов.
    // КАНДИДАТЫ: реальные проверяемые строки (chunk.skip/chunk.limit/position —
    // в кандидатах). multiplier — во сколько раз счётчик hashcat больше числа
    // кандидатов: кандидаты = hcIterations / multiplier.
    let hcProgressStart: number | null = null; // первый current (итерации)
    let hcProgressEnd: number | null = null; // последний current (итерации)
    let hcTotalIterations: number | null = null; // progress[1] (итерации)
    let multiplier = 1; // во сколько раз счётчик прогресса hashcat больше позиции keyspace
    // (mode 1700 CPU ≈ 1000; итог: position_hashes = current / multiplier)
    // Hashfile-режим (список хешей) — находим пары в outfile, а не в stdout.
    const chunkHasHashList = chunk.hasHashList === true;

    await this.previousProcessExited;
    const startTime = Date.now();

    // Разрешаем hashcat через hashcatLocator: он находит встроенный hashcat
    // в релизном бандле рядом с воркером, уважает HASHCAT_BIN и падает в
    // hashcat из PATH (dev-режим / Docker).
    const hashcatBin = resolveHashcatBinary();

    // Аргументы собираются ЧИСТОЙ функцией (см. buildHashcatArgs): сюда
    // добавляется ветка hashfile-режима (`--outfile`, `--outfile-format 1,2`).
    // Уникальная сессия на чанк (`--session hc_chunk_<id>`) — внутри билдера:
    // hashcat не стартует, если с той же сессией живёт другой инстанс
    // («Already an instance», exit 255), а chunk.id глобально уникален.
    const args = buildHashcatArgs(chunk, this.options);

    workerLogger.info("[HASHCAT] Spawning:", hashcatBin, args.join(" "));

    // Each run() call gets a unique generation ID. A stale abort() from
    // a previous task will have a different generation and will be ignored.
    const currentGeneration = ++this.processGeneration;
    // Clear any stale abort that might target an older generation
    if (
      this.abortGeneration !== null &&
      this.abortGeneration < currentGeneration
    ) {
      this.abortGeneration = null;
    }

    // Фиксируем процесс и его promise выхода в локальных переменных:
    // this.process может быть перезаписан следующим запуском, поэтому читать
    // streams и ждать exit нужно именно по локальной ссылке (защита от гонок).
    const proc = Bun.spawn([hashcatBin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "pipe",
    });
    this.process = proc;
    const procExited = proc.exited;

    // Проверяем, что stdin — это объект с методом end, а не файловый дескриптор
    if (
      proc.stdin &&
      typeof proc.stdin === "object" &&
      "end" in proc.stdin
    ) {
      (proc.stdin as { end: () => void }).end();
    }

    const stdout = proc.stdout;
    const stderr = proc.stderr;
    if (!stdout) throw new Error("[HASHCAT] Failed to get stdout");
    if (!stderr) throw new Error("[HASHCAT] Failed to get stderr");

    this.previousProcessExited = procExited
      .then((code) =>
        workerLogger.info(`[HASHCAT] Process exited with code ${code}`),
      )
      .catch((err) => console.error("[HASHCAT] Process exit error:", err));

    const progress: HashcatProgress[] = [];
    let found = false;
    let password: string | undefined;

    // Получаем reader для stderr, если это ReadableStream
    const stderrReader =
      typeof stderr === "object" && "getReader" in stderr
        ? (stderr as ReadableStream<Uint8Array<ArrayBuffer>>).getReader()
        : (() => {
            throw new Error("stderr is not a stream");
          })();
    const decoder = new TextDecoder();
    let stderrBuffer = "";

    // Получаем reader для stdout, если это ReadableStream
    const stdoutReader =
      typeof stdout === "object" && "getReader" in stdout
        ? (stdout as ReadableStream<Uint8Array<ArrayBuffer>>).getReader()
        : (() => {
            throw new Error("stdout is not a stream");
          })();
    let stdoutBuffer = "";
    // ВАЖНО: stdoutBuffer/stderrBuffer выше — это только НЕЗАВЕРШЁННЫЙ хвост
    // последней строки (processData возвращает remainder, а полные строки
    // разбираются и «выбрасываются»). Для диагностики/классификации ошибок
    // нужен ПОЛНЫЙ вывод — копим его отдельно.
    let stdoutAll = "";
    let stderrAll = "";
    let stdoutDone = false;
    let stderrDone = false;

    // ── Hashfile-режим: инкрементальное чтение outfile ──
    // hashcat пишет найденные пары `hash:password` в --outfile по мере находок.
    // Файл перечитывается на каждом status-тике и ОДИН раз по завершении;
    // читаем только новые БАЙТЫ (offset), неполную строку держим до следующего
    // чтения. Дубли по хешу отбрасываются.
    const outfileFindings = new Map<string, FoundHashPair>();
    let outfileReadOffset = 0;
    let outfilePending: Buffer = Buffer.alloc(0);

    const recordFindings = (pairs: readonly FoundHashPair[]): void => {
      for (const pair of pairs) {
        if (!outfileFindings.has(pair.hash)) outfileFindings.set(pair.hash, pair);
      }
    };

    const readOutfileIncrement = (flush = false): void => {
      if (!chunk.hasHashList || !chunk.outfilePath) return;
      try {
        if (existsSync(chunk.outfilePath)) {
          const buffer = readFileSync(chunk.outfilePath);
          // Файл мог быть пересоздан/обрезан — начинаем сначала.
          if (buffer.length < outfileReadOffset) {
            outfileReadOffset = 0;
            outfilePending = Buffer.alloc(0);
          }
          if (buffer.length > outfileReadOffset) {
            const slice = buffer.subarray(outfileReadOffset);
            outfileReadOffset = buffer.length;
            const combined = Buffer.concat([outfilePending, slice]);
            const lastNewline = combined.lastIndexOf(0x0a);
            if (lastNewline >= 0) {
              const complete = combined.subarray(0, lastNewline + 1).toString("utf8");
              outfilePending = combined.subarray(lastNewline + 1);
              recordFindings(parseOutfileLines(complete));
            } else {
              outfilePending = combined;
            }
          }
        }
      } catch (err) {
        workerLogger.debug(
          `[HASHCAT] Не удалось прочитать outfile ${chunk.outfilePath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      // По завершении парсим и «хвост» без перевода строки.
      if (flush && outfilePending.length > 0) {
        recordFindings(parseOutfileLines(outfilePending.toString("utf8")));
        outfilePending = Buffer.alloc(0);
      }
    };

    /** Итоговые находки чанка (после чтения хвоста outfile). */
    const collectFindings = (): FoundHashPair[] => {
      readOutfileIncrement(true);
      return [...outfileFindings.values()];
    };

    /** Удалить временный outfile (он больше не нужен после чанка). */
    const cleanupOutfile = (): void => {
      if (!chunkHasHashList || !chunk.outfilePath) return;
      try {
        if (existsSync(chunk.outfilePath)) unlinkSync(chunk.outfilePath);
      } catch {
        // не критично: TTL-очистка каталога outfiles не предусмотрена,
        // но файл уникален на чанк и не влияет на работу.
      }
    };

    /**
     * Shared helper to parse STATUS lines from any buffer.
     * Returns:
     *  - remainder: incomplete trailing line
     *  - parsedProgress: newly parsed progress objects (caller must yield)
     *  - foundHash / hashPassword: if a cracked password was found
     */
    const parseStatusLines = (
      source: string,
      buffer: string,
    ): {
      remainder: string;
      parsedProgress: HashcatProgress[];
      foundHash: boolean;
      hashPassword: string | undefined;
    } => {
      const parsedProgress: HashcatProgress[] = [];
      let localFound = false;
      let localPassword: string | undefined;

      const lines = buffer.split("\n");
      const remainder = lines.pop() || "";
      for (const line of lines) {
        // Check for JSON status lines from hashcat --status-json
        // Hashcat outputs JSON like: { "status": 5, "progress": [10, 10], "devices": [{ "speed": 3611, "temp": 52 }], ... }
        // Note: the key is "status" (lowercase, numeric), not "STATUS" (uppercase string)
        if (line.startsWith("{")) {
          try {
            const parsed = JSON.parse(line);
            // Check if this looks like a status message (has "status" number field)
            if (
              typeof parsed.status === "number" &&
              Array.isArray(parsed.progress)
            ) {
              const current = parsed.progress[0];
              const end = parsed.progress[1];

              // Hashcat может возвращать прогресс с множителем (например, x1000
              // для векторизации mode 1700), а chunk.skip/chunk.limit — это
              // КАНДИДАТЫ без множителя. Множитель вычисляем ОДИН раз из первого
              // статус-отчёта как progress[1] / ИСТИННЫЙ keyspace задачи
              // (chunk.totalKeyspace). Делить на (skip+limit) НЕЛЬЗЯ: чанк может
              // не покрывать весь keyspace → множитель завышался (mult:10 и
              // overhead 94530x на `?d?d`).

              // Первый статус-отчёт: запоминаем начальную позицию и total.
              if (hcProgressStart === null) {
                hcProgressStart = current;
                hcTotalIterations = end;

                // Опорный размер — ЧАНК в КАНДИДАТАХ (limit × loopSize):
                // progress[1] это верхняя граница именно чанка (в итерациях).
                const chunkSpan = chunk.candidateSpan;
                if (chunkSpan > 0) {
                  multiplier = computeMultiplier(end, chunkSpan);
                }
                workerLogger.debug(
                  `Detected hashcat multiplier (iterations per candidate): ${multiplier} ` +
                    `(current=${current}, end=${end}, chunkSpan=${chunkSpan}, ` +
                    `loopSize=${chunk.loopSize}, skip=${chunk.skip}, limit=${chunk.limit})`,
                );
              }
              hcProgressEnd = current;

              // Процент чанка по КАНДИДАТАМ: (current - start)/multiplier / limit.
              // Кламп 0..100 — при mult>1 и переполнении счётчика >100 не уходит,
              // к концу чанка ровно 100.
              const percentage = computeChunkPercentage(
                current,
                // Стартовая координата чанка в ИТЕРАЦИЯХ. chunk.skip — в ЦИКЛАХ,
                // поэтому в кандидатах это skip × loopSize, а в итерациях —
                // ещё × multiplier. progress[0]/multiplier — КАНДИДАТЫ.
                chunk.candidateSkip * multiplier,
                chunk.candidateSpan,
                multiplier,
              );
              // Абсолютная позиция в keyspace в КАНДИДАТАХ (итерации / multiplier).
              const currentHashes = current / multiplier;

              const prog: HashcatProgress = {
                // Скорость hashcat — ИТЕРАЦИИ/с (H/s hashcat; не путать с канд./с).
                hcSpeed: parsed.devices?.[0]?.speed ?? 0,
                temperature: parsed.devices?.[0]?.temp ?? 0,
                percentage,
                // Абсолютная позиция в keyspace в КАНДИДАТАХ.
                position: currentHashes,
                multiplier,
                chunkId: chunk.id,
              };

              workerLogger.debug(
                `hcProgressStart=${hcProgressStart} current=${current} hcProgressEnd=${hcProgressEnd} hcTotalIterations=${hcTotalIterations} skip=${chunk.skip} limit=${chunk.limit} currentHashes=${currentHashes} percentage=${percentage}`,
              );

              parsedProgress.push(prog);
              progress.push(prog);

              workerLogger.debug(
                `[HASHCAT PROGRESS FROM ${source}]`,
                JSON.stringify({
                  ...prog,
                  percentage: prog.percentage.toFixed(1),
                  chunkId: prog.chunkId.slice(-4),
                }),
              );
            }
          } catch (err) {
            // Not JSON or not a status line — skip silently
          }
        }

        // Also check for cracked passwords hash:password
        // ФИКС (bcrypt и прочие «не-hex» режимы): potfile-строка найденного
        // пароля для hex-хешей (MD5/SHA-256/...) выглядит как "ab12…:пароль",
        // а для bcrypt (mode 3200) hashcat печатает "$2b$05$…:пароль". Старое
        // регулярное выражение ловило ТОЛЬКО hex-префикс, поэтому findings по
        // bcrypt молча терялись воркером: чанк отрабатывался «без результата»,
        // задача завершалась COMPLETED без находки и без PoR-выплаты. Это НЕ
        // меняет бизнес-логику compute-ядра — это расширение парсера проводника
        // (driven-адаптер воркера): добавлен суффикс |\$[^:]+ для строк,
        // начинающихся с "$" (bcrypt/argon2 и пр.). Сервисные строки hashcat
        // (Session/Hash.Target/Candidates/[s]tatus …) этим шаблоном не матчатся.
        const crackedMatch = line.match(/^([a-f0-9]+|\$[^:]+):(.+)$/);
        if (crackedMatch) {
          localFound = true;
          localPassword = crackedMatch[2];
        }
      }

      return {
        remainder,
        parsedProgress,
        foundHash: localFound,
        hashPassword: localPassword,
      };
    };

    /**
     * Process a chunk of data from a stream: append to buffer, parse lines,
     * yield progress, return remainder.
     */
    const processData = (
      source: string,
      chunk: string,
      buffer: string,
    ): string => {
      buffer += chunk;

      // Debug: log raw output
      workerLogger.debug(`[HASHCAT ${source} RAW]`, chunk);

      const parsed = parseStatusLines(source, buffer);
      buffer = parsed.remainder;

      // Yield newly parsed progress
      for (const p of parsed.parsedProgress) {
        // Can't yield from within a regular function, so we push
        // into a shared array that the caller will yield.
        pendingProgress.push(p);
      }

      // Hashfile-режим: каждый STATUS-тик — повод дочитать outfile (находки
      // появляются в файле независимо от stdout). Одиночный режим работает
      // как раньше — пароль из stdout/potfile-строки.
      if (parsed.parsedProgress.length > 0) readOutfileIncrement();
      if (!chunkHasHashList && parsed.foundHash && parsed.hashPassword) {
        found = true;
        password = parsed.hashPassword;
      }

      return buffer;
    };

    // Array to collect progress yielded from processData (since we can't yield from a non-generator)
    const pendingProgress: HashcatProgress[] = [];

    // Тип элемента, который возвращает reader.read() (значение | done).
    type StreamRead = Awaited<ReturnType<typeof stdoutReader.read>>;
    // «Висящие» чтения потоков: переиспользуются между итерациями, чтобы не
    // терять данные проигравшего гонку read() (см. ниже).
    let stdoutPending: Promise<StreamRead> | null = null;
    let stderrPending: Promise<StreamRead> | null = null;

    /** Разобрать кусок потока и вернуть накопленные progress-события. */
    const handleStreamChunk = (
      source: "STDOUT" | "STDERR",
      text: string,
    ): HashcatProgress[] => {
      if (source === "STDOUT") {
        stdoutAll += text;
        stdoutBuffer = processData("STDOUT", text, stdoutBuffer);
      } else {
        stderrAll += text;
        stderrBuffer = processData("STDERR", text, stderrBuffer);
      }
      const parsed = [...pendingProgress];
      pendingProgress.length = 0;
      if (
        source === "STDERR" &&
        (text.includes("Error") || text.includes("ERROR"))
      ) {
        console.error("[HASHCAT STDERR]", text.trimEnd());
      }
      return parsed;
    };

    try {
      // Read both streams concurrently until both are done
      while (!stdoutDone || !stderrDone) {
        // Only abort if the abort matches THIS generation (not a stale one)
        if (
          this.abortGeneration !== null &&
          this.abortGeneration === currentGeneration
        ) {
          workerLogger.info(
            `[HASHCAT] Abort signal matches generation ${currentGeneration}, killing process`,
          );
          proc.kill();
          const hashesProcessed =
            hcProgressStart !== null && hcProgressEnd !== null
              ? computeDoneCandidates(
                  hcProgressEnd,
                  chunk.candidateSkip,
                  multiplier,
                  chunk.candidateSpan,
                )
              : chunk.candidateSpan;
          // Прерванный чанк: уже найденные (до abort) пары не теряем.
          const findings = collectFindings();
          cleanupOutfile();
          return {
            ...summarizeFindings(findings, chunk.hashCount ?? 1),
            progress,
            elapsedMs: Date.now() - startTime,
            hashesProcessed,
          };
        }

        // Держим по одному «висящему» read() на поток и переиспользуем его,
        // пока он не разрешится. Нельзя делать Promise.race() на СВЕЖИХ
        // читателях каждую итерацию: проигравший гонку read() остаётся висеть
        // и ПОГЛОЩАЕТ следующий кусок данных, который уже никто не обработает
        // (буферы ошибок оказывались пустыми: «exit code 255:» без текста).
        if (!stdoutDone && !stdoutPending) stdoutPending = stdoutReader.read();
        if (!stderrDone && !stderrPending) stderrPending = stderrReader.read();

        const races: Promise<{
          source: "STDOUT" | "STDERR";
          result: StreamRead;
        }>[] = [];
        if (stdoutPending) {
          races.push(
            stdoutPending.then((result) => ({
              source: "STDOUT" as const,
              result,
            })),
          );
        }
        if (stderrPending) {
          races.push(
            stderrPending.then((result) => ({
              source: "STDERR" as const,
              result,
            })),
          );
        }
        if (races.length === 0) break;

        const winner = await Promise.race(races);
        if (winner.source === "STDOUT") {
          stdoutPending = null;
        } else {
          stderrPending = null;
        }

        if (winner.result.done) {
          if (winner.source === "STDOUT") stdoutDone = true;
          else stderrDone = true;
          continue;
        }

        const text = decoder.decode(winner.result.value, { stream: true });
        for (const p of handleStreamChunk(winner.source, text)) {
          yield p;
        }
      }

      // Дополнительная проверка: пароль может быть в stderr. Для hashfile-режима
      // источник истины — outfile (паролей много, `password` не используется).
      if (!chunkHasHashList && !found) {
        const stderrLines = stderrBuffer.split("\n");
        for (const line of stderrLines) {
          const crackedMatch = line.match(/^([a-f0-9]+):(.+)$/);
          if (crackedMatch) {
            found = true;
            password = crackedMatch[2];
            break;
          }
        }
      }
    } finally {
      const exitCode = await procExited;

      workerLogger.info(`[HASHCAT] Final exit code: ${exitCode}`);

      // Обработка SIGTERM (код 143)
      if (exitCode === 143 && this.abortGeneration !== currentGeneration) {
        throw new Error(
          `[HASHCAT] Process killed by SIGTERM (exit code 143). Args: ${args.join(" ")}`,
        );
      }

      // Check "Already an instance" BEFORE checking for GPU error.
      // "Already an instance" means another hashcat process is still running
      // and this one couldn't start — it's a process conflict, NOT a GPU error.
      // It should be handled transparently (return chunk exhausted, let server reassign).
      if (
        (exitCode === 255 || exitCode >= 2) &&
        stderrAll.includes("Already an instance")
      ) {
        console.warn(
          "[HASHCAT] Previous instance detected, chunk may need to be retried",
        );
        const hashesProcessed =
          hcProgressStart !== null && hcProgressEnd !== null
            ? computeDoneCandidates(
                hcProgressEnd,
                chunk.candidateSkip,
                multiplier,
                chunk.candidateSpan,
              )
            : chunk.candidateSpan;
        const findings = collectFindings();
        cleanupOutfile();
        return {
          ...summarizeFindings(findings, chunk.hashCount ?? 1),
          progress,
          elapsedMs: Date.now() - startTime,
          hashesProcessed,
        };
      }

      // Конфигурационная ошибка hashcat (битый хеш, неверная маска/аргументы):
      // hashcat использует exit code 255 и для usage/input-ошибок, и для сбоев
      // GPU/инстанса. Различаем по диагностическому выводу — иначе «неправильный»
      // тестовый чанк ошибочно помечал воркер как degraded («Ошибка GPU») и
      // блокировал повторный тест. Проверяем ДО GPU-ошибки.
      const diagnostics = `${stdoutAll}\n${stderrAll}`;
      if (
        (exitCode === 255 || exitCode >= 2) &&
        this.abortGeneration !== currentGeneration &&
        hasHashcatConfigErrorMarker(diagnostics)
      ) {
        throw new HashcatConfigError(diagnostics);
      }

      // GPU error — exit code 255 with no "Already an instance" match
      if (exitCode === 255 && this.abortGeneration !== currentGeneration) {
        throw new HashcatGpuError(stderrAll);
      }

      if (exitCode >= 2 && this.abortGeneration !== currentGeneration) {
        if (stderrAll.includes("No hashes loaded")) {
          console.error(
            "[HASHCAT] No hashes loaded. Check arguments:",
            args.join(" "),
          );
        }
        throw new Error(
          `Hashcat exited with code ${exitCode}: ${stderrAll.trim()}`,
        );
      }

      if (exitCode === 1) {
        workerLogger.info("[HASHCAT] Chunk exhausted, password not found");
      }
      if (exitCode === 0 && !found) {
        workerLogger.info("[HASHCAT] Chunk completed without finding password");
      }
      if (exitCode === 0 && found) {
        workerLogger.info(`[HASHCAT] Success. Password found: ${password}`);
      }
    }

    // Если были прогресс-отчёты — считаем отработанные КАНДИДАТЫ по АБСОЛЮТНОЙ
    // позиции (current/multiplier - skip). Если отчётов не было — chunk.candidateSpan (кандидаты).
    const hashesProcessed =
      hcProgressStart !== null && hcProgressEnd !== null
        ? computeDoneCandidates(
            hcProgressEnd,
            chunk.candidateSkip,
            multiplier,
            chunk.candidateSpan,
          )
        : chunk.candidateSpan;

    // hashfile-режим: находки берём из outfile (с добором «хвоста»),
    // одиночный режим — найденный в stdout potfile-пароль (как раньше).
    const findings = collectFindings();
    cleanupOutfile();
    if (chunkHasHashList) {
      return {
        ...summarizeFindings(findings, chunk.hashCount ?? 1),
        progress,
        elapsedMs: Date.now() - startTime,
        hashesProcessed,
      };
    }
    return {
      found,
      password,
      foundHashes: findings.length > 0 ? findings : undefined,
      progress,
      elapsedMs: Date.now() - startTime,
      hashesProcessed,
    };
  }

  async abort(): Promise<void> {
    const currentGen = this.processGeneration;
    this.abortGeneration = currentGen;

    workerLogger.info(
      `[HASHCAT] abort() called – setting abortGeneration=${currentGen}`,
    );

    if (this.process) {
      // Only kill the process if it matches the generation we want to abort.
      // This prevents a stale abort() from killing a newly spawned process
      // for a different task/chunk.
      if (currentGen === this.processGeneration) {
        workerLogger.info(
          `[HASHCAT] Sending SIGTERM to process (gen=${currentGen})`,
        );
        this.process.kill("SIGTERM");
      } else {
        workerLogger.info(
          `[HASHCAT] Skipping kill – process already advanced to gen=${this.processGeneration}`,
        );
      }
    }
  }
}
