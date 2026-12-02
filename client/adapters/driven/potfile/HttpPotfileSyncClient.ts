// client/adapters/driven/potfile/HttpPotfileSyncClient.ts
//
// Синхронизация potfile через сервер-релей (временный relay) по REST
// `POST /api/v1/potfile/sync`. Один запрос: публикует новые находки воркера И
// возвращает дельту записей (`since`-курсор). Реализация порта `PotfileSyncClient`.

import {
    PotfileEntry,
    PotfileSyncRequest,
    PotfileSyncResponse,
} from "../../../../shared/potfile"
import { PotfileSyncClient } from "../../../ports/PotfileSyncClient"

export class HttpPotfileSyncClient implements PotfileSyncClient {
    constructor(
        /** Геттер HTTP base URL оркестратора (вычисляется на каждый запрос). */
        private readonly getApiUrl: () => string,
        /** Геттер workerId воркера (может меняться при реконфигурации). */
        private readonly getWorkerId: () => string,
        /** Геттер worker API-ключа — обязателен для аутентификации запроса. */
        private readonly getApiKey: () => string,
        /**
         * Геттер публичного ключа Ed25519 воркера (raw, base64). Сервер
         * сохраняет его при первом sync и проверяет подписи находок. Если не
         * задан — сервер отклонит публикации как неподписанные (старый клиент).
         */
        private readonly getPublicKey?: () => Promise<string>,
    ) {}

    async sync(
        publish: PotfileEntry[],
        since: number,
    ): Promise<PotfileSyncResponse> {
        // Публичный ключ передаём, только когда он реально нужен/доступен:
        // ошибка получения ключа не должна ломать сам sync (дельту воркер
        // всё равно получит, а публикации уйдут следующим разом).
        let publicKey: string | undefined
        if (this.getPublicKey) {
            try {
                publicKey = await this.getPublicKey()
            } catch {
                publicKey = undefined
            }
        }
        const body: PotfileSyncRequest = {
            workerId: this.getWorkerId(),
            publish,
            since,
            ...(publicKey ? { publicKey } : {}),
        }
        const res = await fetch(`${this.getApiUrl()}/api/v1/potfile/sync`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                // Endpoint защищённый: без валидного worker-ключа сервер отвечает
                // 401 {error:"Unauthorized"} (раньше ключ не передавался вовсе).
                "X-API-Key": this.getApiKey(),
            },
            body: JSON.stringify(body),
        })
        if (!res.ok) {
            throw new Error(
                `potfile sync failed: HTTP ${res.status} ${await res.text().catch(() => "")}`,
            )
        }
        return (await res.json()) as PotfileSyncResponse
    }
}