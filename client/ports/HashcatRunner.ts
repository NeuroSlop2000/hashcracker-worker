import { Chunk } from "../domain/entities"
import { FoundHashPair } from "../../shared/types"

/**
 * Прогресс-измерение из одного статус-отчёта hashcat.
 * См. легенду терминологии в `shared/types.ts`.
 */
export interface HashcatProgress {
    /**
     * Мгновенная скорость hashcat (devices[0].speed) в ИТЕРАЦИЯХ/с — внутренние
     * единицы счётчика hashcat (H/s hashcat). Кандидатов/с = hcSpeed / multiplier.
     */
    hcSpeed: number
    /** Температура устройства (°C). */
    temperature: number
    /** Прогресс чанка 0..100 по КАНДИДАТАМ (position внутри skip..skip+limit). */
    percentage: number
    /**
     * Абсолютная позиция в keyspace в КАНДИДАТАХ (итерации / multiplier).
     * Сервер по ней считает task/batch/chunk %.
     */
    position: number
    /**
     * Во сколько раз внутренний счётчик hashcat (progress/speed) больше числа
     * КАНДИДАТОВ (эффект AVX). mode 1700 CPU ≈ 1000.
     * Связь: кандидаты = итерации hashcat / multiplier.
     */
    multiplier: number
    chunkId: string
}

/** Итог выполнения чанка (получается из AsyncGenerator последним результатом). */
export interface HashcatResult {
    /** true — есть хотя бы одна находка (одиночный режим: см. password). */
    found: boolean
    /**
     * Одиночный режим (hashCount === 1): найденный пароль.
     * В hashfile-режиме паролей много — используйте `foundHashes`.
     */
    password?: string
    /**
     * Найденные пары «хеш:пароль» (hashfile-режим). Обратная совместимость:
     * одиночный режим по-прежнему отдаёт `found`/`password`, а здесь может
     * быть массив из одной пары.
     */
    foundHashes?: FoundHashPair[]
    /** Все прогресс-измерения в ходе чанка. */
    progress: HashcatProgress[]
    /** Полное время чанка в мс, включая накладные расходы. */
    elapsedMs: number
    /** Фактически отработанные КАНДИДАТЫ (итерации / multiplier). */
    hashesProcessed: number
}

/**
 * Настройки запуска hashcat из конфигурации воркера (см. shared/workerConfig.ts).
 * Применяются при старте очередного чанка.
 */
export interface HashcatRunOptions {
    /** Типы устройств `-D`/`--opencl-device-types` (1=CPU, 2=GPU, 3=FPGA, 4=DSP). Пусто — авто. */
    deviceTypes: number[]
    /**
     * Конкретные устройства `-d`/`--backend-devices` (ID из `hashcat -I`).
     * Пусто — hashcat использует ВСЕ доступные устройства (авто).
     */
    deviceIds: number[]
    /** Профиль нагрузки `-w`/`--workload-profile` 1..4; null — не задано. */
    workloadProfile: number | null
    /** `--force`. */
    force: boolean
    /** Дополнительные произвольные аргументы (передаются как есть). */
    extraArgs: string[]
    /**
     * Путь к potfile-файлу воркера (`--potfile-path`): локальный potfile,
     * «капитал воркера». При наличии hashcat НЕ пропускает известные хеши через
     * `--potfile-disable`, а читает этот файл и не тратит время на уже найденные
     * пароли. Если не задан — potfile отключается (прежнее поведение).
     */
    potfilePath?: string
}

export interface HashcatRunner {
    run(chunk: Chunk): AsyncGenerator<HashcatProgress, HashcatResult, undefined>
    abort(): Promise<void>
    /** Установить актуальные настройки запуска hashcat (действуют со следующего чанка). */
    setOptions(options: HashcatRunOptions): void
}
