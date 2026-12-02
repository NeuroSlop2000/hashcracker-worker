import { workerLogger } from "../../../../shared/logger";
import { ServerMessage, ClientMessage } from "../../../../shared/types";
import { Chunk } from "../../../domain/entities";

export type MessageHandler = (msg: ServerMessage) => void;
export type ReconnectHandler = () => void;

/**
 * Расписание интервалов (мс) между попытками подключения к оркестратору после
 * неудачи: сразу → 5с → 10с → 20с → 60с → 120с → 180с → 300с → 600с.
 *
 * Первый повтор — немедленно (`0` = «сразу»), дальше интервал растёт, чтобы не
 * долбить недоступный сервер. Когда список исчерпан, попытки продолжаются с
 * максимальным интервалом (600с), пока воркер жив.
 */
const RECONNECT_DELAYS = [
  0, // сразу
  5_000, // 5 сек
  10_000, // 10 сек
  20_000, // 20 сек
  60_000, // 60 сек
  120_000, // 120 сек
  180_000, // 180 сек
  300_000, // 300 сек
  600_000, // 600 сек
];
const MAX_DELAY_INDEX = RECONNECT_DELAYS.length - 1;

export class WebSocketClientAdapter {
  private ws: WebSocket | null = null;
  private handlers: MessageHandler[] = [];
  private reconnectHandlers: ReconnectHandler[] = [];
  private disconnectHandlers: ReconnectHandler[] = [];
  private workerId: string;
  private apiKey: string;
  private shouldReconnect = true;
  /** Индекс следующего интервала в RECONNECT_DELAYS (растёт до MAX_DELAY_INDEX). */
  private attempt = 0;
  /** Таймер отложенного переподключения (защита от двойного планирования). */
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Есть ли сейчас живое WebSocket-соединение с оркестратором. */
  private connected = false;

  /**
   * @param serverUrl - WebSocket server URL (e.g., ws://localhost:8080)
   * @param workerId - Optional custom worker identifier. If not provided,
   *                    uses WORKER_NAME env var or a random UUID.
   * @param apiKey - API-ключ воркера (после регистрации). Передаётся в URL как
   *                  `?apiKey=…` — сервер выводит workerId ИЗ этого ключа.
   */
  constructor(
    private serverUrl: string,
    workerId?: string,
    apiKey: string = "",
  ) {
    this.workerId =
      workerId ||
      process.env.WORKER_NAME ||
      `worker-${crypto.randomUUID().slice(0, 8)}`;
    this.apiKey = apiKey.trim();
  }

  /**
   * Запустить цикл подключения к оркестратору.
   *
   * НЕ бросает исключений и НЕ завершает процесс: если сервер недоступен,
   * повторяет попытки по расписанию RECONNECT_DELAYS (сразу, 5с, 10с, …).
   * Фактический статус связи сообщается через обработчики onReconnect /
   * onDisconnect, поэтому воркер (и его веб-интерфейс) продолжает жить.
   */
  connect(): void {
    this.shouldReconnect = true;
    this.attempt = 0;
    this.connected = false;
    this.clearReconnectTimer();
    this.openSocket();
  }

