// hashcatLocator.ts
//
// Кроссплатформенный поиск исполняемого файла hashcat для воркера.
//
// Приоритет поиска (первый найденный выигрывает):
//   1) переменная окружения HASHCAT_BIN          — явный путь (override/отладка)
//   2) BUNDLE_DIR/hashcat/hashcat[.exe]          — каталог, заданный вручную
//   3) <каталог запущенного воркера>/hashcat/…   — «релизный бандл»: рядом с
//                                                  собранным воркером
//                                                  (bun build --compile) лежит
//                                                  папка hashcat/ с бинарём и
//                                                  modules/ OpenCL/ charsets/…
//   4) hashcat[.exe] в PATH                      — системная установка
//                                                  (dev-режим, Docker: dizcza)
//
// Зачем это нужно: собранный standalone-воркер должен уметь найти встроенный
// hashcat, не полагаясь на системный PATH (особенно важно для Windows, где
// hashcat по умолчанию не установлен вообще).
//
// NB: официальный дистрибутив hashcat кладёт бинарь Linux как `hashcat.bin`,
// а мы в scripts/build-release.sh нормализуем его в `hashcat`. Здесь поддержаны
// оба имени на случай не-нормализованной папки.

import { existsSync } from "fs";
import { dirname, join } from "path";

/** true на Windows (process.platform === "windows"). */
export function isWindows(): boolean {
	return typeof process !== "undefined" && process.platform === "windows";
}

/** Имя исполняемого файла hashcat в бандле: hashcat.exe на Windows, иначе hashcat. */
export function hashcatExeName(): string {
	return isWindows() ? "hashcat.exe" : "hashcat";
}

/**
 * Корень «релизного бандла» — каталог, где лежит папка hashcat/.
 * Работает и для скомпилированного бинаря, и (частично) для dev-режима.
 */
export function resolveBundleRoot(): string | undefined {
	// (a) Ручной каталог бандла — полезно при отладке, открывает путь к
	//     любому расположению hashcat без пересборки.
	if (process.env.BUNDLE_DIR) return process.env.BUNDLE_DIR;

	// (b) Каталог реального исполняемого файла. В собранном standalone-бинарe
	//     process.execPath — это настоящий путь на диске (в отличие от
	//     Bun.executablePath / import.meta.dir, которые в --compile режиме
	//     указывают на виртуальную ФС /$bunfs/...). Именно рядом с бинарём
	//     лежит папка hashcat/ в релизном бандле.
	if (typeof process !== "undefined" && process.execPath && process.execPath.length > 0) {
		return dirname(process.execPath);
	}

	// (c) Каталог исполняемого файла (Bun.executablePath) — fallback.
	if (typeof Bun !== "undefined" && Bun.executablePath && Bun.executablePath.length > 0) {
		return dirname(Bun.executablePath);
	}

	// (d) Каталог запущенного скрипта (только для bun run — dev-режим).
	if (import.meta.dir && import.meta.dir.length > 0) return import.meta.dir;

	return undefined;
}

/** Проверяем наличие встроенного hashcat в каталоге root/hashcat/. */
function bundledHashcat(root: string): string | undefined {
	const candidates = isWindows()
		? ["hashcat.exe"]
		: ["hashcat", "hashcat.bin"];
	for (const name of candidates) {
		const p = join(root, "hashcat", name);
		if (existsSync(p)) return p;
	}
	return undefined;
}

/**
 * Полный путь к исполняемому файлу hashcat (или имя для поиска в PATH),
 * которым воркер будет спавнить hashcat.
 */
export function resolveHashcatBinary(): string {
	// 1) Явный путь через переменную окружения.
	const fromEnv = process.env.HASHCAT_BIN;
	if (fromEnv) return fromEnv;

	// 2) Встроенный hashcat в релизном бандле (вручную / рядом с бинарём).
	const root = resolveBundleRoot();
	if (root) {
		const bundled = bundledHashcat(root);
		if (bundled) return bundled;
	}

	// 3) hashcat из PATH.
	return hashcatExeName();
}