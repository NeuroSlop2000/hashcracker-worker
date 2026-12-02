import { WebSocketClientAdapter } from "./adapters/driving/websocket/client";
import {
  BunHashcatRunner,
  HashcatGpuError,
  HashcatConfigError,
} from "./adapters/driven/hashcat/BunHashcatRunner";
import { HashcatLocalTestRunner } from "./adapters/driven/hashcat/HashcatLocalTestRunner";
import { HashcatDeviceEnumerator } from "./adapters/driven/hashcat/HashcatDeviceEnumerator";
import { WorkerConfigFileStore } from "./adapters/driven/config/WorkerConfigFileStore";
import { type WorkerConfig } from "../shared/workerConfig";
import { ExecuteChunkUseCase } from "./usecases/executeChunk";
import { Chunk } from "./domain/entities";
import { HashcatResult } from "./ports/HashcatRunner";
import {
  ServerMessage,
  ChunkPayload,
  HASHLIST_RESULT_BATCH_SIZE,
  FoundHashPair,
} from "../shared/types";
import {
  formatChunkLabel,
  formatChunkPosition,
  parseChunkLabel,
} from "../shared/chunkLabel";
import { workerLogger } from "../shared/logger";
import { isWithinSchedule, weekdayIndex } from "../shared/schedule";
import {
  WorkerWebUiServer,
  resolveWebUiDir,
} from "./adapters/driven/webui/WorkerWebUiServer";
import { OrchestratorOrdersApi } from "./adapters/driven/orders/OrchestratorOrdersApi";
import { OrchestratorPoolApi } from "./adapters/driven/pool/OrchestratorPoolApi";
import {
  WebUiSnapshot,
  WebUiChunkInfo,
  WebUiProgress,
  WebUiFound,
  WebUiError,
  WebUiWorkerStatus,
  WebUiTestRun,
  WebUiTestChunkRequest,
  WebUiDevicesState,
} from "../shared/webUiProtocol";

// ── Decentralized potfile: локальный potfile воркера + синхронизация через релей ──
import { existsSync, mkdirSync, unlinkSync } from "fs";
import {
  DEFAULT_ROYALTY_PERCENT,
  NewPotfileFinding,
} from "../shared/potfile";
// Единый источник адресов оркестратора: в проде — hashcracker.ru за Caddy
// (`wss://hashcracker.ru/ws`, REST `https://hashcracker.ru`), в dev — localhost
// (`ws://localhost:8080`, `http://localhost:9090`). Режим — `ORCHESTRATOR_ENV`
// (или `NODE_ENV`); явные `WS_SERVER_URL`/`ORCHESTRATOR_HTTP_URL` приоритетнее.
import {
  defaultOrchestratorWsUrl,
  orchestratorHttpBaseFromWsUrl,
  isProductionOrchestrator,
} from "../shared/orchestratorUrls";
import {
  POTFILE_SHARD_COUNT_ENV,
  resolvePotfileShardCount,
} from "../shared/potfileShard";
import { createPotfileStore } from "./adapters/driven/potfile/PotfileStoreFactory";
import { Ed25519PotfileSigner } from "./adapters/driven/potfile/Ed25519PotfileSigner";
import { HttpPotfileSyncClient } from "./adapters/driven/potfile/HttpPotfileSyncClient";
import { PotfileSyncService } from "./adapters/driven/potfile/PotfileSyncService";
import {
  resolveWorkerDataDir,
  resolveHashcatPotfilePath,
  resolveWorkerKeyPath,
  hasExplicitWorkerDataDir,
} from "./adapters/driven/potfile/paths";
import {
  HashListCache,
  HashListError,
  resolveHashOutfilePath,
} from "./adapters/driven/hashlist/HashListCache";

// URL оркестратора по умолчанию: из окружения; конфигурация воркера может
// переопределить его (`wsServerUrl` в worker.config.json).
// ПРОД: `wss://hashcracker.ru/ws`; DEV: `ws://localhost:8080` (см. shared/orchestratorUrls).
const ENV_WS_SERVER_URL = defaultOrchestratorWsUrl();
// Реальный env (если задан): trim + убрать хвостовые слэши. Пустая строка =
// переменная не задана (в отличие от старого кода, где подставлялся дефолт
// сразу на уровне модуля, из-за чего условие `orig === ENV_ORCH_HTTP_URL`
// было истинно ВСЕГДА и явный env игнорировался — воркер уходил на
// ws-производный http://…:9090 → ECONNREFUSED → нет apiKey → WS 401).
const ENV_ORCH_HTTP_URL = (process.env.ORCHESTRATOR_HTTP_URL ?? "")
  .trim()
  .replace(/\/+$/, "");
const WEBUI_PORT = Number(process.env.WEBUI_PORT || 9999);

// ── Конфигурация воркера ─────────────────────────────────────────────────────
// JSON-файл в папке сборки (worker.config.json). Редактируется через веб-
// интерфейс воркера; изменения применяются сразу (следующий чанк — для hashcat).
const configStore = new WorkerConfigFileStore();
configStore.startWatching();

/** Эффективный URL оркестратора: приоритет у конфигурации, затем env/дефолт. */
function effectiveWsUrl(): string {
  const fromConfig = configStore.getConfig().wsServerUrl.trim();
  return fromConfig || ENV_WS_SERVER_URL;
}

/**
 * Эффективный базовый URL REST-API оркестратора (для регистрации воркера).
 * Приоритет: `orchHttpUrl` из конфигурации → env `ORCHESTRATOR_HTTP_URL` →
 * вывод из wsServerUrl: ПРОД `wss://hashcracker.ru/ws` → `https://hashcracker.ru`
 * (без порта, REST проксируется Caddy по `/api/*`), DEV `ws://localhost:8080`
 * → `http://localhost:9090`.
 */
function effectiveHttpUrl(): string {
  const fromConfig = configStore.getConfig().orchHttpUrl.trim();
  if (fromConfig) return fromConfig.replace(/\/+$/, "");
  // Явно заданный env ORCHESTRATOR_HTTP_URL используем напрямую (например,
  // в Docker — http://server:3000). Раньше фолбэк срабатывал всегда из-за
  // сравнения `orig === ENV_ORCH_HTTP_URL`, которое после trim/replace
  // неизменно истинно → воркер шёл на ws-производный http://…:9090.
  if (ENV_ORCH_HTTP_URL) return ENV_ORCH_HTTP_URL;
  // Фолбэк (env не задан): вывести из wsServerUrl (prod↔dev осознанно; при
  // невалидном URL — дефолт текущего окружения).
  return orchestratorHttpBaseFromWsUrl(effectiveWsUrl());
}

/**
 * Зарегистрировать воркера и сохранить workerId+apiKey в конфигурацию.
 * Регистрация выполняется ПРИ КАЖДОМ старте (самоисцеление) и идемпотентна по
 * handle (WORKER_NAME или уже сохранённый workerId):
 *  - если сервер потерял аккаунт (in-memory identity обнуляется при пересоздании
 *    контейнера server), воркер получит свежий валидный ключ и НЕ «залипнет» на
 *    устаревшем (иначе — вечный цикл WS `[object ErrorEvent]`, сервер отвечает 401);
 *  - если ключ ещё валиден — аккаунт тот же, ключ обновляется (workerId стабилен);
 *  - если оркестратор недоступен по HTTP — сохраняем прежний ключ и идём дальше
 *    (воркер попробует WS; при следующем перезапуске регистрация повторится).
 * Возвращает актуальный WorkerConfig.
 */
