// client/adapters/driven/config/WorkerConfigFileStore.ts
//
// Хранилище конфигурации воркера в JSON-файле (по умолчанию `worker.config.json`
// в папке сборки/бандла). Отвечает за чтение, валидацию, атомарную запись и
// горячую перезагрузку (fs.watch). Чистая логика типов/валидации — в
// `shared/workerConfig.ts`.
//
// Поиск файла конфигурации (первый найденный выигрывает):
//   1) переменная окружения WORKER_CONFIG_FILE   — явный путь (override/отладка)
//   2) корень бандла (BUNDLE_DIR / каталог рядом с бинарём) — папка сборки:
//      там же лежит встроенный hashcat и webui
//   3) текущий рабочий каталог (fallback для dev-режима)

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { workerLogger } from "../../../../shared/logger";
import {
    createDefaultWorkerConfig,
    deepMerge,
    sanitizeWorkerConfig,
    WORKER_CONFIG_FILENAME,
    type WorkerConfig,
} from "../../../../shared/workerConfig";

/** Путь к файлу конфигурации по умолчанию в папке сборки/бандла. */
export function resolveWorkerConfigPath(): string {
    // 1) Явный путь через переменную окружения.
    const fromEnv = process.env.WORKER_CONFIG_FILE;
    if (fromEnv) return fromEnv;

    // 2) Каталог бандла, заданный вручную.
    if (process.env.BUNDLE_DIR) {
        return join(process.env.BUNDLE_DIR, WORKER_CONFIG_FILENAME);
    }

    // 3) Собранный standalone-воркер (bun build --compile): process.execPath —
    //    настоящий бинарь, а import.meta.dir указывает в виртуальную ФС /$bunfs.
    //    Кладём конфиг рядом с бинарём (это и есть «папка сборки»).
    const isCompiled =
        typeof import.meta.dir === "string" && import.meta.dir.startsWith("/$bunfs");
    if (
        isCompiled &&
        typeof process !== "undefined" &&
        process.execPath &&
        process.execPath.length > 0
    ) {
        return join(dirname(process.execPath), WORKER_CONFIG_FILENAME);
    }

    // 4) dev-режим (`bun run`): конфиг — в каталоге исходников клиента.
    if (import.meta.dir && import.meta.dir.length > 0) {
        return join(import.meta.dir, "..", "..", WORKER_CONFIG_FILENAME);
    }

    // 5) Fallback — текущий рабочий каталог.
    return join(process.cwd(), WORKER_CONFIG_FILENAME);
}

/** Обработчик изменения конфигурации (после перезагрузки файла или обновления). */
export type ConfigChangeHandler = (config: WorkerConfig) => void;

/** Результат применения patch-обновления. */
export type ConfigUpdateResult =
    | { ok: true; config: WorkerConfig }
    | { ok: false; error: string };

/**
 * Хранилище конфигурации воркера в JSON-файле: загружает при создании, позволяет
 * частично обновлять настройки (`update`), атомарно сбрасывает на диск и следит
 * за изменениями файла (редактирование вручную тоже применяется без перезапуска).
 */
export class WorkerConfigFileStore {
    private readonly path: string;
    private config: WorkerConfig;
    private handlers: ConfigChangeHandler[] = [];
    /** Периодический опрос mtime файла (горячая перезагрузка внешних правок). */
    private pollTimer: ReturnType<typeof setInterval> | null = null;
    private lastMtimeMs = 0;
    private reloadTimer: ReturnType<typeof setTimeout> | null = null;
    /** Период опроса файла для внешних (не через web-UI) правок. */
    private static readonly POLL_MS = 2000;

    constructor(path?: string) {
        this.path = path ?? resolveWorkerConfigPath();
        this.config = this.readFromDisk(true);
    }

    /** Полный путь к файлу конфигурации. */
    get filePath(): string {
        return this.path;
    }

    /** Актуальная конфигурация (без глубокого клонирования — только чтение). */
    getConfig(): WorkerConfig {
        return this.config;
    }

    /** JSON-копия конфигурации (для передачи наружу и сравнения). */
    getConfigSnapshot(): WorkerConfig {
        return JSON.parse(JSON.stringify(this.config)) as WorkerConfig;
    }

    /**
     * Частичное обновление конфигурации: patch-объект накладывается поверх текущей,
     * результат валидируется и (в случае успеха) сохраняется в файл.
     */
    update(patch: unknown): ConfigUpdateResult {
        const merged = deepMerge(this.getConfigSnapshot(), patch);
        const res = sanitizeWorkerConfig(merged);
        if (!res.ok) return { ok: false, error: res.error };

        this.config = res.value;
        this.saveToDisk();
        this.emit(this.config);
        workerLogger.info(
            `[CONFIG] Конфигурация обновлена (enabled=${this.config.enabled}, wsServerUrl='${this.config.wsServerUrl}'): ${this.path}`,
        );
        return { ok: true, config: this.getConfigSnapshot() };
    }

