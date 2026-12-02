// client/ports/PotfileSyncClient.ts
//
// Порт синхронизации potfile с сетью (через сервер-релей, `POST /api/v1/potfile/sync`).
// Один вызов: публикует новые находки И возвращает дельту записей, которых
// у воркера ещё нет. Реализация — `HttpPotfileSyncClient.ts`.

import { PotfileEntry, PotfileSyncResponse } from "../../shared/potfile"

export interface PotfileSyncClient {
    /**
     * @param publish  новые локальные находки воркера (публикуются релею)
     * @param since    курсор дельты (максимальный sequence, уже виденный воркером)
     * @returns дельта записей + новый курсор (`next`).
     */
    sync(
        publish: PotfileEntry[],
        since: number,
    ): Promise<PotfileSyncResponse>
}