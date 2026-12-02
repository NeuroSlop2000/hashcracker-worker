// client/adapters/driven/potfile/Ed25519PotfileSigner.ts
//
// Подпись находок воркером ключом Ed25519. Каждый воркер владеет уникальной
// парой ключей, хранящейся локально (JWK JSON). Подписывается каноническое тело
// записи (`potfileCanonicalPayload`) — так любой участник может проверить
// источник без доверия к серверу-релею.
//
// Bun: `crypto.subtle` нативно поддерживает Ed25519 (generateKey/sign/verify).
// Ключ создаётся при первом запуске и переиспользуется (персистентность воркера).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs"
import { dirname } from "path"
import { workerLogger } from "../../../../shared/logger"
import { PotfileEntry, potfileCanonicalPayload } from "../../../../shared/potfile"
import { PotfileSigner } from "../../../ports/PotfileSigner"
import { resolveWorkerKeyPath } from "./paths"

function toBase64(bytes: ArrayBuffer): string {
    return Buffer.from(bytes).toString("base64")
}

/**
 * Ed25519-подписант находок воркера. Лениво инициализирует ключ при первом
 * использовании (sign/getPublicKeyBase64), чтобы не задерживать старт воркера.
 */
export class Ed25519PotfileSigner implements PotfileSigner {
    private readonly ready: Promise<void>
    private keyPair!: CryptoKeyPair
    private publicKeyBytes!: ArrayBuffer

    constructor(private readonly keyPath: string = resolveWorkerKeyPath()) {
        this.ready = this.init().catch((err) => {
            workerLogger.error("[POTFILE] Не удалось инициализировать ключ:", err)
            throw err
        })
    }

    private async init(): Promise<void> {
        const existing = await this.tryLoadKey()
        if (existing) {
            this.keyPair = existing
        } else {
            this.keyPair = (await crypto.subtle.generateKey(
                { name: "Ed25519" },
                true,
                ["sign", "verify"],
            )) as CryptoKeyPair
            await this.persistKey()
            workerLogger.info(
                `[POTFILE] Создан новый ключ воркера Ed25519: ${this.keyPath}`,
            )
        }
        this.publicKeyBytes = await crypto.subtle.exportKey(
            "raw",
            this.keyPair.publicKey,
        )
        workerLogger.debug(
            `[POTFILE] Публичный ключ воркера (Ed25519): ${toBase64(this.publicKeyBytes)}`,
        )
    }

    async sign(entry: Omit<PotfileEntry, "signature">): Promise<PotfileEntry> {
        await this.ready
        const payload = potfileCanonicalPayload(entry)
        const signature = await crypto.subtle.sign(
            { name: "Ed25519" },
            this.keyPair.privateKey,
            new TextEncoder().encode(payload),
        )
        return { ...entry, signature: toBase64(signature) }
    }

    async getPublicKeyBase64(): Promise<string> {
        await this.ready
        return toBase64(this.publicKeyBytes)
    }

    /** Попытка прочитать ранее сохранённую пару ключей (JWK). */
    private async tryLoadKey(): Promise<CryptoKeyPair | null> {
        try {
            if (!existsSync(this.keyPath)) return null
            const jwk = JSON.parse(readFileSync(this.keyPath, "utf8")) as JsonWebKey
            const privateKey = await crypto.subtle.importKey(
                "jwk",
                jwk,
                { name: "Ed25519" },
                true,
                ["sign"],
            )
            const publicKey = await crypto.subtle.importKey(
                "jwk",
                {
                    crv: "Ed25519",
                    kty: "OKP",
                    x: jwk.x,
                    ext: true,
                    key_ops: ["verify"],
                },
                { name: "Ed25519" },
                true,
                ["verify"],
            )
            return { privateKey, publicKey }
        } catch (err) {
            workerLogger.warn(
                `[POTFILE] Не удалось загрузить ключ ${this.keyPath} (создам новый):`,
                err,
            )
            return null
        }
    }

    /** Сохранить закрытый ключ (JWK) атомарно. */
    private async persistKey(): Promise<void> {
        const jwk = await crypto.subtle.exportKey("jwk", this.keyPair.privateKey)
        mkdirSync(dirname(this.keyPath), { recursive: true })
        const tmpPath = `${this.keyPath}.tmp`
        writeFileSync(tmpPath, `${JSON.stringify(jwk, null, 2)}\n`, "utf8")
        renameSync(tmpPath, this.keyPath)
    }
}