async function registerWorkerIfNeeded(): Promise<WorkerConfig> {
  const cfg = configStore.getConfig();
  const url = effectiveHttpUrl();
  // Стабильный handle для идемпотентной регистрации: явное имя (WORKER_NAME)
  // либо уже сохранённый workerId (чтобы standalone после первого запуска не
  // плодил новые аккаунты при каждом старте). Если нет ни того, ни другого —
  // сервер создаст новый аккаунт (первый запуск), workerId запишется в конфиг.
  const handle = process.env.WORKER_NAME?.trim() || cfg.workerId.trim() || undefined;
  // Публичный ключ подписи потфайла отправляем УЖЕ при регистрации: при
  // пере-регистрации сервер ЗАМЕНЯЕТ сохранённый ключ аккаунта (это штатный
  // путь ротации — удалить worker_ed25519.json и перезапустить воркер, см.
  // scripts/rotate-worker-keys.sh). Ошибка получения ключа не должна ломать
  // регистрацию: тогда уходим без publicKey (старое поведение).
  let publicKey: string | undefined;
  try {
    publicKey = await potfileSigner.getPublicKeyBase64();
  } catch (err) {
    workerLogger.warn(
      `[AUTH] Не удалось получить публичный ключ Ed25519 для регистрации: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  try {
    const res = await fetch(`${url}/api/v1/workers/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: handle,
        ...(publicKey ? { publicKey } : {}),
      }),
    });
    if (res.ok) {
      const j = (await res.json()) as { workerId: string; apiKey: string };
      configStore.update({ workerId: j.workerId, apiKey: j.apiKey });
      workerLogger.info(
        `[AUTH] Воркер зарегистрирован: workerId=${j.workerId} (ключ сохранён в конфигурацию; publicKey=${
          publicKey ? `${publicKey.slice(0, 16)}…` : "не отправлен"
        })`,
      );
    } else {
      workerLogger.warn(
        `[AUTH] Оркестратор отклонил регистрацию (${res.status}). Задайте apiKey вручную в worker.config.json.`,
      );
    }
  } catch (err) {
    workerLogger.warn(
      `[AUTH] Не удалось зарегистрировать воркера (${err}). Использую сохранённый ключ (если есть); повтор при следующем перезапуске.`,
    );
  }
  return configStore.getConfig();
}

// ── Ключ подписи потфайла (Ed25519) ─────────────────────────────────────────
// Каталог данных и ключ нужны ДО регистрации: публичный ключ передаётся в
// `POST /api/v1/workers/register`, и сервер при пере-регистрации ЗАМЕНЯЕТ
// сохранённый ключ аккаунта. Это штатный путь ротации скомпрометированного
// ключа: удалить `worker_ed25519.json` (scripts/rotate-worker-keys.sh) и
// перезапустить воркер — новый ключ создастся здесь и будет привязан к аккаунту.
mkdirSync(resolveWorkerDataDir(), { recursive: true });
// Диагностика «общего каталога»: несколько воркеров на одной машине (например,
// worker-1/worker-2 в docker-compose) ОБЯЗАНЫ иметь разный WORKER_DATA_DIR.
// Иначе они делят worker_ed25519.json (одинаковый publicKey → подписи находок
// неразличимы, ломаются роялти), potfile.db и hashcat.potfile (дубли шардов).
workerLogger.info(`[POTFILE] Каталог данных воркера: ${resolveWorkerDataDir()}`);
if (process.env.WORKER_NAME?.trim() && !hasExplicitWorkerDataDir()) {
  workerLogger.warn(
    `[POTFILE] WORKER_NAME=${process.env.WORKER_NAME.trim()}, но WORKER_DATA_DIR не задан — ` +
      `воркеры с общим каталогом конфигурации будут делить потфайл и ключ Ed25519. ` +
      `Задайте отдельный WORKER_DATA_DIR (или отдельный volume) на каждого воркера.`,
  );
}
const potfileSigner = new Ed25519PotfileSigner(resolveWorkerKeyPath());

// Регистрация (один раз) до создания WS-клиента: нужен API-ключ для handshake.
const registeredConfig = await registerWorkerIfNeeded();
const wsClient = new WebSocketClientAdapter(
  effectiveWsUrl(),
  registeredConfig.workerId.trim() || undefined,
  registeredConfig.apiKey.trim(),
);
// Диагностика адресов: в проде ожидаются wss://hashcracker.ru/ws и
// https://hashcracker.ru (Caddy), в dev — localhost:8080/9090.
workerLogger.info(
  `[CONFIG] Оркестратор (${isProductionOrchestrator() ? "production" : "development"}): ` +
    `WS=${effectiveWsUrl()}, REST=${effectiveHttpUrl()}`,
);
const runner = new BunHashcatRunner();
const executeChunkUseCase = new ExecuteChunkUseCase(runner);
// Кэш списков хешей (hashfile-режим): скачивается один раз по taskId,
// атомарно пишется в <WORKER_DATA_DIR>/hashes/<taskId>.txt, чистится по TTL
// (HASHLIST_TTL_MS, default 1 час) и при abort_task.
const hashListCache = new HashListCache({
  dataDir: resolveWorkerDataDir(),
  getApiKey: () =>
    configStore.getConfig().apiKey.trim() || registeredConfig.apiKey.trim(),
  getHttpUrl: () => effectiveHttpUrl(),
});
hashListCache.startTtlTimer();
// ЛОКАЛЬНАЯ проверка конфигурации hashcat (кнопка «Проверить конфигурацию»):
// два коротких запуска hashcat здесь же на воркере (`--keyspace` + мини-прогон
// ~1000 итераций). Оркестратор НЕ участвует: ни задач, ни чанков, ни депозитов,
// поэтому у сервера нет неоплаченной/неограниченной точки нагрузки.
const localTestRunner = new HashcatLocalTestRunner();
/** true — локальный тест уже выполняется (не запускаем второй параллельно). */
let localTestInProgress = false;

// ── Decentralized potfile ─────────────────────────────────────────────────────
// Локальный potfile воркера («капитал воркера»): SQLite `potfile.db`
// (SqlitePotfileStore, bun:sqlite; `POTFILE_STORE=json` — аварийный fallback),
// ключ воркера (Ed25519) для подписи находок и релей-синхронизация через сервер
// (`POST /api/v1/potfile/sync`). Хеши в локальном potfile hashcat пропускает
// через `--potfile-path`, поэтому известную находку воркер B не перебирает
// заново. Запись батчевая (транзакция пачки по таймеру/порогу), гарантированно
// коммитится при close()/SIGINT/SIGTERM; `hashcat.potfile` — append-only зеркало
// (полная пересборка только при его отсутствии/отставании).
// Каталог рабочих данных и ключ подписи уже подготовлены выше (перед регистрацией).
const hashcatPotfilePath = resolveHashcatPotfilePath();
// POTFILE_STORE=sqlite (по умолчанию) | json (аварийный fallback на время выката).
const potfile = createPotfileStore({ hashcatPotfilePath });
const potfileStore = potfile.store;
workerLogger.info(
  `[POTFILE] Хранилище: ${potfile.kind} (${potfile.location}); зеркало: ${hashcatPotfilePath}`,
);

/**
 * Эффективный HTTP base URL оркестратора (для potfile-sync REST).
 * `ORCHESTRATOR_API_URL` → вывод из текущего WS-адреса (prod↔dev осознанно:
 * `wss://hashcracker.ru/ws` → `https://hashcracker.ru`, `ws://localhost:8080`
 * → `http://localhost:9090`).
 */
function effectiveApiUrl(): string {
  const fromEnv = process.env.ORCHESTRATOR_API_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  return orchestratorHttpBaseFromWsUrl(wsClient.getServerUrl());
}

const potfileSyncClient = new HttpPotfileSyncClient(
  effectiveApiUrl,
  () => wsClient.getWorkerId(),
  () => wsClient.getApiKey(),
  // Публичный ключ Ed25519: сервер сохраняет его при первом sync и проверяет
  // подписи публикуемых находок (без этого публикации отклоняются).
  () => potfileSigner.getPublicKeyBase64(),
);
// Число шардов потфайла — env `POTFILE_SHARD_COUNT` (по умолчанию 256).
// ДОЛЖНО совпадать с серверным: при расхождении воркер пишет warn, а серверное
// значение из ответа sync используется для расчёта (чтобы не отбросить свои же
// записи). Свои шарды считаются по списку workerId, который сервер сообщает в
// ответе `POST /api/v1/potfile/sync` (поле `workers`) — отдельный обмен в
// handshake не нужен.
const POTFILE_SHARD_COUNT = resolvePotfileShardCount();
const potfileSyncService = new PotfileSyncService(
  potfileStore,
  potfileSyncClient,
  hashcatPotfilePath,
  {
    getWorkerId: () => wsClient.getWorkerId(),
    shardCount: POTFILE_SHARD_COUNT,
    // SQLite: append-only .pot-зеркало (без полной пересборки на каждую атаку).
    refreshMirror: () => potfile.refreshMirror(),
  },
);
workerLogger.info(
  `[POTFILE] Шардирование: shardCount=${POTFILE_SHARD_COUNT} (env ${POTFILE_SHARD_COUNT_ENV}); храню только свои шарды`,
);

