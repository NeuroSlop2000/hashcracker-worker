// client/ports/PotfileSigner.ts
//
// Порт подписи находок воркером. Каждый воркер владеет ключом Ed25519
// (реализация хранит его локально). При находке воркер подписывает каноническое
// тело записи (`potfileCanonicalPayload`), чтобы любой участник сети мог
// проверить источник без доверия к релею.

import { PotfileEntry } from "../../shared/potfile"

export interface PotfileSigner {
    /**
     * Подписать находку: вернуть полную запись PotfileEntry с заполненной
     * подписью (Ed25519, base64).
     */
    sign(entry: Omit<PotfileEntry, "signature">): Promise<PotfileEntry>

    /** Публичный ключ воркера (raw Ed25519, base64) — для верификации подписей. */
    getPublicKeyBase64(): Promise<string>
}