    /** Подписка на изменения конфигурации (в т.ч. внешние правки файла). */
    onChange(handler: ConfigChangeHandler): void {
        this.handlers.push(handler);
    }
/** Начать слежение за файлом для горячей перезагрузки (опрос mtime, кроссплатформенно). */
    startWatching(): void {
        if (this.pollTimer) return;
        mkdirSync(dirname(this.path), { recursive: true });
        this.captureMtime();
        this.pollTimer = setInterval(() => this.pollForChange(), WorkerConfigFileStore.POLL_MS);
        // Не держим процесс живым из-за таймера опроса.
        if (typeof (this.pollTimer as { unref?: () => void }).unref === "function") {
            (this.pollTimer as { unref: () => void }).unref();
        }
        workerLogger.info(`[CONFIG] Слежу за изменениями файла ${this.path} (опрос каждые ${WorkerConfigFileStore.POLL_MS} мс)`);
    }

    /** Отключить слежение за файлом. */
    stopWatching(): void {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = null;
        }
    }

    /** Запомнить актуальный mtime файла (0, если файла нет). */
    private captureMtime(): void {
        try {
            this.lastMtimeMs = existsSync(this.path) ? statSync(this.path).mtimeMs : 0;
        } catch {
            this.lastMtimeMs = 0;
        }
    }

    /** Если mtime изменился — перечитать файл (с дебаунсом). */
    private pollForChange(): void {
        let mtime = 0;
        try {
            mtime = existsSync(this.path) ? statSync(this.path).mtimeMs : 0;
        } catch {
            mtime = 0;
        }
        if (mtime !== this.lastMtimeMs) {
            this.lastMtimeMs = mtime;
            this.scheduleReload();
        }
    }

    // ── Внутреннее ───────────────────────────────────────────────────────────

    /** Прочитать файл, нормализовать; при первом запуске создать дефолтный. */
    private readFromDisk(createIfMissing: boolean): WorkerConfig {
        if (!existsSync(this.path)) {
            const defaults = createDefaultWorkerConfig();
            if (createIfMissing) {
                try {
                    mkdirSync(dirname(this.path), { recursive: true });
                    this.writeAtomic(defaults);
                    workerLogger.info(
                        `[CONFIG] Создан дефолтный файл конфигурации: ${this.path}`,
                    );
                } catch (err) {
                    workerLogger.warn(
                        `[CONFIG] Не удалось создать ${this.path}:`,
                        err,
                    );
                }
            }
            return defaults;
        }

        let raw: unknown;
        try {
            raw = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
        } catch (err) {
            workerLogger.warn(
                `[CONFIG] Невалидный JSON в ${this.path}, использую дефолт:`,
                err,
            );
            return createDefaultWorkerConfig();
        }

        const res = sanitizeWorkerConfig(raw);
        if (!res.ok) {
            workerLogger.warn(
                `[CONFIG] Ошибка конфигурации в ${this.path}: ${res.error}. Использую дефолт.`,
            );
            return createDefaultWorkerConfig();
        }
        return res.value;
    }
/** Перечитать файл и разослать изменение, если содержимое реально изменилось. */
    private reloadFromDisk(): void {
        const next = this.readFromDisk(false);
        if (JSON.stringify(next) !== JSON.stringify(this.config)) {
            this.config = next;
            workerLogger.info("[CONFIG] Файл конфигурации изменился — применяю");
            this.emit(this.config);
        }
    }

    private scheduleReload(): void {
        // Небольшой дебаунс: атомарная запись меняет и .tmp, и сам файл.
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            this.reloadFromDisk();
        }, 150);
    }

    private saveToDisk(): void {
        try {
            mkdirSync(dirname(this.path), { recursive: true });
            this.writeAtomic(this.config);
        } catch (err) {
            workerLogger.error("[CONFIG] Не удалось сохранить конфигурацию:", err);
        }
    }

    /** Атомарная запись: сначала во временный файл, затем rename поверх основного. */
    private writeAtomic(config: WorkerConfig): void {
        const payload = `${JSON.stringify(config, null, 2)}\n`;
        const tmpPath = `${this.path}.tmp`;
        writeFileSync(tmpPath, payload, "utf8");
        renameSync(tmpPath, this.path);
    }

    private emit(config: WorkerConfig): void {
        for (const handler of this.handlers) {
            try {
                handler(config);
            } catch (err) {
                workerLogger.warn(
                    "[CONFIG] Ошибка в обработчике изменения конфигурации:",
                    err,
                );
            }
        }
    }
}