/**
 * Подписать и опубликовать находку: сохранить в локальный potfile (дедеуп) и
 * отправить релею, чтобы другие воркеры узнали о пароле через синхронизацию.
 */
async function handlePotfileFinding(finding: NewPotfileFinding): Promise<void> {
  try {
    const unsigned = {
      hash: finding.hash,
      password: finding.password,
      hash_mode: finding.hash_mode,
      found_by: wsClient.getWorkerId(),
      royalty_percent: DEFAULT_ROYALTY_PERCENT,
    };
    const entry = await potfileSigner.sign(unsigned);
    await potfileSyncService.publish(entry);
    workerLogger.info(
      `[POTFILE] Находка подписана и сохранена (${finding.hash_mode}:${finding.hash})`,
    );
  } catch (err) {
    workerLogger.warn(
      `[POTFILE] Не удалось подписать/сохранить находку: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Пересобрать hashcat-потфайл из актуального локального potfile и (best-effort)
 * подтянуть дельту из сети. Вызывается перед запуском чанка — чтобы hashcat
 * сразу «увидел» известные хеши и не тратил на них время.
 */
function refreshPotfileForAttack(): void {
  // SQLite-хранилище держит hashcat-зеркало append-only: здесь только сбрасываем
  // батч и дописываем новые строки (полная пересборка — лишь если файла нет).
  void potfile
    .refreshMirror()
    .catch((err) =>
      workerLogger.warn(`[POTFILE] Ошибка обновления hashcat-потфайла: ${err}`),
    );
  // Публикуем свои находки и забираем чужую дельту (не блокируем атаку).
  if (orchestratorConnected) {
    void potfileSyncService.syncNow();
  }
}

/**
 * Обработчик «Проверить конфигурацию» из локального веб-интерфейса.
 *
 * ТЕСТ ПОЛНОСТЬЮ ЛОКАЛЬНЫЙ: никакого `test_chunk_request` оркестратору больше
 * нет (серверная микро-задача `test_*` занимала вычислительный ресурс пула без
 * оплаты и без rate-limit — лишняя нагрузка и DOS-поверхность). Здесь только
 * проверяем, что воркер свободен, и запускаем short-lived hashcat на месте:
 * валидация hashmode+маски (`--keyspace`) + мини-прогон ~1000 итераций.
 * Результат кладётся в `testRun` (виден в снапшоте UI), как и раньше.
 */
function handleWebUiTestRequest(
  request: WebUiTestChunkRequest,
): { ok: true } | { ok: false; error: string } {
  if (currentChunk || pendingChunk) {
    return {
      ok: false,
      error: "Воркер занят — дождитесь завершения текущего чанка",
    };
  }
  if (localTestInProgress) {
    return { ok: false, error: "Локальный тест уже выполняется" };
  }
  localTestInProgress = true;
  // Синхронно фиксируем состояние «выполняется» и запускаем тест асинхронно —
  // UI не должен блокироваться на время двух запусков hashcat.
  testRun = {
    status: "running",
    startedAt: Date.now(),
    message: "Локальный тест hashcat выполняется…",
  };
  publishSnapshot();
  void runLocalTest(request ?? {});
  return { ok: true };
}

/**
 * Выполнить локальный тест и опубликовать итог в `testRun`.
 * При успехе снимаем локальный degraded-флаг и (если есть связь) шлём серверу
 * лёгкое `test_ok`, чтобы он тоже снял degraded. Ни задач, ни чанков не создаём.
 */
async function runLocalTest(request: WebUiTestChunkRequest): Promise<void> {
  try {
    const outcome = await localTestRunner.run(
      {
        hashType: Number.isInteger(request.hashType)
          ? request.hashType
          : undefined,
        hashValue: request.hashValue,
        mask: request.mask,
        size: Number.isInteger(request.size) ? request.size : undefined,
      },
      configStore.getConfig().hashcat,
    );
    testRun = {
      status: outcome.ok ? "ok" : "error",
      startedAt: testRun.startedAt,
      finishedAt: Date.now(),
      message: outcome.message,
      // Структурированные поля (аддитивно к прежнему сообщению): UI может
      // показать скорость/keyspace отдельно.
      keyspace: outcome.keyspace,
      hcSpeed: outcome.hcSpeed,
      iterRate: outcome.iterRate,
    };
    if (outcome.ok) {
      // Успешный локальный тест = hashcat запускается — воркер здоров.
      if (gpuDegraded || gpuErrorCount > 0) {
        gpuDegraded = false;
        gpuErrorCount = 0;
        gpuErrorCooldownUntil = 0;
      }
      // Опциональный сигнал серверу: снять degraded-флаг. Создание задач/чанков
      // не требуется — это лишь обновление статуса воркера на сервере.
      if (orchestratorConnected) {
        wsClient.send({ type: "test_ok" });
      }
    } else {
      // Ошибка GPU/инстанса — воркер действительно degraded (как и при реальном
      // чанке). Ошибка конфигурации degraded НЕ выставляет.
      if (outcome.kind === "gpu") {
        gpuDegraded = true;
        publishError("gpu", outcome.message);
      } else {
        publishError("other", outcome.message);
      }
    }
  } catch (err) {
    // Страховка: адаптер не бросает, но тест не должен «залипнуть» в running.
    const message = err instanceof Error ? err.message : String(err);
    testRun = {
      status: "error",
      startedAt: testRun.startedAt,
      finishedAt: Date.now(),
      message,
    };
    publishError("other", message);
  } finally {
    localTestInProgress = false;
    publishSnapshot();
    // Тест закончился — если воркер свободен, возвращаемся к обычной работе
    // (sendReady уважает паузу/расписание). Пока тест шёл, sendReady не слал
    // worker_ready, чтобы сервер не назначил чанк параллельно с тестом.
    if (!currentChunk && !pendingChunk) sendReady();
  }
}

// Площадка заказов (клиентская грань аккаунта): REST-API оркестратора через
// Bearer-сессию заказчика + заработок воркера по его API-ключу.
const ordersApi = new OrchestratorOrdersApi(
  effectiveHttpUrl,
  () => wsClient.getWorkerId(),
  () => wsClient.getApiKey(),
);

// Состояние пула (раздел «Пул»): GET /api/v1/pool/stats по worker API-ключу.
const poolApi = new OrchestratorPoolApi(
  effectiveHttpUrl,
  () => wsClient.getApiKey(),
);

// ── Устройства вычислений (локальный `hashcat -I`) ───────────────────────────
// Кэш последнего списка устройств + защита от параллельных запусков hashcat -I
// (несколько открытых вкладок UI могут одновременно попросить devices_refresh).
const deviceEnumerator = new HashcatDeviceEnumerator();
let devicesState: WebUiDevicesState = {
  devices: [],
  loading: false,
  error: null,
  fetchedAt: 0,
};
let devicesRefreshInFlight: Promise<WebUiDevicesState> | null = null;

/**
 * Перечислить устройства локального hashcat и обновить кэш. Идемпотентно для
 * параллельных вызовов: второй запрос получает промис первого (один hashcat -I).
 * Никогда не бросает — `HashcatDeviceEnumerator` возвращает `error` структурно.
 */
async function refreshDevicesState(): Promise<WebUiDevicesState> {
  if (devicesRefreshInFlight) return devicesRefreshInFlight;
  devicesState = { ...devicesState, loading: true, error: null };
  const task = (async (): Promise<WebUiDevicesState> => {
    try {
      const outcome = await deviceEnumerator.enumerate();
      devicesState = {
        devices: outcome.devices,
        loading: false,
        error: outcome.error,
        fetchedAt: Date.now(),
      };
    } catch (err) {
      // Страховка: адаптер не бросает, но UI не должен «залипнуть» в loading.
      const message = err instanceof Error ? err.message : String(err);
      workerLogger.warn(`[DEVICES] Не удалось перечислить устройства: ${message}`);
      devicesState = {
        devices: [],
        loading: false,
        error: message,
        fetchedAt: Date.now(),
      };
    }
    return devicesState;
  })();
  devicesRefreshInFlight = task;
  try {
    return await task;
  } finally {
    devicesRefreshInFlight = null;
  }
}

// Локальный веб-интерфейс воркера: данные по WebSocket на /ws, конфигурация
// читается и изменяется (см. WorkerConfigAccess).
const webUi = new WorkerWebUiServer(
  WEBUI_PORT,
  {
    getConfig: () => configStore.getConfigSnapshot(),
    applyConfig: (patch) => configStore.update(patch),
    onTestChunkRequest: handleWebUiTestRequest,
  },
  ordersApi,
  poolApi,
  {
    getState: () => devicesState,
    refresh: refreshDevicesState,
  },
);

webUi.start(resolveWebUiDir());

let currentChunk: Chunk | null = null;

/**
 * Единственный «отложенный» чанк на случай, если сервер пришлёт assign_chunk,
 * пока воркер занят. Защита от параллельного выполнения нескольких hashcat
 * и от «шторма» повторных Spawning после abort.
 */
let pendingChunk: ChunkPayload | null = null;

/** Задачи, для которых уже получен abort_task — их чанки больше не выполняем. */
const abortedTasks = new Set<string>();

/**
 * Признак того, что соединение недавно разрывалось: если после reconnect сервер
 * пришлёт ДРУГОЙ чанк, значит наш старый диапазон уже ушёл другому воркеру —
 * локальную копию нужно погасить, чтобы не жечь CPU на устаревшую работу.
 */
let wasDisconnected = false;

/** GPU error retry state */
let gpuErrorCount = 0;
let gpuErrorCooldownUntil = 0;
const MAX_GPU_RETRIES = 5;
const GPU_COOLDOWN_BASE_MS = 1000;
const GPU_COOLDOWN_MAX_MS = 30000;

// ── Состояние, показываемое в локальном веб-интерфейсе воркера ────────────
let orchestratorConnected = false;
// Воркер стартовал — пока не подключился, он «переподключается» (пытается
// установить связь с оркестратором). См. настройки/расписание в wsClient.
let reconnecting = true;
let currentProgress: WebUiProgress | null = null;
let lastFound: WebUiFound | null = null;
let lastError: WebUiError | null = null;
let gpuDegraded = false;

/**
 * Состояние ЛОКАЛЬНОГО теста конфигурации, видимое в веб-интерфейсе. Тест
 * запускает hashcat на самом воркере (`--keyspace` + мини-прогон ~1000
 * итераций), не создавая задач/чанков на сервере.
 */
let testRun: WebUiTestRun = { status: "idle" };

/** Преобразовать доменный Chunk в структуру для веб-интерфейса. */
function chunkInfo(chunk: Chunk): WebUiChunkInfo | null {
  const meta = parseChunkLabel(chunk.label);
  return {
    taskId: chunk.taskId,
    hashType: chunk.hashType,
    hashValue: chunk.hashValue,
    mask: chunk.mask,
    skip: chunk.skip,
    limit: chunk.limit,
    label: chunk.label,
    batchIndex: meta?.batchIndex,
    batchTotal: meta?.batchTotal,
    chunkOrdinal: meta?.chunkOrdinal,
  };
}

/** Текущее состояние воркера с точки зрения веб-интерфейса. */
function workerStatus(): WebUiWorkerStatus {
  if (currentChunk) return "busy";
  if (gpuDegraded) return "degraded";
  return "idle";
}

/** Полный снапшот состояния для веб-интерфейса. */
function buildSnapshot(): WebUiSnapshot {
  const accepting = acceptingChunks();
  return {
    type: "snapshot",
    workerId: wsClient.getWorkerId(),
    orchestratorConnected,
    reconnecting,
    status: workerStatus(),
    chunk: currentChunk ? chunkInfo(currentChunk) : null,
    progress: currentProgress,
    lastFound,
    lastError,
    gpuRetry: {
      count: gpuErrorCount,
      max: MAX_GPU_RETRIES,
      inCooldown: Date.now() < gpuErrorCooldownUntil,
    },
    // Текущая конфигурация + признак готовности принимать чанки.
    config: configStore.getConfigSnapshot(),
    acceptingChunks: accepting.accepting,
    // Расписание: сейчас в рабочем окне или нет (false, если расписание
    // выключено — тогда воркер работает всегда).
    inSchedule: accepting.inSchedule,
    // Состояние тестового прогона (проверка конфигурации «здесь и сейчас»).
    testRun,
  };
}

/** Переслать полный снапшот подключённым веб-интерфейсам. */
function publishSnapshot(): void {
  webUi.publishSnapshot(buildSnapshot());
}

/** Привести прогресс hashcat к виду веб-интерфейса и разослать. */
function publishProgress(
  chunkId: string,
  p: {
    hcSpeed: number;
    temperature: number;
    percentage: number;
    multiplier: number;
    position: number;
  },
): void {
  const mult = p.multiplier > 0 ? p.multiplier : 1;
  currentProgress = {
    percentage: p.percentage,
    // hcSpeed — «как есть» из status-json: ИТЕРАЦИИ/с hashcat (H/s hashcat).
    hcSpeed: p.hcSpeed,
    // iterRate — КАНДИДАТЫ/с = hcSpeed / multiplier.
    // ВАЖНО: для hashfile НЕ делим дополнительно на hashCount — иначе
    // пул-статистика (supply/мощность) поедет: hcSpeed и multiplier не зависят
    // от числа хешей, а hashCount — отдельная величина (work_checks =
    // кандидаты × hashCount), она учитывается только в оценке объёма работы.
    iterRate: mult > 0 ? p.hcSpeed / mult : 0,
    temperature: p.temperature,
    position: p.position,
    multiplier: p.multiplier,
  };
  webUi.publishProgress(chunkId, currentProgress);
}

/**
 * Запомнить и разослать найденный пароль.
 * `hashValue` можно передать явно: в hashfile-режиме `chunk.hashValue` пустой,
 * а конкретный хеш находки приходит из outfile.
 */
function publishFound(
  chunk: Chunk,
  password: string,
  hashValue: string = chunk.hashValue,
): void {
  lastFound = {
    taskId: chunk.taskId,
    hashValue,
    mask: chunk.mask,
    password,
    at: Date.now(),
  };
  webUi.publishFound(lastFound);
  publishSnapshot();
}

/** Запомнить и разослать ошибку воркера. */
function publishError(kind: "gpu" | "other", message: string): void {
  lastError = { kind, message, at: Date.now() };
  webUi.publishError(lastError);
  publishSnapshot();
}

/**
 * Wait with exponential backoff after a GPU error.
 * Returns true if we should retry, false if we've exhausted retries.
 */

/**
 * Wait with exponential backoff after a GPU error.
 * Returns true if we should retry, false if we've exhausted retries.
 */
async function handleGpuError(): Promise<boolean> {
  gpuErrorCount++;
  if (gpuErrorCount > MAX_GPU_RETRIES) {
    console.error(
      `[GPU] Exceeded max retries (${MAX_GPU_RETRIES}). Giving up.`,
    );
    return false;
  }

  const delay = Math.min(
    GPU_COOLDOWN_BASE_MS * Math.pow(2, gpuErrorCount - 1),
    GPU_COOLDOWN_MAX_MS,
  );
  workerLogger.info(
    `[GPU] Error #${gpuErrorCount}, waiting ${delay}ms before retry...`,
  );
  await new Promise((resolve) => setTimeout(resolve, delay));
  return true;
}

/** Reset GPU error counter on successful chunk completion */
function resetGpuErrorState(): void {
  if (gpuErrorCount > 0 || gpuDegraded) {
    workerLogger.info("[GPU] GPU recovered, resetting error counter");
  }
  gpuErrorCount = 0;
  gpuErrorCooldownUntil = 0;
  gpuDegraded = false;
  // Статус мог быть "degraded" — сообщаем веб-интерфейсу.
  publishSnapshot();
}

// Helper: signal ready and request next chunk
// Учитывает паузу из конфигурации и расписание: при enabled=false или вне рабочих
// часов воркер не запрашивает чанки (сервер назначает работу только по worker_ready).
function sendReady() {
  // Во время ЛОКАЛЬНОГО теста не запрашиваем чанк: иначе сервер назначит работу
  // и тест пойдёт параллельно с боевым перебором (тот же host, лишняя нагрузка).
  // После теста runLocalTest сам вызовет sendReady.
  if (localTestInProgress) {
    workerLogger.debug("[TEST] Идёт локальный тест — чанки не запрашиваю");
    return;
  }
  const config = configStore.getConfig();
  if (!config.enabled) {
    workerLogger.debug("[CONFIG] Воркер на паузе — чанки не запрашиваю");
    return;
  }
  if (config.schedule.enabled && !isWithinSchedule(config.schedule)) {
    workerLogger.debug(
      `[SCHEDULE] Вне рабочих часов — новые чанки не запрашиваю (день ${weekdayIndex(new Date())})`,
    );
    return;
  }
  wsClient.send({
    type: "worker_ready",
    payload: { workerId: wsClient.getWorkerId() },
  });
}

// ── Расписание работы ──────────────────────────────────────────────────────────
// Воркер принимает чанки только в рабочие часы (см. sendReady). Чтобы при наступлении
// рабочих часов свободный воркер сам заявил готовность (сервер не назначает работу
// без worker_ready), периодически (раз в 30 с) следим за переходом «вне окна → в окне».

/** Принимает ли воркер чанки с учётом паузы и расписания. */
function acceptingChunks(): { accepting: boolean; inSchedule: boolean } {
  const config = configStore.getConfig();
  // Расписание выключено — воркер «в окне» всегда (работает по паузе).
  const inSchedule = !config.schedule.enabled || isWithinSchedule(config.schedule);
  return { accepting: config.enabled && inSchedule, inSchedule };
}

/**
 * Сообщить серверу, принимаем ли мы новые чанки (`accepting_status`).
 *
 * Пауза и расписание — КЛИЕНТСКОЕ состояние, но без этого сообщения сервер
 * считал подключённого воркера `idle` (готовым): раздел «Пул» завышал «Готово
 * узлов», а available-мощность и supply включали приостановленного воркера
 * (метрики persistятся без TTL и паузой не сбрасываются). Шлём при
 * (пере)подключении, при изменении конфигурации и при смене окна расписания.
 */
function sendAcceptingStatus(): void {
  if (!orchestratorConnected) return;
  const { accepting } = acceptingChunks();
  wsClient.send({ type: "accepting_status", accepting });
}

/** Период проверки границ рабочего окна расписания. */
const SCHEDULE_CHECK_MS = 30000;

/** Период фоновой синхронизации potfile (публикация + дельта из релея). */
const POTFILE_SYNC_MS = 10000;

/**
 * Период самоисцеления учётных данных воркера при потере связи. Оркестратор
 * хранит identity in-memory, поэтому после его перезапуска сохранённый apiKey
 * перестаёт действовать (WS-сервер отвечает 401). Пока связь отсутствует —
 * повторяем регистрацию (идемпотентна по handle) и, если ключ сменился,
 * переподключаем WS уже с новым ключом (без перезапуска самого воркера).
 */
const AUTH_HEAL_MS = 30000;

/** Текущее состояние «в рабочем окне» для детекции перехода (вне → в окне). */
let inScheduleWindowNow = acceptingChunks().inSchedule;

/** Проверить расписание: при наступлении рабочих часов свободный воркер заявляет готовность. */
function checkScheduleWindow(): void {
  const { inSchedule } = acceptingChunks();
  if (inSchedule === inScheduleWindowNow) return;
  const transitionedIn = inSchedule;
  inScheduleWindowNow = inSchedule;
  // Граница окна — это смена accepting (пауза/готовность): сообщаем серверу,
  // иначе вне рабочих часов воркер продолжал бы числиться готовым в «Пуле».
  sendAcceptingStatus();
  if (transitionedIn) {
    workerLogger.info("[SCHEDULE] Наступили рабочие часы — заявляю готовность");
    sendReady();
  } else {
    workerLogger.info("[SCHEDULE] Рабочие часы закончились — новые чанки не запрашиваю");
  }
  // Обновляем снапшот (acceptingChunks / inSchedule изменились).
  publishSnapshot();
}

// Handle messages from server
// async: abort_task обязан убить текущий hashcat сразу; гонок нет, т.к. все
// переключения состояния (currentChunk/pendingChunk/abortedTasks) выполняются
// синхронно до перового await внутри каждого case.
wsClient.onMessage(async (msg: ServerMessage) => {
  switch (msg.type) {
    case "assign_chunk": {
      const p = msg.payload;

      // Не выполняем чанки уже прерванных задач (abort_task уже приходил)
      if (abortedTasks.has(p.taskId)) {
        workerLogger.info(
          `Received chunk ${p.chunkId.slice(-4)} of aborted task ${p.taskId}, skipping`,
        );
        // Отдаём серверу result, чтобы он ack-нул чанк (задача уже прервана,
        // handleResult просто почистит очередь)
        wsClient.send({
          type: "result",
          payload: { chunkId: p.chunkId, found: false, elapsedMs: 0 },
        });
        break;
      }

      // Resume после reconnect: пришёл ТОТ ЖЕ чанк, что уже выполняем —
      // не спавним hashcat заново, просто продолжаем идущий процесс.
      if (currentChunk && currentChunk.id === p.chunkId) {
        workerLogger.info(
          `Chunk ${p.chunkId.slice(-4)} already running — continuing (resume after reconnect)`,
        );
        wasDisconnected = false;
        break;
      }

      // После разрыва пришёл ДРУГОЙ чанк: наш старый диапазон мог уйти другому
      // воркеру — гасим локальную устаревшую копию, чтобы не жечь CPU.
      if (currentChunk && wasDisconnected) {
        workerLogger.info(
          `Aborting stale chunk ${currentChunk.id.slice(-4)} after reconnect (range reassigned)`,
        );
        wasDisconnected = false;
        await runner.abort();
      }

      if (currentChunk) {
        // Воркер занят: сервер не должен присылать assign во время работы,
        // но на всякий случай держим ровно один отложенный чанк — это
        // защищает от параллельных hashcat-процессов и «шторма» spawn.
        if (pendingChunk) {
          workerLogger.warn(
            `Already have pending chunk, replacing ${pendingChunk.chunkId.slice(-4)} with ${p.chunkId.slice(-4)}`,
          );
        }
        pendingChunk = p;
        break;
      }

      // startChunk асинхронный: сначала (для hashfile) скачивает список хешей,
      // но currentChunk выставляется синхронно — параллельный hashcat невозможен.
      void startChunk(p);
      break;
    }

    case "abort_task": {
      workerLogger.info(`Abort received for task ${msg.payload.taskId}`);
      abortedTasks.add(msg.payload.taskId);
      // Немедленно гасим текущий hashcat. Обработчик не заблокирован
      // выполнением чанка (оно идёт в runChunkPipeline параллельно),
      // поэтому abort сработает сразу, а не после очереди чанков.
      await runner.abort();
      // Отложенный чанк той же задачи больше не выполняем
      if (pendingChunk && pendingChunk.taskId === msg.payload.taskId) {
        pendingChunk = null;
      }
      // Задача завершена/отменена — локальный список хешей (hashfile-кэш)
      // больше не нужен. Если та же задача ещё придёт — скачается заново.
      hashListCache.remove(msg.payload.taskId);
      break;
    }

    case "task_completed": {
      // Задача закрыта: локальный список хешей (hashfile-кэш) больше не нужен.
      workerLogger.info(
        `Task completed: ${msg.payload.taskId} — очищаю кэш списка хешей`,
      );
      hashListCache.remove(msg.payload.taskId);
      if (pendingChunk && pendingChunk.taskId === msg.payload.taskId) {
        pendingChunk = null;
      }
      break;
    }

    case "potfile_query": {
      // ── Опрос сети potfile перед запуском GPU ──
      // Мы владелец шарда хеша задачи: ищем готовый пароль в СВОЁМ локальном
      // potfile по ключу potfileKey(hash_mode, hash). Ответ возвращаем с уже
      // существующей Ed25519-подписью записи (никакой новой криптографии).
      const q = msg.payload;
      try {
        // BULK-опрос (batch-задача): пачка хешей одного hashmode — отвечаем
        // списком найденных записей (каждая с существующей Ed25519-подписью).
        if (Array.isArray(q.hashes)) {
          const entries = [];
          for (const hash of q.hashes) {
            const entry = await potfileStore.get(hash, q.hashType);
            if (entry) entries.push(entry);
          }
          workerLogger.info(
            `[POTFILE QUERY] Bulk: найдено ${entries.length}/${q.hashes.length} в локальном potfile (task ${q.taskId}, hashType ${q.hashType})`,
          );
          wsClient.send({
            type: "potfile_query_reply",
            payload: {
              taskId: q.taskId,
              found: entries.length > 0,
              entries,
            },
          });
          break;
        }

        const entry = await potfileStore.get(q.hashValue, q.hashType);
        if (entry) {
          workerLogger.info(
            `[POTFILE QUERY] Найдено в локальном potfile (task ${q.taskId}, hashType ${q.hashType}, shard ${q.shardIndex}) — отвечаю found=true`,
          );
          wsClient.send({
            type: "potfile_query_reply",
            payload: { taskId: q.taskId, found: true, entry },
          });
        } else {
          workerLogger.info(
            `[POTFILE QUERY] Нет записи в локальном potfile (task ${q.taskId}, hashType ${q.hashType}, shard ${q.shardIndex}) — отвечаю found=false`,
          );
          wsClient.send({
            type: "potfile_query_reply",
            payload: { taskId: q.taskId, found: false },
          });
        }
      } catch (err) {
        // Ошибка локального potfile не должна рвать WS: отвечаем found=false.
        workerLogger.warn(
          `[POTFILE QUERY] Ошибка поиска в локальном potfile (task ${q.taskId}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        wsClient.send({
          type: "potfile_query_reply",
          payload: { taskId: q.taskId, found: false },
        });
      }
      break;
    }

    case "ping": {
      wsClient.send({ type: "pong" });
      break;
    }

    case "new_task_available": {
      // Если воркер свободен (нет текущего и отложенного чанка) — запрашиваем новый
      if (!currentChunk && !pendingChunk) {
        workerLogger.info("New task available");
        sendReady();
      }
      break;
    }
  }
});

/** Создать доменный Chunk из payload assign_chunk. */
function payloadToChunk(p: ChunkPayload): Chunk {
  return new Chunk(
    p.chunkId,
    p.taskId,
    p.hashType,
    p.hashValue,
    p.mask,
    p.skip,
    p.limit,
    p.label,
    undefined,
    // Обратная совместимость со старым сервером: поля могут отсутствовать.
    p.hashCount && p.hashCount > 0 ? p.hashCount : 1,
    p.hasHashList === true,
    // hashFile/outfilePath выставляются позже в startChunk.
    undefined,
    undefined,
    // Истинный keyspace задачи в КАНДИДАТАХ — для корректного множителя.
    p.totalKeyspace,
    // Кандидатов на один ЦИКЛ: skip/limit — в ЦИКЛАХ, прогресс — в кандидатах.
    // Старый сервер поле не присылает → 1 (обратная совместимость).
    typeof p.loopSize === "number" && p.loopSize > 0 ? p.loopSize : 1,
  );
}

/**
 * Начать выполнение чанка. Вызывается только когда воркер свободен
 * (currentChunk === null), чтобы в любой момент выполнялся один hashcat.
 */
async function startChunk(p: ChunkPayload): Promise<void> {
  const chunk = payloadToChunk(p);
  currentChunk = chunk;
  currentProgress = null;
  workerLogger.info(
    `Received chunk ${p.chunkId.slice(-4)}: ${formatChunkPosition(p.label, p.taskId)}, skip=${p.skip}, limit=${p.limit}` +
      (chunk.hasHashList
        ? `, hashfile (${chunk.hashCount} хешей)`
        : ""),
  );

  // ── Hashfile-режим: один раз скачать список хешей задачи (кэш по taskId) ──
  // Сами хеши НЕ приходят в assign_chunk: сервер отдаёт их text/plain-стримом
  // (`GET /api/v1/tasks/:taskId/hashes`). Файл пишется атомарно, число строк
  // сверяется с hashCount. При повторном чанке той же задачи — берётся из кэша.
  if (chunk.hasHashList) {
    try {
      chunk.hashFile = await hashListCache.get(chunk.taskId, chunk.hashCount);
      hashListCache.ensureOutfilesDir();
      chunk.outfilePath = resolveHashOutfilePath(
        resolveWorkerDataDir(),
        chunk.id,
      );
      // Старый outfile с тем же chunkId (теоретически) не должен влиять на парсинг.
      try {
        if (existsSync(chunk.outfilePath)) unlinkSync(chunk.outfilePath);
      } catch {}
      workerLogger.info(
        `[HASHLIST] Чанк ${p.chunkId.slice(-4)}: hashfile=${chunk.hashFile}, outfile=${chunk.outfilePath}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Класс ошибки определяет HashListCache: transient (403/404/ENOENT/сеть)
      // или permanent (несовпадение hashCount / конфигурация). Сервер по тексту
      // сообщения тоже различает класс и НЕ отправляет transient в ABANDONED.
      const errorClass = err instanceof HashListError ? err.errorClass : "transient";
      // Полный стек — ТОЛЬКО для permanent (финальный отказ); для transient
      // HashListCache уже залогировал финальную причину, дублировать не нужно.
      const cause = err instanceof Error ? err.cause : undefined;
      const logMessage =
        `[HASHLIST] Не удалось подготовить список хешей задачи ${chunk.taskId} ` +
        `(${errorClass}): ${message}`;
      if (errorClass === "permanent") {
        workerLogger.error(
          logMessage +
            (err instanceof Error && err.stack ? `\n${err.stack}` : "") +
            (cause instanceof Error && cause.stack
              ? `\nCAUSE:\n${cause.stack}`
              : ""),
        );
      } else {
        workerLogger.warn(
          `${logMessage} — сообщаю серверу и запрашиваю работу заново`,
        );
      }
      publishError("other", message);
      currentChunk = null;
      currentProgress = null;
      // Сервер по тексту классифицирует ошибку: transient → чанк вернётся в
      // очередь с backoff (или будет выдан другому воркеру), permanent → ABANDONED.
      wsClient.send({
        type: "chunk_error",
        payload: { chunkId: chunk.id, error: message, errorType: "other" },
      });
      publishSnapshot();
      // НЕ повторяем тот же чанк бесконечно: запрашиваем работу заново.
      sendReady();
      return;
    }

    // Задачу могли отменить, пока список скачивался.
    if (abortedTasks.has(chunk.taskId)) {
      workerLogger.info(
        `[HASHLIST] Задача ${chunk.taskId} отменена во время скачивания — чанк не выполняем`,
      );
      hashListCache.remove(chunk.taskId);
      currentChunk = null;
      wsClient.send({
        type: "result",
        payload: { chunkId: chunk.id, found: false, elapsedMs: 0 },
      });
      publishSnapshot();
      return;
    }
  }

  // Применяем настройки hashcat из конфигурации: действуют со следующего чанка,
  // т.к. вызов происходит перед запуском очередного hashcat. Включаем ЛОКАЛЬНЫЙ
  // potfile воркера (`potfilePath`): hashcat пропускает известные хеши и не
  // тратит время на уже найденные пароли («potfile как капитал воркера»).
  runner.setOptions({
    ...configStore.getConfig().hashcat,
    potfilePath: hashcatPotfilePath,
  });
  // Обновляем hashcat-потфайл и подтягиваем дельту из сети перед атакой.
  refreshPotfileForAttack();
  // Сообщаем веб-интерфейсу о начале работы над чанком.
  publishSnapshot();
  // Выполнение идёт асинхронно и НЕ блокирует обработку входящих сообщений:
  // иначе abort_task ждал бы конца чанка, а накопленные assign плодили бы процессы.
  void runChunkPipeline(chunk, p.label);
}

/** Выполнить чанк одним заходом hashcat: стримит прогресс и возвращает итог.
 * Вынесено из runChunkPipeline, чтобы можно было ПОВТОРИТЬ ТОТ ЖЕ чанк при
 * транзиентной GPU-ошибке (retry), не дублируя логику прогресса/результата.
 */
async function executeChunkOnce(chunk: Chunk): Promise<HashcatResult> {
  const iterator = await executeChunkUseCase.execute(chunk);
  let next = await iterator.next();
  while (!next.done) {
    const p = {
      hcSpeed: next.value.hcSpeed,
      temperature: next.value.temperature,
      percentage: next.value.percentage,
      multiplier: next.value.multiplier,
      position: next.value.position,
    };
    wsClient.send({ type: "progress", payload: { chunkId: chunk.id, ...p } });
    // Живой прогресс в локальный веб-интерфейс.
    publishProgress(chunk.id, p);
    next = await iterator.next();
  }
  // Финальный результат последнего чанка.
  return next.value as HashcatResult;
}

/** Выполнить чанк до конца: прогресс → результат → обработка ошибок (с ретраем GPU). */
async function runChunkPipeline(chunk: Chunk, label?: string): Promise<void> {
  const chunkId = chunk.id;
  // Запрашивать ли следующий чанк после завершения этого. Выключается только
  // при «сдаче» GPU (исчерпаны ретраи) — тогда воркер должен остаться простаивать.
  let requestNext = true;
  try {
    // Итог чанка, если его удалось довести до конца (не «сдали» GPU).
    let result: HashcatResult | null = null;
    // true — дальнейшие попытки прекращены (сдали GPU / жёсткая ошибка).
    let gaveUp = false;

    // Ретрай-цикл: при транзиентной GPU-ошибке (exit 255) повторяем ТОТ ЖЕ чанк
    // (те же skip/limit) с экспоненциальной паузой, НЕ уведомляя сервер об ошибке
    // (чанк остаётся ASSIGNED за этим воркером). chunk_error серверу шлём только
    // когда исчерпаны все попытки — тогда сервер вернёт чанк в очередь, чтобы его
    // досчитал здоровый воркер, а этот останется простаивать (degraded).
    while (result === null && !gaveUp) {
      try {
        result = await executeChunkOnce(chunk);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        if (err instanceof HashcatConfigError) {
          // Ошибка КОНФИГУРАЦИИ hashcat (битый хеш/маска/аргументы) — это НЕ
          // сбой GPU: не помечаем воркер degraded и НЕ делаем GPU-ретраи (повтор
          // того же чанка с теми же данными бесполезен, пока не исправлена
          // конфигурация). Серверу сообщаем как «other»: чанк он пометит failed.
          publishError("other", errorMessage);
          wsClient.send({
            type: "chunk_error",
            payload: { chunkId, error: errorMessage, errorType: "other" },
          });
          workerLogger.warn(
            `[CONFIG] Ошибка конфигурации hashcat на чанке ${chunkId.slice(-4)} — исправьте входные данные/аргументы и повторите тест.`,
          );
          gaveUp = true;
          break;
        }
        if (err instanceof HashcatGpuError) {
          // GPU-ошибка — переводим воркера в degraded (показываем в веб-интерфейсе).
          gpuDegraded = true;
          publishError("gpu", errorMessage);

          const shouldRetry = await handleGpuError();
          if (!shouldRetry) {
            // Исчерпаны ретраи — «сдаём» чанк: сообщаем серверу (тот вернёт его
            // в очередь здоровому воркеру), воркер остаётся простаивать.
            wsClient.send({
              type: "chunk_error",
              payload: { chunkId, error: errorMessage, errorType: "gpu" },
            });
            console.error(
              `[GPU] Gave up on chunk ${chunkId.slice(-4)} after exhausting retries — server will re-queue it.`,
            );
            requestNext = false;
            gaveUp = true;
            break;
          }
          // shouldRetry=true: пауза уже выдержана в handleGpuError — повторяем цикл,
          // т.е. РЕАЛЬНО пересчитываем тот же чанк.
        } else {
          // Non-GPU (жёсткая) ошибка — сообщаем серверу как раньше.
          console.error("Error processing chunk:", errorMessage);
          wsClient.send({
            type: "chunk_error",
            payload: { chunkId, error: errorMessage },
          });
          publishError("other", errorMessage);
          gaveUp = true;
          break;
        }
      }
    }

    // ── Финал: чанк отработан без «сдачи» GPU ──
    if (result) {
      workerLogger.debug(result);
      // ── Hashfile/batch: массив найденных пар (outfile) ──
      // Отправляем `result` батчами по HASHLIST_RESULT_BATCH_SIZE. Первый батч
      // несёт found=true (и password для одиночной задачи — обратная
      // совместимость), остальные — found=false с тем же chunkId: сервер (задача K)
      // склеит батчи по chunkId.
      const foundHashes = result.foundHashes ?? [];
      if (foundHashes.length > 0) {
        const batches: FoundHashPair[][] = [];
        for (
          let offset = 0;
          offset < foundHashes.length;
          offset += HASHLIST_RESULT_BATCH_SIZE
        ) {
          batches.push(
            foundHashes.slice(offset, offset + HASHLIST_RESULT_BATCH_SIZE),
          );
        }
        for (let i = 0; i < batches.length; i++) {
          wsClient.send({
            type: "result",
            payload: {
              chunkId,
              found: i === 0,
              // Одиночный режим: старый контракт found/password сохранён.
              ...(i === 0 && chunk.hashCount <= 1 && result.password
                ? { password: result.password }
                : {}),
              foundHashes: batches[i],
              batchIndex: i,
              batchTotal: batches.length,
              elapsedMs: result.elapsedMs,
              hashesProcessed: result.hashesProcessed,
            },
          });
        }
        workerLogger.info(
          `Found ${foundHashes.length} password(s) for chunk: ${chunkId.slice(-4)}: ${formatChunkPosition(label, chunk.taskId)}` +
            (batches.length > 1 ? ` (${batches.length} result-батчей)` : ""),
        );
        // Показываем первую находку в локальном веб-интерфейсе (hashfile: хеш
        // берём из пары — chunk.hashValue у batch-задачи пустой).
        publishFound(chunk, foundHashes[0].password, foundHashes[0].hash);
        // ДЕЦЕНТРАЛИЗОВАННЫЙ ПОТФАЙЛ: подписать КАЖДУЮ находку ключом воркера
        // (Ed25519), сохранить локально и опубликовать релею.
        for (const pair of foundHashes) {
          void handlePotfileFinding({
            hash: pair.hash,
            password: pair.password,
            hash_mode: chunk.hashType,
          });
        }
        // Одиночная задача завершается находкой — её список больше не нужен
        // (для batch сервер пришлёт abort_task только при завершении всей задачи).
        if (chunk.hashCount <= 1) hashListCache.remove(chunk.taskId);
      } else if (result.found && result.password) {
        // Старый сервер/режим: пароль пришёл без foundHashes.
        wsClient.send({
          type: "result",
          payload: {
            chunkId,
            found: true,
            password: result.password,
            elapsedMs: result.elapsedMs,
            hashesProcessed: result.hashesProcessed,
          },
        });
        workerLogger.info(
          `Password found for chunk: ${chunkId.slice(-4)}: ${formatChunkPosition(label, chunk.taskId)}`,
        );
        publishFound(chunk, result.password);
        void handlePotfileFinding({
          hash: chunk.hashValue,
          password: result.password,
          hash_mode: chunk.hashType,
        });
        if (chunk.hashCount <= 1) hashListCache.remove(chunk.taskId);
      } else {
        wsClient.send({
          type: "result",
          payload: {
            chunkId,
            found: false,
            elapsedMs: result.elapsedMs,
            hashesProcessed: result.hashesProcessed,
          },
        });
        workerLogger.info(
          `Chunk: ${chunkId.slice(-4)}: ${formatChunkPosition(label, chunk.taskId)} completed`,
        );
      }
      // Success — reset GPU error state
      resetGpuErrorState();
    }
  } catch (err) {
    // Страховка от непредвиденных ошибок ВНЕ ретрай-цикла (например сбой на
    // стороне воркера/инфраструктуры): не теряем чанк молча — сообщаем серверу
    // GPU-ошибку, и он вернёт чанк в очередь.
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error("Unhandled error in runChunkPipeline:", errorMessage);
    try {
      wsClient.send({
        type: "chunk_error",
        payload: {
          chunkId,
          error: errorMessage,
          errorType: "gpu",
        },
      });
    } catch {}
  } finally {
    // Текущий чанк завершён — воркер свободен; выполняем отложенный чанк
    currentChunk = null;
    const next = pendingChunk;
    pendingChunk = null;
    if (next) {
      if (abortedTasks.has(next.taskId)) {
        workerLogger.info(
          `Skipping pending chunk ${next.chunkId.slice(-4)} of aborted task ${next.taskId}`,
        );
        // ack на сервере (задача прервана — handleResult почистит очередь)
        wsClient.send({
          type: "result",
          payload: { chunkId: next.chunkId, found: false, elapsedMs: 0 },
        });
      } else {
        void startChunk(next);
      }
    } else if (requestNext) {
      // Воркер свободен и нет отложенного чанка — запрашиваем следующий.
      // sendReady уважает паузу (config.enabled=false → не отправляет
      // worker_ready), поэтому приостановленный воркер не получит новый чанк:
      // сервер назначает работу только по явному worker_ready.
      sendReady();
    }
    // Обновляем веб-интерфейс: чанк завершён, прогресс сброшен.
    currentProgress = null;
    publishSnapshot();
  }
}

// При переподключении сигнализируем о готовности и сбрасываем GPU error счётчик
wsClient.onReconnect(() => {
  workerLogger.info(
    "Reconnected, sending ready + resetting GPU error state...",
  );
  // Соединение разрывалось — помечаем, чтобы при assign ДРУГОГО чанка
  // погасить устаревший локальный hashcat (см. обработчик assign_chunk).
  wasDisconnected = true;
  orchestratorConnected = true;
  reconnecting = false;
  resetGpuErrorState();
  // Сначала сообщаем, принимаем ли мы работу (пауза/расписание), потом
  // запрашиваем чанк: сервер не должен считать паузный воркер готовым.
  sendAcceptingStatus();
  sendReady();
  publishSnapshot();
  // Подтягиваем дельту potfile (находки других воркеров) при (пере)подключении.
  void potfileSyncService.syncNow();
});

// При разрыве соединения с оркестратором сообщаем об этом веб-интерфейсу.
wsClient.onDisconnect(() => {
  orchestratorConnected = false;
  reconnecting = true;
  publishSnapshot();
});

// Реакция на изменение конфигурации (файл worker.config.json или веб-интерфейс).
configStore.onChange((cfg) => {
  // 0) Конфигурацию изменил оператор (например, чтобы исправить сбой GPU или
  // неверные хеш/маску) — снимаем локальный degraded-флаг, чтобы можно было
  // ПОВТОРИТЬ тестовый чанк. Раньше флаг не сбрасывался, и после ошибки кнопка
  // теста оставалась заблокированной навсегда (UI «зависал» в «Ошибка GPU»).
  if (gpuDegraded || gpuErrorCount > 0) {
    workerLogger.info(
      "[CONFIG] Конфигурация изменена — сбрасываю состояние GPU-ошибки (degraded)",
    );
    gpuErrorCount = 0;
    gpuErrorCooldownUntil = 0;
    gpuDegraded = false;
  }
  // 1) Сменился URL оркестратора — переподключаемся без перезапуска воркера.
  const target = cfg.wsServerUrl.trim() || ENV_WS_SERVER_URL;
  if (target !== wsClient.getServerUrl()) {
    wsClient.reconnectTo(target);
  }
  // 2) Сообщаем серверу фактическое accepting (пауза/расписание) — «Готово
  // узлов»/available-мощность/supply в «Пуле» не должны включать паузного.
  sendAcceptingStatus();
  // 2.1) Сняли паузу — заявляем о готовности (если конфигурация стала enabled).
  if (cfg.enabled) {
    workerLogger.info("[CONFIG] Воркер снова в работе — запрашиваю чанки");
    sendReady();
  } else {
    workerLogger.info(
      "[CONFIG] Воркер на паузе — новые чанки не запрашиваются",
    );
  }
  // 3) Обновляем веб-интерфейс (config + acceptingChunks в снапшоте).
  publishSnapshot();
});

// Самоисцеление учётных данных при потере связи. Оркестратор хранит identity
// in-memory: если он перезапустился, сохранённый apiKey перестаёт действовать и
// WS-сервер отвечает 401 (воркер «залипает» в ретрай-цикле). Пока связь
// отсутствует — повторяем регистрацию (идемпотентна по handle); если workerId
// или apiKey сменились — обновляем WS-клиент и переподключаемся уже с новым
// ключом. Если оркестратор просто недоступен (не перезапускался) — регистрация
// вернёт те же учётные данные и соединение не дёргаем.
async function autoHealCredentials(): Promise<void> {
  if (orchestratorConnected) return; // ключ валиден (мы подключены)
  try {
    const cfg = await registerWorkerIfNeeded();
    wsClient.updateIdentity(cfg.workerId.trim() || undefined, cfg.apiKey.trim());
  } catch (err) {
    workerLogger.warn(
      `[AUTH] Самоисцеление не удалось (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

// Connect to server.
// Воркер НЕ падает, если оркестратор недоступен: WebSocketClientAdapter сам
// повторяет попытки подключения по расписанию (сразу, 5с, 10с, 20с, 60с, 120с,
// 180с, 300с, 600с). Статус связи (orchestratorConnected) обновляют обработчики
// onReconnect/onDisconnect ниже и он виден в локальном веб-интерфейсе.
function main() {
  wsClient.connect();
  // Самоисцеление ключа при потере связи (пережить перезапуск оркестратора).
  // Таймер не держит процесс живым (unref).
  const authHealTimer = setInterval(() => {
    void autoHealCredentials();
  }, AUTH_HEAL_MS);
  if (typeof (authHealTimer as { unref?: () => void }).unref === "function") {
    (authHealTimer as { unref: () => void }).unref();
  }
  // Проверка расписания работы: при наступлении рабочих часов свободный воркер
  // сам заявляет готовность (сервер выдаёт чанки только по явному worker_ready).
  // Таймер не держит процесс живым (unref).
  const scheduleTimer = setInterval(checkScheduleWindow, SCHEDULE_CHECK_MS);
  if (typeof (scheduleTimer as { unref?: () => void }).unref === "function") {
    (scheduleTimer as { unref: () => void }).unref();
  }
  // Периодическая синхронизация potfile: публикуем свои находки и подтягиваем
  // дельту чужих (чтобы известный пароль не перебирался заново). Таймер unref.
  const potfileTimer = setInterval(
    () => {
      if (orchestratorConnected) void potfileSyncService.syncNow();
    },
    POTFILE_SYNC_MS,
  );
  if (typeof (potfileTimer as { unref?: () => void }).unref === "function") {
    (potfileTimer as { unref: () => void }).unref();
  }
  // Публикуем начальный снапшот, чтобы веб-интерфейс сразу показал состояние
  // «не подключён» (orchestratorConnected=false), пока идёт первое подключение.
  publishSnapshot();
  workerLogger.info(
    "Worker started; connecting to orchestrator (retries with backoff if unavailable)...",
  );
}

main();

// Graceful shutdown: обязательно ДОЖИДАЕМСЯ сброса батча потфайла на диск,
// иначе изменения, накопленные с последнего flush, потеряются при выходе.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  workerLogger.info(`Shutting down (${signal})...`);
  wsClient.disconnect();
  runner.abort();
  try {
    await potfileStore.close();
  } catch (err) {
    workerLogger.warn(`[POTFILE] Ошибка сброса потфайла при выходе: ${err}`);
  }
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