  /** Одна попытка установить WebSocket-соединение. */
  private openSocket(): void {
    if (!this.shouldReconnect) return;
    this.clearReconnectTimer();

    // Append workerId as query parameter for server-side identification,
    // plus API-ключ: сервер выводит workerId ИЗ ключа (не из query-параметра),
    // поэтому «прикинуться» другим воркером нельзя.
    const url =
      `${this.serverUrl}?workerId=${encodeURIComponent(this.workerId)}` +
      (this.apiKey ? `&apiKey=${encodeURIComponent(this.apiKey)}` : "");

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      workerLogger.warn(`[WS] Не удалось создать соединение: ${err}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      workerLogger.info(`Connected to server as ${this.workerId}`);
      // Успех — интервалы повторов сбрасываем.
      this.attempt = 0;
      this.setConnected(true);
    };

    ws.onmessage = (event: MessageEvent) => {
      try {
        const msg: ServerMessage = JSON.parse(event.data as string);
        this.handlers.forEach((handler) => handler(msg));
      } catch (err) {
        console.error("Invalid message from server:", err);
      }
    };

    ws.onclose = () => {
      // Снимаем обработчики с этого сокета, чтобы не плодить повторные срабатывания.
      ws.onopen = undefined;
      ws.onmessage = undefined;
      ws.onerror = undefined;
      ws.onclose = undefined;
      if (this.ws === ws) this.ws = null;

      // Если связь была — сообщаем о её потере (обновит веб-интерфейс).
      this.setConnected(false);
      this.scheduleReconnect();
    };

    ws.onerror = (err: Event) => {
      // При ошибке соединения в большинстве реализаций следом приходит onclose,
      // где и планируется повторная попытка. Дубликат исключается таймером.
      workerLogger.error(`[WS] Ошибка соединения: ${err}`);
    };
  }

  /** Запланировать следующую попытку подключения с растущим интервалом. */
  private scheduleReconnect(): void {
    if (!this.shouldReconnect) return;
    if (this.reconnectTimer) return; // уже запланировано — не дублируем

    const delay = RECONNECT_DELAYS[Math.min(this.attempt, MAX_DELAY_INDEX)];
    // Следующая попытка пойдёт с большим интервалом.
    this.attempt = Math.min(this.attempt + 1, MAX_DELAY_INDEX);

    const label = delay === 0 ? "сразу" : `${delay / 1000} сек`;
    workerLogger.info(`[WS] Повторная попытка подключения через ${label}`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.openSocket();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  /** Изменить флаг соединения и оповестить обработчики при его смене. */
  private setConnected(value: boolean): void {
    if (this.connected === value) return;
    this.connected = value;
    if (value) {
      this.reconnectHandlers.forEach((handler) => handler());
    } else {
      this.disconnectHandlers.forEach((handler) => handler());
    }
  }

  onMessage(handler: MessageHandler): void {
    this.handlers.push(handler);
  }

  onReconnect(handler: ReconnectHandler): void {
    this.reconnectHandlers.push(handler);
  }

  onDisconnect(handler: ReconnectHandler): void {
    this.disconnectHandlers.push(handler);
  }

  send(message: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.close();
    }
  }

  getWorkerId(): string {
    return this.workerId;
  }

  /** Текущий API-ключ воркера (пустой, если ещё не зарегистрирован). */
  getApiKey(): string {
    return this.apiKey;
  }

  /** Текущий URL WebSocket-сервера (может меняться через конфигурацию). */
  getServerUrl(): string {
    return this.serverUrl;
  }

  /**
   * Перенаправить клиент на другой URL без перезапуска процесса.
   * Используется при изменении `wsServerUrl` в конфигурации воркера.
   * На новый адрес пробуем подключиться сразу (сброс расписания повторов).
   */
  reconnectTo(url: string): void {
    if (url === this.serverUrl) return;
    workerLogger.info(`[WS] Смена адреса оркестратора: ${this.serverUrl} → ${url}`);
    this.serverUrl = url;
    this.attempt = 0;
    this.shouldReconnect = true;
    this.clearReconnectTimer();
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      // Закрытие активирует onclose → планирование повтора уже на новый URL
      // (serverUrl обновлён выше; attempt=0 → повтор «сразу»).
      this.ws.close();
    } else {
      this.openSocket();
    }
  }

  /**
   * Обновить учётные данные после пере-регистрации (runner: оркестратор хранит
   * identity in-memory, поэтому после его перезапуска сохранённый apiKey
   * «протухает» — воркер должен пере-зарегистрироваться и переподключиться).
   * Если workerId или apiKey изменились — переподключаемся с новыми данными
   * (иначе оставляем как есть, не дёргая живое/запланированное соединение).
   */
  updateIdentity(workerId: string | undefined, apiKey: string): void {
    const key = apiKey.trim();
    let changed = false;
    if (workerId && workerId !== this.workerId) {
      this.workerId = workerId;
      changed = true;
    }
    if (key && key !== this.apiKey) {
      this.apiKey = key;
      changed = true;
    }
    if (!changed) return;
    workerLogger.info("[WS] Учётные данные обновлены (пере-регистрация); переподключаюсь...");
    this.attempt = 0;
    this.shouldReconnect = true;
    this.clearReconnectTimer();
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      // Закрытие активирует onclose → подключение уже с новым workerId/apiKey.
      this.ws.close();
    } else {
      this.openSocket();
    }
  }
}
