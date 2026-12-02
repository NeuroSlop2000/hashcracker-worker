// client/hashcat_hashfile_args_smoke.test.ts
//
// Смокер hashfile-режима BunHashcatRunner БЕЗ запуска hashcat:
//   A1. argv: `-m <mode> <hashfile> -a 3 <mask> --skip --limit --outfile
//       <tmp> --outfile-format 1,2` + potfile/restore/status-json.
//       (Формат 2 = ТОЛЬКО plain; хеш в outfile не попадает — проверено на
//       hashcat 7.1.2, поэтому воркер просит hash+plain = 1,2.)
//   A2. Одиночный режим (hasHashList=false) — прежний argv с hashValue.
//   A3. Парсинг outfile: hash:plain, несколько строк, `:` в пароле, мусор.
//   A4. Обратная совместимость: hashCount==1 → found/password, batch → массив.
//
// Запуск: bun run client/hashcat_hashfile_args_smoke.test.ts
// GPU/hashcat не требуется — только чистые функции.

import { Chunk } from "./domain/entities"
import {
    buildHashcatArgs,
    parseOutfileLines,
    summarizeFindings,
} from "./adapters/driven/hashcat/BunHashcatRunner"
import { HashcatRunOptions } from "./ports/HashcatRunner"

let failures = 0
const check = (label: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "OK" : "FAIL"} ${label}${detail ? " — " + detail : ""}`)
    if (!cond) failures++
}

const options: HashcatRunOptions = {
    deviceTypes: [],
    deviceIds: [],
    workloadProfile: null,
    force: false,
    extraArgs: [],
    potfilePath: "/data/hashcat.potfile",
}

// ── A1: hashfile-режим ──
{
    const chunk = new Chunk(
        "abcdef12-3456-7890-abcd-ef1234567890",
        "task-batch",
        0,
        "", // у batch hashValue пустой
        "?d?d?d",
        10,
        100,
        "1/2-2bba",
        undefined,
        3, // hashCount
        true, // hasHashList
        "/data/hashes/task-batch.txt",
        "/data/outfiles/chunk.out",
    )
    const args = buildHashcatArgs(chunk, options)
    const joined = args.join(" ")

    check(
        "A1 hashfile вместо хеша: -m 0 -a 3 <file> <mask>",
        args[0] === "-m" &&
            args[1] === "0" &&
            args[2] === "-a" &&
            args[3] === "3" &&
            args[4] === "/data/hashes/task-batch.txt" &&
            args[5] === "?d?d?d",
        args.slice(0, 6).join(" "),
    )
    check(
        "A1 skip/limit переданы",
        joined.includes("--skip 10") && joined.includes("--limit 100"),
    )
    check(
        "A1 outfile + формат hash,plain (1,2)",
        joined.includes("--outfile /data/outfiles/chunk.out") &&
            joined.includes("--outfile-format 1,2"),
    )
    check(
        "A1 potfile-path/restore-disable/status-json на месте",
        joined.includes("--potfile-path /data/hashcat.potfile") &&
            joined.includes("--restore-disable") &&
            joined.includes("--status-json"),
    )
    check("A1 potfile-disable НЕ добавлен", !joined.includes("--potfile-disable"))
    check("A1 сессия уникальна по чанку", joined.includes("hc_chunk_abcdef12"))
}

// ── A2: одиночный режим (совместимость) ──
{
    const chunk = new Chunk(
        "ffffffff-0000-0000-0000-000000000000",
        "task-single",
        1000,
        "5f4dcc3b5aa765d61d8327deb882cf99",
        "?d?d",
        0,
        50,
    )
    const args = buildHashcatArgs(chunk, { ...options, potfilePath: undefined })
    const joined = args.join(" ")
    check(
        "A2 hashValue вместо файла",
        args[4] === "5f4dcc3b5aa765d61d8327deb882cf99",
        args[4],
    )
    check("A2 без --outfile", !joined.includes("--outfile"))
    check("A2 без potfilePath → --potfile-disable", joined.includes("--potfile-disable"))
}

// ── A3: парсинг outfile ──
{
    const text = [
        "5f4dcc3b5aa765d61d8327deb882cf99:password",
        "e10adc3949ba59abbe56e057f20f883e:123456",
        // пароль с двоеточиями — режем по ПЕРВОМУ ':'
        "$2b$05$abcdefghijklmnopqrstuv:pa:ss:word",
        "",
        "мусорная строка без двоеточия",
        ":пустой хеш",
        "hashбезпароля:",
        "\r",
    ].join("\r\n")
    const pairs = parseOutfileLines(text)
    check("A3 найдено 3 валидные пары", pairs.length === 3, `len=${pairs.length}`)
    check(
        "A3 hash:plain",
        pairs[0].hash === "5f4dcc3b5aa765d61d8327deb882cf99" &&
            pairs[0].password === "password",
    )
    check(
        "A3 пароль с ':' сохранён целиком",
        pairs[2].password === "pa:ss:word",
        pairs[2]?.password,
    )
    check(
        "A3 мусорные строки отброшены",
        !pairs.some((p) => p.hash === "" || p.password === ""),
    )
    check("A3 пустой текст → []", parseOutfileLines("").length === 0)
}

// ── A4: сводка результата ──
{
    const single = summarizeFindings(
        [{ hash: "5f4dcc3b5aa765d61d8327deb882cf99", password: "password" }],
        1,
    )
    check(
        "A4 hashCount=1: found+password (старый контракт)",
        single.found === true && single.password === "password",
    )
    check("A4 hashCount=1: foundHashes тоже есть", single.foundHashes?.length === 1)

    const batch = summarizeFindings(
        [
            { hash: "aaa", password: "p1" },
            { hash: "bbb", password: "p2" },
        ],
        2,
    )
    check(
        "A4 batch: foundHashes-массив, password не задан",
        batch.found === true &&
            batch.foundHashes?.length === 2 &&
            batch.password === undefined,
    )

    const none = summarizeFindings([], 5)
    check("A4 нет находок → found=false", none.found === false && !none.foundHashes)
}

console.log(failures === 0 ? "\nALL OK" : `\nFAILURES: ${failures}`)
process.exit(failures === 0 ? 0 : 1)
