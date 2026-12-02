// client/hashcat_multiplier_smoke.test.ts
//
// Смокер ЕДИНИЦ и МНОЖИТЕЛЯ BunHashcatRunner — на строках status-json из
// testdata/ (реальные прогоны + одна явно помеченная синтетическая строка).
// hashcat/GPU НЕ запускается — проверяются чистые функции
// computeMultiplier / computeChunkPercentage.
//
//   M1. md5 mode 0, `?d?d`: progress [100,100] → keyspace 100 → multiplier=1;
//       проценты 0 → 50 → 100 по кандидатам.
//   M2. sha512 mode 1700, `?d`×7: реальный прогон отдал [10000000,10000000]
//       (КАНДИДАТЫ, mult=1 на этой GPU) — фиксируем.
//   M3. mode 1700 «multiplier>1» (СИНТЕТИЧЕСКАЯ строка: progress[1]=100000 при
//       keyspace 100 → multiplier=1000). Проценты по кандидатам, кламп 100.
//   M4. РЕГРЕСС бага: чанк НЕ покрывает весь keyspace (skip=40, limit=20,
//       totalKeyspace=100, progress[1]=1000) → multiplier=10 (по totalKeyspace),
//       а не 1000/(skip+limit)=50. К концу чанка ровно 100%.
//   M5. Guard'ы: totalKeyspace=0/undefined/negative/NaN, progress=0,
//       progress<keyspace → multiplier=1; нецелый ratio → округление.
//
// Запуск: bun run client/hashcat_multiplier_smoke.test.ts

import { readFileSync } from "fs";
import { join } from "path";
import {
    computeMultiplier,
    computeChunkPercentage,
    computeDoneCandidates,
} from "./adapters/driven/hashcat/BunHashcatRunner";

let failures = 0;
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
    if (!cond) failures++;
};

const testdataDir = join(import.meta.dir, "testdata");
const loadStatus = (name: string): any =>
    JSON.parse(readFileSync(join(testdataDir, name), "utf8"));

const md5 = loadStatus("md5_0_dd_status.json");
const sha512 = loadStatus("sha512_1700_d7_status.json");
const sha512Synthetic = loadStatus("sha512_1700_multiplier_synthetic.json");

// ── M1: реальный md5 mode 0, ?d?d (progress в КАНДИДАТАХ) ──
{
    const totalKeyspace = 100; // ?d?d
    const progressTotal = md5.progress[1];
    check("M1 md5 ?d?d: progress[1] == 100", progressTotal === 100, `got ${progressTotal}`);

    const mult = computeMultiplier(progressTotal, totalKeyspace);
    check("M1 md5 ?d?d: multiplier == 1", mult === 1, `got ${mult}`);

    const limit = 100;
    const pctStart = computeChunkPercentage(0, 0, limit, mult);
    const pctMid = computeChunkPercentage(50, 0, limit, mult);
    const pctEnd = computeChunkPercentage(100, 0, limit, mult);
    check("M1 md5 ?d?d: 0% → 50% → 100%",
        pctStart === 0 && pctMid === 50 && pctEnd === 100,
        `${pctStart}/${pctMid}/${pctEnd}`);
}

// ── M2: реальный sha512 mode 1700, ?d×7 (на этой GPU — тоже КАНДИДАТЫ) ──
{
    const totalKeyspace = 10_000_000; // ?d×7
    const progressTotal = sha512.progress[1];
    check("M2 sha512 ?d×7: progress[1] == 10000000",
        progressTotal === 10_000_000, `got ${progressTotal}`);

    const mult = computeMultiplier(progressTotal, totalKeyspace);
    check("M2 sha512 ?d×7 (на этой GPU кандидаты): multiplier == 1",
        mult === 1, `got ${mult}`);

    const pctEnd = computeChunkPercentage(10_000_000, 0, totalKeyspace, mult);
    check("M2 sha512 ?d×7: к концу чанка ровно 100%", pctEnd === 100, `got ${pctEnd}`);
}

