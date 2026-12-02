// shared/orchestratorUrls.ts
//
// ЕДИНЫЙ ИСТОЧНИК ИСТИНЫ для адресов оркестратора на стороне ВОРКЕРА.
//
// За reverse-proxy (Caddy, прод) оба протокола живут на ОДНОМ публичном хосте:
//   https://hashcracker.ru/ws   → WS-сервер оркестратора (внутр. 127.0.0.1:8080)
//   https://hashcracker.ru/api/* → REST-API оркестратора (внутр. 127.0.0.1:9090)
// (см. Caddyfile: `handle /ws` и `handle /api/*`; статика — из корня).
//
// В dev (docker compose / локальный запуск) всё остаётся на localhost:
//   ws://localhost:8080   — WS
//   http://localhost:9090 — REST-API
//
// Режим выбирается переменной `ORCHESTRATOR_ENV=production|development`; если она
// не задана — по `NODE_ENV` (production → прод-адреса). Явные `WS_SERVER_URL` /
// `ORCHESTRATOR_HTTP_URL` всегда имеют приоритет (свой сервер, docker-сеть и т.п.).
//
// Чистый модуль без побочных эффектов: переменные окружения читаются на каждый
// вызов (в момент вызова), поэтому launcher/env применяются без пересборки.

/** Публичный адрес WS-сервера оркестратора в проде (Caddy: `handle /ws`). */
export const PRODUCTION_WS_URL = "wss://hashcracker.ru/ws";

/** Публичный REST base URL оркестратора в проде (Caddy: `handle /api/*`). */
export const PRODUCTION_HTTP_URL = "https://hashcracker.ru";

/** Адрес WS-сервера в dev (docker compose / локальный запуск). */
export const DEV_WS_URL = "ws://localhost:8080";

/** REST base URL в dev (порт HTTP API по умолчанию). */
export const DEV_HTTP_URL = "http://localhost:9090";

/** Порт HTTP API в dev (WS в dev — 8080, REST — 9090). */
export const DEV_HTTP_PORT = 9090;

/** Переменная, задающая окружение оркестратора (production|development). */
export const ORCHESTRATOR_ENV_ENV = "ORCHESTRATOR_ENV";

/** Источник переменных окружения (по умолчанию `process.env`). */
export type OrchestratorEnv = Record<string, string | undefined>;

/**
 * true — воркер работает против ПРОД-оркестратора (hashcracker.ru за Caddy).
 *
 * Приоритет: явный `ORCHESTRATOR_ENV` (`production`/`prod` | `development`/`dev`)
 * → `NODE_ENV=production` → иначе dev.
 */
export function isProductionOrchestrator(
  env: OrchestratorEnv = process.env,
): boolean {
  const explicit = (env[ORCHESTRATOR_ENV_ENV] ?? "").trim().toLowerCase();
  if (explicit === "production" || explicit === "prod") return true;
  if (explicit === "development" || explicit === "dev") return false;
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}

/**
 * Адрес WS-сервера по умолчанию (когда он не задан в конфигурации воркера):
 * `WS_SERVER_URL` → прод-адрес (production) или dev-адрес.
 */
export function defaultOrchestratorWsUrl(
  env: OrchestratorEnv = process.env,
): string {
  const explicit = (env.WS_SERVER_URL ?? "").trim();
  if (explicit) return explicit;
  return isProductionOrchestrator(env) ? PRODUCTION_WS_URL : DEV_WS_URL;
}

/**
 * REST base URL по умолчанию (когда не задан в конфигурации/`ORCHESTRATOR_HTTP_URL`):
 * `ORCHESTRATOR_HTTP_URL` → прод-адрес (production) или dev-адрес.
 */
export function defaultOrchestratorHttpUrl(
  env: OrchestratorEnv = process.env,
): string {
  const explicit = (env.ORCHESTRATOR_HTTP_URL ?? "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  return isProductionOrchestrator(env)
    ? PRODUCTION_HTTP_URL
    : DEV_HTTP_URL;
}

/**
 * Вывести REST base URL оркестратора из URL WebSocket-сервера.
 *
 * ВАЖНО: в проде WS и REST — один публичный хост, НО разные пути (`/ws` и
 * `/api/*`), и НЕСТАНДАРТНОГО ПОРТА НЕТ:
 *   `wss://hashcracker.ru/ws` → `https://hashcracker.ru`
 * В dev HTTP-API исторически на отдельном порту 9090 (WS — 8080):
 *   `ws://localhost:8080`     → `http://localhost:9090`
 *
 * Путь WS-эндпоинта (`/ws`) в base URL НЕ попадает — REST-маршруты сами
 * добавляют `/api/v1/...`. Невозможность распарсить URL → значение по умолчанию
 * (см. `defaultOrchestratorHttpUrl`).
 */
export function orchestratorHttpBaseFromWsUrl(
  wsUrl: string,
  env: OrchestratorEnv = process.env,
  devHttpPort: number = DEV_HTTP_PORT,
): string {
  try {
    const u = new URL(wsUrl);
    const secure = u.protocol.toLowerCase() === "wss:";
    const host = u.hostname;
    if (!host) throw new Error("no host in ws url");
    if (secure) {
      // https; сохраняем только НЕстандартный явный порт (wss://host:8443).
      const port = u.port && u.port !== "443" ? `:${u.port}` : "";
      return `https://${host}${port}`;
    }
    // ws:// — dev: HTTP API на 9090 (порт WS 8080 к API отношения не имеет).
    return `http://${host}:${devHttpPort}`;
  } catch {
    return defaultOrchestratorHttpUrl(env);
  }
}