// ── M3: синтетический mode 1700 с multiplier > 1 ──
// (на доступной GPU hashcat отдаёт кандидатов; строка помечена _note, но
//  формат — реальный status-json)
{
    const totalKeyspace = 100; // ?d?d
    const progressTotal = sha512Synthetic.progress[1]; // 100000
    const mult = computeMultiplier(progressTotal, totalKeyspace);
    check("M3 1700 mult>1: progress[1]=100000, keyspace=100 → multiplier=1000",
        mult === 1000, `got ${mult}`);

    const limit = 100;
    const pctMid = computeChunkPercentage(50_000, 0, limit, mult); // 50000/1000=50 канд.
    const pctEnd = computeChunkPercentage(100_000, 0, limit, mult); // 100000/1000=100 канд.
    check("M3 1700 mult>1: середина 50%", pctMid === 50, `got ${pctMid}`);
    check("M3 1700 mult>1: конец ровно 100%", pctEnd === 100, `got ${pctEnd}`);

    const pctOverflow = computeChunkPercentage(150_000, 0, limit, mult);
    check("M3 1700 mult>1: переполнение клампится в 100%", pctOverflow === 100,
        `got ${pctOverflow}`);
}

// ── M4: РЕГРЕСС — чанк НЕ покрывает весь keyspace ──
// totalKeyspace=100, progress[1]=1000 (mult=10), чанк limit=10.
// Старая эвристика progress[1]/(skip+limit)=1000/10=100 — ОШИБКА (это и был
// «mult:10 при ?d?d»/overhead). Правильно: 1000/totalKeyspace=10.
{
    const totalKeyspace = 100;
    const progressTotal = 1000; // 100 кандидатов × 10
    const mult = computeMultiplier(progressTotal, totalKeyspace);
    check("M4 sub-range: multiplier по totalKeyspace == 10 (а не 1000/(0+10)=100)",
        mult === 10 && Math.round(progressTotal / 10) === 100,
        `mult=${mult}, old=${Math.round(progressTotal / 10)}`);

    const limit = 10;
    const startIter = 0;
    const pctMid = computeChunkPercentage(50, startIter, limit, mult); // 50/10=5 канд → 50%
    const pctEnd = computeChunkPercentage(100, startIter, limit, mult); // 100%
    check("M4 sub-range: середина чанка 50%", pctMid === 50, `got ${pctMid}`);
    check("M4 sub-range: к концу чанка ровно 100% (не >100)", pctEnd === 100,
        `got ${pctEnd}`);
}

// ── M5: guard'ы и защита от мусора ──
{
    check("M5 totalKeyspace=0 → multiplier=1", computeMultiplier(100, 0) === 1);
    check("M5 totalKeyspace=undefined → multiplier=1",
        computeMultiplier(100, undefined) === 1);
    check("M5 totalKeyspace=null → multiplier=1", computeMultiplier(100, null) === 1);
    check("M5 totalKeyspace<0 → multiplier=1", computeMultiplier(100, -5) === 1);
    check("M5 totalKeyspace=NaN → multiplier=1", computeMultiplier(100, NaN) === 1);
    check("M5 progressTotal=0 → multiplier=1", computeMultiplier(0, 100) === 1);
    check("M5 progressTotal<totalKeyspace → multiplier=1",
        computeMultiplier(50, 100) === 1);
    check("M5 progressTotal=NaN → multiplier=1", computeMultiplier(NaN, 100) === 1);

    // Нецелый ratio: округляем (2.5 → 3), не падаем (warn в лог).
    const rounded = computeMultiplier(250, 100);
    check("M5 нецелый ratio 2.5 → округление до 3 (без падения)", rounded === 3,
        `got ${rounded}`);

    check("M5 computeChunkPercentage limit=0 → 0 (без деления на 0)",
        computeChunkPercentage(100, 0, 0, 1) === 0);
}

// ── M6: отработанные кандидаты по АБСОЛЮТНОЙ позиции (position = current/mult) ──
// Единственный финальный статус (start, которого мы не видели, не нужен):
// skip=40, limit=20, mult=1, current=60 → (60-40)/1 = 20 кандидатов = limit.
{
    check("M6 done: skip=40 limit=20 current=60 → 20 кандидатов",
        computeDoneCandidates(60, 40, 1, 20) === 20);
    check("M6 done: skip=0 limit=100 current=100 → 100",
        computeDoneCandidates(100, 0, 1, 100) === 100);
    check("M6 done: переполнение (150000 при mult=1000, limit=100) → кламп 100",
        computeDoneCandidates(150_000, 0, 1000, 100) === 100);
    check("M6 done: нет прогресса (current=skip) → 0",
        computeDoneCandidates(40, 40, 1, 20) === 0);
}

console.log(failures === 0 ? "\nALL OK" : `\nFAILURES: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
