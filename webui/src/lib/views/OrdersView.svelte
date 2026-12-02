<script lang="ts">
    // webui/src/lib/views/OrdersView.svelte
    // «Заказы» — площадка заказчика. Вход/регистрация, баланс кредитов, создание
    // заказов и отслеживание их статуса. Отделена от «Работы» (поставка мощностей).
    import * as worker from "../workerStore.svelte"
    import Metric from "../ui/Metric.svelte"
    import Panel from "../ui/Panel.svelte"
    import StatusDot from "../ui/StatusDot.svelte"
    import { formatBytes, formatEta, formatInt, formatNumber, formatRate } from "../format"
    import type {
        WebUiBatchOrderResult,
        WebUiBatchUploadState,
        WebUiOrderResultPage,
        WebUiOrderSummary,
    } from "../../../../shared/webUiProtocol"

    const orders = $derived(worker.state.orders)
    const authenticated = $derived(orders?.authenticated ?? false)

    let mode = $state<"login" | "register">("login")
    let username = $state("")
    let password = $state("")
    let creating = $state(false)
    let newHashType = $state("0")
    let newHashValue = $state("")
    let newMask = $state("?d?d?d?d?d?d")

    // ── Создание заказа: один хеш или список из файла (batch) ────────────────
    // Файл до 1 ГиБ нельзя гнать через WS `orders_create`, поэтому в режиме
    // «список» UI грузит его на локальный HTTP-эндпоинт воркера
    // `POST /api/v1/batch` (multipart), а воркер стримингом перекладывает тело
    // в оркестратор `POST /api/v1/tasks/batch` с account-токеном.
    let createMode = $state<"single" | "file">("single")
    let selectedFile = $state<File | null>(null)
    let fileInput = $state<HTMLInputElement | undefined>(undefined)
    let dragOver = $state(false)
    let upload = $state<WebUiBatchUploadState>({
        status: "idle",
        uploadedBytes: 0,
        totalBytes: 0,
        percent: 0,
    })

    /** Состояние найденных пар по конкретному заказу (ленивая загрузка). */
    interface OrderResultsState {
        open: boolean
        loading: boolean
        error: string | null
        items: string[]
        hashCount?: number
        foundCount?: number
        nextOffset?: number | null
    }
    let results = $state<Record<string, OrderResultsState>>({})
    let downloading = $state<Record<string, boolean>>({})
    let copied = $state<string | null>(null)

    const activeOrders = $derived(
        orders?.orders.filter((o) => o.status === "pending" || o.status === "active") ?? [],
    )
    const finishedOrders = $derived(
        orders?.orders.filter(
            (o) =>
                o.status === "completed" ||
                o.status === "partial" ||
                o.status === "failed",
        ) ?? [],
    )

    // ── Предварительная оценка стоимости (предпросмотр цены ДО размещения) ──
    // Оркестратор считает цену по hashmode+маске (POST /api/v1/jobs/estimate),
    // а не по значению хеша. Запрашиваем оценку с DEBOUNCE ~2с (после прекращения
    // ввода): на каждое изменение типа/маски таймер сбрасывается, чтобы не спамить
    // оркестратор (один запрос = вызов `hashcat --keyspace`). До ответа — «считаем…».
    const estimate = $derived(worker.state.estimate)
    const estimateLoading = $derived(worker.state.estimateLoading)
    const estimateError = $derived(worker.state.estimateError)

    // ── Платный замер мощности пула (когда ETA недоступна) ──
    // Если по hashmode ещё нет фактических скоростей, оркестратор не может
    // посчитать ETA (`estimate.etaSeconds === null`). Заказчик может оплатить
    // короткий пробный прогон (`POST /api/v1/pool/probe` через воркер): депозит
    // списывается с баланса, скорость пула измеряется, а при отсутствии
    // воркеров под hashmode депозит возвращается.
    const probe = $derived(worker.state.probe)
    const probeLoading = $derived(worker.state.probeLoading)
    const probeError = $derived(worker.state.probeError)
    // Двухшаговое подтверждение платной операции (замер списывает кредиты).
    let probeConfirm = $state(false)
    // Результат относим только к текущему hashmode — защита от устаревшей пробы
    // (пользователь уже сменил тип/маску, а ответ пришёл по прежнему замеру).
    const probeForEstimate = $derived(
        probe && estimate && probe.hashType === estimate.hashType ? probe : null,
    )
    // ETA по ИЗМЕРЕННОЙ скорости пула: (работа в очереди + эта задача) / скорость.
    const probeEta = $derived(
        estimate && probeForEstimate && probeForEstimate.poolSpeed > 0
            ? (estimate.demand + estimate.totalKeyspace) / probeForEstimate.poolSpeed
            : null,
    )
    // Смена типа/маски отменяет незавершённое подтверждение (цена уже другая).
    $effect(() => {
        void newHashType
        void newMask
        probeConfirm = false
    })
    /** Запустить платный замер (только после подтверждения). */
    function startProbe(): void {
        const ht = Number.parseInt(newHashType, 10)
        worker.requestProbe({
            hashType: Number.isInteger(ht) ? ht : 0,
            hashValue: newHashValue.trim(),
        })
        probeConfirm = false
    }
    let estimateTimer: ReturnType<typeof setTimeout> | undefined
    $effect(() => {
        // Читаем зависимости: `$effect` перезапускается при их изменении.
        void newHashType
        void newMask
        void authenticated
        if (!authenticated) return
        if (estimateTimer) clearTimeout(estimateTimer)
        estimateTimer = setTimeout(() => {
            const ht = Number.parseInt(newHashType, 10)
            const msk = newMask.trim()
            if (!msk) return // пустая маска — нечего считать
            worker.requestEstimate(Number.isInteger(ht) ? ht : 0, msk)
        }, 2000)
        // Cleanup: сброс таймера на каждом перезапуске эффекта и при размонтировании.
        return () => {
            if (estimateTimer) clearTimeout(estimateTimer)
        }
    })

    // ── Заказ по списку хешей: заголовки и выбор файла ───────────────────────
    /**
     * Заказ создан по списку хешей (batch), а не по одному хешу.
     *
     * У batch-задачи `hashValue` пустой (хеши лежат в `tasks.task_hashes`),
     * даже если в файле был ровно один хеш (`hashCount=1`). Одиночная задача
     * всегда имеет непустой `hashValue`, поэтому проверяем оба признака.
     */
    function isBatch(order: WebUiOrderSummary): boolean {
        return order.hashValue === "" || (order.hashCount ?? 1) > 1
    }

    /** Русская форма слова «хеш» для числа (1 хеш / 2 хеша / 5 хешей). */
    function pluralHashes(count: number): string {
        const mod10 = count % 10
        const mod100 = count % 100
        if (mod10 === 1 && mod100 !== 11) return "хеш"
        if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "хеша"
        return "хешей"
    }

    /** Заголовок заказа: у batch `hashValue` пустой — показываем число хешей. */
    function orderTitle(order: WebUiOrderSummary): string {
        if (isBatch(order)) {
            const count = order.hashCount ?? 0
            return `список: ${formatInt(count)} ${pluralHashes(count)}`
        }
        return order.hashValue || "—"
    }

    /** «найдено X из N» для batch-заказа (для одиночного — null). */
    function foundLabel(order: WebUiOrderSummary): string | null {
        if (!isBatch(order)) return null
        const total = order.hashCount ?? 1
        return `найдено ${formatInt(order.foundCount ?? 0)} из ${formatInt(total)}`
    }

    /** Человекочитаемая причина завершения (код сервера → подпись UI). */
    function reasonLabel(order: WebUiOrderSummary): string | null {
        switch (order.completionReason) {
            case "all_hashes_found":
                return "все хеши найдены"
            case "keyspace_exhausted":
                return "keyspace исчерпан"
            case "partial_chunks_abandoned":
                return "часть диапазонов не перебрана (abandoned)"
            case "all_chunks_abandoned":
                return "ни один диапазон не перебран"
            case "no_active_chunks":
                return "нет активных диапазонов"
            default:
                return null
        }
    }

    /** «выполнено частично: перебрано X из Y диапазонов, найдено K из N». */
    function partialLabel(order: WebUiOrderSummary): string {
        const covered = order.coverage?.coveredLoops ?? 0
        const total = order.coverage?.totalLoops ?? order.keyspaceLoops ?? 0
        const found = order.foundCount ?? 0
        const hashes = order.hashCount ?? 1
        return (
            `выполнено частично: перебрано ${formatInt(covered)} из ${formatInt(total)} диапазонов, ` +
            `найдено ${formatInt(found)} из ${formatInt(hashes)}`
        )
    }

    function pickFile(file: File | null | undefined): void {
        if (!file) return
        selectedFile = file
        upload = {
            status: "idle",
            fileName: file.name,
            fileSize: file.size,
            uploadedBytes: 0,
            totalBytes: file.size,
            percent: 0,
        }
    }

    function onFileChange(event: Event): void {
        const input = event.currentTarget as HTMLInputElement
        pickFile(input.files?.[0] ?? null)
    }

    function onDrop(event: DragEvent): void {
        event.preventDefault()
        dragOver = false
        pickFile(event.dataTransfer?.files?.[0] ?? null)
    }

    function clearFile(): void {
        selectedFile = null
        if (fileInput) fileInput.value = ""
        upload = { status: "idle", uploadedBytes: 0, totalBytes: 0, percent: 0 }
    }

    // ── Загрузка списка (XHR: прогресс по отправленным байтам) ───────────────
    function uploadBatch(): void {
        const file = selectedFile
        if (!file) return
        const hashType = Number.parseInt(newHashType, 10)
        const mask = newMask.trim()
        const form = new FormData()
        form.append("file", file, file.name)
        form.append("hashType", String(Number.isInteger(hashType) ? hashType : 0))
        form.append("mask", mask)

        upload = {
            status: "uploading",
            fileName: file.name,
            fileSize: file.size,
            uploadedBytes: 0,
            totalBytes: file.size,
            percent: 0,
        }

        const xhr = new XMLHttpRequest()
        xhr.open("POST", "/api/v1/batch")
        xhr.upload.onprogress = (event: ProgressEvent) => {
            if (!event.lengthComputable) return
            const percent = Math.min(100, Math.round((event.loaded / event.total) * 100))
            upload = {
                ...upload,
                status: "uploading",
                uploadedBytes: event.loaded,
                totalBytes: event.total,
                percent,
            }
        }
        xhr.onload = () => {
            let data: unknown = null
            try {
                data = xhr.responseText ? JSON.parse(xhr.responseText) : null
            } catch {
                data = null
            }
            if (xhr.status >= 200 && xhr.status < 300 && data) {
                const raw = data as Partial<WebUiBatchOrderResult>
                const result: WebUiBatchOrderResult = {
                    taskId: String(raw.taskId ?? ""),
                    hashCount: Number(raw.hashCount ?? 0),
                    duplicatesIgnored: Number(raw.duplicatesIgnored ?? 0),
                    keyspacePerHash: Number(raw.keyspacePerHash ?? 0),
                    price: Number(raw.price ?? 0),
                }
                upload = {
                    status: "done",
                    fileName: file.name,
                    fileSize: file.size,
                    uploadedBytes: file.size,
                    totalBytes: file.size,
                    percent: 100,
                    result,
                }
                selectedFile = null
                if (fileInput) fileInput.value = ""
                // Заказ создан на сервере — подтягиваем актуальный список.
                worker.ordersRefresh()
            } else {
                const message =
                    (data as { error?: string } | null)?.error ||
                    xhr.responseText ||
                    `Оркестратор ответил ${xhr.status}`
                upload = {
                    ...upload,
                    status: "error",
                    uploadedBytes: file.size,
                    totalBytes: file.size,
                    percent: 100,
                    error: message,
                }
            }
        }
        xhr.onerror = () => {
            upload = {
                ...upload,
                status: "error",
                error: "Нет связи с воркером. Проверьте, что воркер запущен, и повторите загрузку.",
            }
        }
        xhr.onabort = () => {
            upload = { ...upload, status: "error", error: "Загрузка отменена." }
        }
        xhr.send(form)
    }

    // ── Найденные пары заказа: просмотр и скачивание .pot ────────────────────
    function emptyResults(): OrderResultsState {
        return { open: true, loading: false, error: null, items: [] }
    }

    async function fetchResultsPage(
        orderId: string,
        offset: number,
    ): Promise<WebUiOrderResultPage> {
        const res = await fetch(
            `/api/v1/orders/${encodeURIComponent(orderId)}/results?limit=1000&offset=${offset}`,
        )
        const text = await res.text()
        let data: unknown = null
        try {
            data = text ? JSON.parse(text) : null
        } catch {
            data = null
        }
        if (!res.ok) {
            const message =
                (data as { error?: string } | null)?.error ||
                text ||
                `Ошибка ${res.status}`
            throw new Error(message)
        }
        const page = (data ?? {}) as Partial<WebUiOrderResultPage>
        return {
            hashCount: Number(page.hashCount ?? 0),
            foundCount: Number(page.foundCount ?? 0),
            items: Array.isArray(page.items) ? page.items.map(String) : [],
            nextOffset:
                typeof page.nextOffset === "number" ? page.nextOffset : null,
        }
    }

    async function loadResults(orderId: string): Promise<void> {
        const current = results[orderId]
        if (current?.loading) return
        results = {
            ...results,
            [orderId]: { ...(current ?? emptyResults()), open: true, loading: true, error: null },
        }
        try {
            const page = await fetchResultsPage(orderId, 0)
            results = {
                ...results,
                [orderId]: {
                    open: true,
                    loading: false,
                    error: null,
                    items: page.items,
                    hashCount: page.hashCount,
                    foundCount: page.foundCount,
                    nextOffset: page.nextOffset,
                },
            }
        } catch (err) {
            results = {
                ...results,
                [orderId]: {
                    ...(results[orderId] ?? emptyResults()),
                    open: true,
                    loading: false,
                    error: err instanceof Error ? err.message : String(err),
                },
            }
        }
    }

    function toggleResults(orderId: string): void {
        const current = results[orderId]
        if (current?.open) {
            results = { ...results, [orderId]: { ...current, open: false } }
            return
        }
        // При открытии всегда обновляем: у активного заказа находки появляются
        // по мере работы воркеров, старый снимок показывать не нужно.
        void loadResults(orderId)
    }

    async function loadMoreResults(orderId: string): Promise<void> {
        const current = results[orderId]
        if (!current || current.loading) return
        if (current.nextOffset === null || current.nextOffset === undefined) return
        results = { ...results, [orderId]: { ...current, loading: true, error: null } }
        try {
            const page = await fetchResultsPage(orderId, current.nextOffset)
            results = {
                ...results,
                [orderId]: {
                    ...current,
                    loading: false,
                    error: null,
                    items: [...current.items, ...page.items],
                    hashCount: page.hashCount,
                    foundCount: page.foundCount,
                    nextOffset: page.nextOffset,
                },
            }
        } catch (err) {
            results = {
                ...results,
                [orderId]: {
                    ...current,
                    loading: false,
                    error: err instanceof Error ? err.message : String(err),
                },
            }
        }
    }

    /** Скачать все найденные пары заказа как `.pot` (`hash:password`). */
    async function downloadPot(orderId: string): Promise<void> {
        if (downloading[orderId]) return
        downloading = { ...downloading, [orderId]: true }
        try {
            const items: string[] = []
            let offset = 0
            // Страницы по 1000, защитный предел — 10 000 страниц (10 млн пар).
            for (let page = 0; page < 10_000; page++) {
                const data = await fetchResultsPage(orderId, offset)
                items.push(...data.items)
                if (data.nextOffset === null || data.nextOffset === undefined) break
                offset = data.nextOffset
            }
            const content = items.length > 0 ? `${items.join("\n")}\n` : ""
            const blob = new Blob([content], { type: "text/plain;charset=utf-8" })
            const url = URL.createObjectURL(blob)
            const link = document.createElement("a")
            link.href = url
            link.download = `${orderId}.pot`
            document.body.appendChild(link)
            link.click()
            link.remove()
            URL.revokeObjectURL(url)
        } catch (err) {
            results = {
                ...results,
                [orderId]: {
                    ...(results[orderId] ?? emptyResults()),
                    open: true,
                    error: err instanceof Error ? err.message : String(err),
                },
            }
        } finally {
            downloading = { ...downloading, [orderId]: false }
        }
    }

    /** Скопировать пару `hash:password` по клику. */
    async function copyPair(pair: string): Promise<void> {
        try {
            await navigator.clipboard.writeText(pair)
            copied = pair
            setTimeout(() => {
                if (copied === pair) copied = null
            }, 1500)
        } catch {
            // Clipboard API может быть недоступен (не localhost/https) —
            // молча игнорируем, данные остаются в таблице.
        }
    }

    function resetUpload(): void {
        clearFile()
    }
</script>

<div class="flex flex-col gap-4">
    {#if !authenticated}
        <Panel title="Вход заказчика" meta="площадка">
            <div class="flex flex-col gap-4">
                <p class="text-xs text-neutral-500">
                    Войдите или создайте аккаунт заказчика, чтобы размещать заказы на
                    взлом хешей и следить за их выполнением в сети.
                </p>
                <div class="flex items-center gap-1 border border-neutral-800">
                    <button
                        type="button"
                        onclick={() => (mode = "login")}
                        class="flex-1 px-3 py-2 text-xs uppercase tracking-widest transition-colors {mode ===
                        'login'
                            ? 'bg-neutral-100 font-semibold text-neutral-950'
                            : 'text-neutral-400 hover:text-neutral-100'}"
                    >
                        Вход
                    </button>
                    <button
                        type="button"
                        onclick={() => (mode = "register")}
                        class="flex-1 px-3 py-2 text-xs uppercase tracking-widest transition-colors {mode ===
                        'register'
                            ? 'bg-neutral-100 font-semibold text-neutral-950'
                            : 'text-neutral-400 hover:text-neutral-100'}"
                    >
                        Регистрация
                    </button>
                </div>
                <div class="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                    <label class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Логин</span>
                        <input
                            type="text"
                            bind:value={username}
                            autocomplete="username"
                            class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                        />
                    </label>
                    <label class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Пароль</span>
                        <input
                            type="password"
                            bind:value={password}
                            autocomplete="current-password"
                            class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                        />
                    </label>
                    <button
                        type="button"
                        disabled={!username.trim() || !password.trim() || orders?.loading}
                        onclick={() => {
                            if (mode === "login") worker.ordersLogin(username.trim(), password)
                            else worker.ordersRegister(username.trim(), password)
                        }}
                        class="self-end border border-neutral-100 bg-neutral-100 px-3 py-1.5 text-xs font-semibold uppercase tracking-widest text-neutral-950 transition-colors hover:bg-neutral-300 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        {mode === "login" ? "Войти" : "Создать"}
                    </button>
                </div>
                {#if orders?.error}
                    <div class="flex items-center gap-2 border border-red-900 bg-red-950/40 px-3 py-2">
                        <StatusDot tone="error" size="sm" />
                        <span class="text-xs text-red-400">{orders.error}</span>
                    </div>
                {/if}
            </div>
        </Panel>
    {:else}
        {#if orders?.error}
            <div class="flex items-center gap-2 border border-red-900 bg-red-950/40 px-3 py-2">
                <StatusDot tone="error" size="sm" />
                <span class="text-xs text-red-400">{orders.error}</span>
            </div>
        {/if}

        <div class="grid grid-cols-2 gap-px bg-neutral-800 lg:grid-cols-4">
            <Metric
                label="Баланс"
                value={orders?.balance === null || orders?.balance === undefined
                    ? "—"
                    : `${formatInt(orders.balance)} cr`}
                hint={orders?.username ? `@${orders.username}` : "аккаунт"}
            />
            <Metric
                label="Заработано всего"
                value={orders?.workerEarnings === null || orders?.workerEarnings === undefined
                    ? "—"
                    : `${formatInt(orders.workerEarnings)} cr`}
                hint="входит в баланс"
            />
            <Metric
                label="Активных заказов"
                value={formatInt(activeOrders.length)}
                hint={`всего ${formatInt(orders?.orders.length ?? 0)}`}
            />
            <Metric
                label="Репутация"
                value={orders?.reputation ? formatInt(orders.reputation.score) : "—"}
                hint={orders?.reputation
                    ? `выполнено ${formatInt(orders.reputation.tasksCompleted)}`
                    : "нет данных"}
            />
        </div>

        <div class="grid gap-4 lg:grid-cols-[2fr_1fr]">
            <Panel title="Новый заказ" meta="создание">
                <div class="flex flex-col gap-3">
                    <p class="text-xs text-neutral-500">
                        Укажите хеш и маску перебора — или загрузите список хешей
                        одного hashmode файлом. Заказ попадёт в очередь
                        оркестратора и будет распределён по воркерам сети.
                    </p>
                    <!-- Режим заказа: один хеш (WS create) или список из файла
                         (локальный multipart-прокси воркера → /tasks/batch). -->
                    <div class="flex items-center gap-1 border border-neutral-800">
                        <button
                            type="button"
                            onclick={() => (createMode = "single")}
                            class="flex-1 px-3 py-2 text-[10px] uppercase tracking-widest transition-colors {createMode ===
                            'single'
                                ? 'bg-neutral-100 font-semibold text-neutral-950'
                                : 'text-neutral-400 hover:text-neutral-100'}"
                        >
                            один хеш
                        </button>
                        <button
                            type="button"
                            onclick={() => (createMode = "file")}
                            class="flex-1 px-3 py-2 text-[10px] uppercase tracking-widest transition-colors {createMode ===
                            'file'
                                ? 'bg-neutral-100 font-semibold text-neutral-950'
                                : 'text-neutral-400 hover:text-neutral-100'}"
                        >
                            список из файла
                        </button>
                    </div>
                    <div class="grid gap-2 sm:grid-cols-[6rem_1fr]">
                        <label class="flex flex-col gap-1">
                            <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Тип</span>
                            <input
                                type="text"
                                bind:value={newHashType}
                                class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                            />
                        </label>
                        {#if createMode === "single"}
                            <label class="flex flex-col gap-1">
                                <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Хеш</span>
                                <input
                                    type="text"
                                    bind:value={newHashValue}
                                    placeholder="5f4dcc3b5aa765d61d8327deb882cf99"
                                    class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                                />
                            </label>
                        {:else}
                            <div class="flex flex-col gap-1">
                                <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Файл</span>
                                <div
                                    role="group"
                                    aria-label="Загрузка списка хешей"
                                    class="flex flex-col items-center justify-center gap-1 border border-dashed px-3 py-3 text-center transition-colors {dragOver
                                        ? 'border-neutral-400 bg-neutral-900'
                                        : 'border-neutral-800 bg-black'}"
                                    ondragover={(event) => {
                                        event.preventDefault()
                                        dragOver = true
                                    }}
                                    ondragleave={() => (dragOver = false)}
                                    ondrop={onDrop}
                                >
                                    <input
                                        bind:this={fileInput}
                                        type="file"
                                        accept=".txt,.hash"
                                        onchange={onFileChange}
                                        class="hidden"
                                    />
                                    <button
                                        type="button"
                                        onclick={() => fileInput?.click()}
                                        class="border border-neutral-700 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-300 transition-colors hover:border-neutral-500"
                                    >
                                        Выбрать файл
                                    </button>
                                    <span class="text-[10px] text-neutral-600">
                                        .txt или .hash — один хеш в строке; можно перетащить сюда
                                    </span>
                                    {#if selectedFile}
                                        <span class="max-w-full truncate font-mono text-[11px] text-neutral-300">
                                            {selectedFile.name}
                                        </span>
                                        <span class="tabular-nums text-[10px] text-neutral-500">
                                            {formatBytes(selectedFile.size)}
                                        </span>
                                    {/if}
                                </div>
                            </div>
                        {/if}
                    </div>
                    <label class="flex flex-col gap-1">
                        <span class="text-[10px] uppercase tracking-[0.2em] text-neutral-500">Маска</span>
                        <input
                            type="text"
                            bind:value={newMask}
                            class="border border-neutral-800 bg-black px-2 py-1.5 font-mono text-xs text-neutral-100 placeholder:text-neutral-700 focus:border-neutral-500 focus:outline-none"
                        />
                    </label>
                    <div class="flex flex-col gap-1.5 border-t border-neutral-800 pt-3">
                        <div class="flex items-center justify-between gap-2">
                            <span class="text-[11px] text-neutral-500">Стоимость</span>
                            <span class="tabular-nums font-mono text-xs text-neutral-200">
                                {#if !newMask.trim()}
                                    —
                                {:else if estimateLoading}
                                    считаем…
                                {:else if estimateError}
                                    <span class="text-red-400">{estimateError}</span>
                                {:else if estimate}
                                    {formatNumber(estimate.price)} cr{#if createMode === "file"}<span
                                            class="text-neutral-600"
                                        > / хеш</span>{/if}
                                {:else}
                                    —
                                {/if}
                            </span>
                        </div>
                        <div class="flex items-center justify-between gap-2">
                            <span class="text-[11px] text-neutral-600">
                                Время{createMode === "file" ? " / хеш" : ""}
                            </span>
                            <span class="flex items-center gap-2">
                                <span
                                    class="tabular-nums font-mono text-xs text-neutral-400"
                                >
                                    {#if !newMask.trim()}
                                        —
                                    {:else if estimateLoading}
                                        считаем…
                                    {:else if estimateError}
                                        —
                                    {:else if estimate && estimate.etaSeconds !== null}
                                        {formatEta(estimate.etaSeconds)}
                                    {:else if estimate}
                                        нет данных
                                    {:else}
                                        —
                                    {/if}
                                </span>
                                {#if estimate && !estimateLoading && !estimateError}
                                    <span
                                        class="text-[10px] uppercase tracking-widest text-neutral-600"
                                    >
                                        {estimate.etaSource === "measured"
                                            ? "по факту"
                                            : "нет данных"}
                                    </span>
                                {/if}
                            </span>
                        </div>
                        <!-- Насколько ETA покрыта замерами: ETA считается ТОЛЬКО по
                             узлам с метриками на этом hashmode. Если есть готовые
                             узлы без данных, реальное время может быть меньше
                             оценки — честно показываем это рядом со «Время».
                             При M = 0 метки нет (все готовые узлы учтены). -->
                        {#if estimate && !estimateLoading && !estimateError && estimate.unknownReadyNodes > 0}
                            <div class="text-[10px] leading-snug text-neutral-600">
                                оценка по {estimate.knownReadyNodes} узлам с замерами; ещё {estimate.unknownReadyNodes} готовых без данных на этом hashmode — может быть быстрее
                            </div>
                        {/if}
                        <!-- Платный замер мощности пула: показываем ТОЛЬКО когда ETA
                             невычислима (по hashmode ещё нет фактических скоростей).
                             Это отдельная платная операция — с ценой и подтверждением. -->
                        {#if estimate && !estimateLoading && !estimateError && estimate.etaSeconds === null}
                            <div class="flex flex-col gap-2 border-l border-neutral-800 pl-3">
                                {#if probeLoading}
                                    <div class="flex items-center gap-2">
                                        <StatusDot tone="warning" size="sm" />
                                        <span class="text-[11px] text-neutral-400">
                                            замер идёт… (депозит заморожен, до ~2.5 мин)
                                        </span>
                                    </div>
                                {:else if probeError}
                                    <div class="flex flex-col gap-1">
                                        <div class="flex items-start gap-2">
                                            <StatusDot tone="error" size="sm" />
                                            <span class="text-[11px] text-red-400">{probeError}</span>
                                        </div>
                                        {#if probe && probe.refunded > 0}
                                            <span class="text-[10px] text-neutral-500">
                                                депозит возвращён: {formatNumber(probe.refunded)} cr
                                            </span>
                                        {/if}
                                        <button
                                            type="button"
                                            disabled={!newHashValue.trim() || orders?.loading}
                                            onclick={() => (probeConfirm = true)}
                                            class="self-start border border-neutral-700 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-300 transition-colors hover:border-neutral-500 disabled:cursor-not-allowed disabled:opacity-40"
                                        >
                                            Повторить замер
                                        </button>
                                    </div>
                                {:else if probeForEstimate}
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="text-[11px] text-neutral-500">Скорость пула</span>
                                        <span class="tabular-nums font-mono text-xs text-neutral-200">
                                            {formatRate(probeForEstimate.poolSpeed)} итераций/с
                                        </span>
                                    </div>
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="text-[11px] text-neutral-600">
                                            Время с учётом замера
                                        </span>
                                        <span class="tabular-nums font-mono text-xs text-neutral-300">
                                            {probeEta !== null ? formatEta(probeEta) : "—"}
                                        </span>
                                    </div>
                                    <span class="text-[10px] text-neutral-600">
                                        источник: {probeForEstimate.source === "probe"
                                            ? "замер"
                                            : probeForEstimate.source === "cache"
                                              ? "кэш"
                                              : "метрики"}{#if probeForEstimate.charged > 0}
                                            · списано {formatNumber(probeForEstimate.charged)} cr{/if}
                                    </span>
                                {:else if probeConfirm}
                                    <div class="flex flex-col gap-1">
                                        <span class="text-[11px] text-neutral-300">
                                            Списать ≈{formatNumber(estimate.price)} cr за замер мощности
                                            пула?
                                        </span>
                                        <span class="text-[10px] text-neutral-500">
                                            Цена ориентировочная (по общей формуле). Если воркеров
                                            под этот hashmode нет — депозит вернётся.
                                        </span>
                                        <div class="flex items-center gap-2">
                                            <button
                                                type="button"
                                                disabled={!newHashValue.trim() || orders?.loading}
                                                onclick={startProbe}
                                                class="border border-neutral-100 bg-neutral-100 px-2 py-1 text-[10px] font-semibold uppercase tracking-widest text-neutral-950 transition-colors hover:bg-neutral-300 disabled:cursor-not-allowed disabled:opacity-40"
                                            >
                                                Подтвердить
                                            </button>
                                            <button
                                                type="button"
                                                onclick={() => (probeConfirm = false)}
                                                class="border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300"
                                            >
                                                Отмена
                                            </button>
                                        </div>
                                    </div>
                                {:else}
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="text-[10px] text-neutral-600">
                                            ETA неизвестна — по hashmode ещё нет данных
                                        </span>
                                        <button
                                            type="button"
                                            disabled={!newHashValue.trim() || orders?.loading}
                                            onclick={() => (probeConfirm = true)}
                                            class="border border-neutral-700 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-300 transition-colors hover:border-neutral-500 disabled:cursor-not-allowed disabled:opacity-40"
                                        >
                                            Замерить ≈{formatNumber(estimate.price)} cr
                                        </button>
                                    </div>
                                {/if}
                            </div>
                        {/if}
                        <div class="flex items-center justify-between gap-2">
                            <span class="text-[11px] text-neutral-600">
                                Keyspace{createMode === "file" ? " / хеш" : ""}
                            </span>
                            <span class="tabular-nums font-mono text-[11px] text-neutral-400">
                                {#if estimate}
                                    {formatInt(estimate.totalKeyspace)}
                                {:else}
                                    —
                                {/if}
                            </span>
                        </div>
                        {#if createMode === "file"}
                            <div class="text-[10px] leading-snug text-neutral-600">
                                итоговая цена и keyspace списка — после загрузки файла
                                (keyspace × число уникальных хешей)
                            </div>
                        {/if}
                        {#if estimate}
                            <div class="flex items-center justify-between gap-2">
                                <span class="text-[10px] text-neutral-600">базовая цена</span>
                                <span class="tabular-nums font-mono text-[10px] text-neutral-500">
                                    {formatNumber(estimate.basePrice)} cr
                                </span>
                            </div>
                        {/if}
                        <button
                            type="button"
                            disabled={creating ||
                                !newMask.trim() ||
                                orders?.loading ||
                                (createMode === "single"
                                    ? !newHashValue.trim()
                                    : !selectedFile || upload.status === "uploading")}
                            onclick={() => {
                                if (createMode === "file") {
                                    uploadBatch()
                                    return
                                }
                                creating = true
                                worker.ordersCreate({
                                    hashType: Number.parseInt(newHashType, 10) || 0,
                                    hashValue: newHashValue.trim(),
                                    mask: newMask.trim(),
                                })
                                setTimeout(() => (creating = false), 1200)
                            }}
                            class="border border-neutral-100 bg-neutral-100 px-3 py-1.5 text-xs font-semibold uppercase tracking-widest text-neutral-950 transition-colors hover:bg-neutral-300 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                            {createMode === "file" ? "Подтвердить и загрузить" : "Разместить заказ"}
                        </button>

                        <!-- Прогресс batch-загрузки и итоговые счётчики сервера. -->
                        {#if createMode === "file" && upload.status !== "idle"}
                            <div class="flex flex-col gap-1.5 border-t border-neutral-800 pt-3">
                                {#if upload.status === "uploading"}
                                    <div class="flex items-center gap-2">
                                        <div class="h-1 flex-1 overflow-hidden bg-neutral-800">
                                            <div
                                                class="h-full bg-neutral-200 transition-all"
                                                style={`width: ${upload.percent}%`}
                                            ></div>
                                        </div>
                                        <span class="tabular-nums text-[10px] text-neutral-500">
                                            {upload.percent}%
                                        </span>
                                    </div>
                                    <span class="text-[10px] text-neutral-500">
                                        {upload.percent >= 100
                                            ? "файл передан, оркестратор создаёт заказ…"
                                            : `загрузка ${formatBytes(upload.uploadedBytes)} из ${formatBytes(upload.totalBytes)}`}
                                    </span>
                                {:else if upload.status === "error"}
                                    <div class="flex items-start gap-2">
                                        <StatusDot tone="error" size="sm" />
                                        <span class="text-[11px] text-red-400">{upload.error}</span>
                                    </div>
                                    <button
                                        type="button"
                                        onclick={resetUpload}
                                        class="self-start border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300"
                                    >
                                        Сбросить
                                    </button>
                                {:else if upload.status === "done" && upload.result}
                                    <div class="flex items-center gap-2">
                                        <StatusDot tone="success" size="sm" />
                                        <span class="text-[11px] text-neutral-300">заказ создан</span>
                                    </div>
                                    <div class="grid grid-cols-2 gap-x-3 gap-y-1">
                                        <div class="flex items-center justify-between gap-2">
                                            <span class="text-[10px] text-neutral-500">Хешей</span>
                                            <span class="tabular-nums font-mono text-xs text-neutral-200">
                                                {formatInt(upload.result.hashCount)}
                                            </span>
                                        </div>
                                        <div class="flex items-center justify-between gap-2">
                                            <span class="text-[10px] text-neutral-500">Дублей</span>
                                            <span class="tabular-nums font-mono text-xs text-neutral-400">
                                                {formatInt(upload.result.duplicatesIgnored)}
                                            </span>
                                        </div>
                                        <div class="flex items-center justify-between gap-2">
                                            <span class="text-[10px] text-neutral-500">Keyspace / хеш</span>
                                            <span class="tabular-nums font-mono text-xs text-neutral-400">
                                                {formatInt(upload.result.keyspacePerHash)}
                                            </span>
                                        </div>
                                        <div class="flex items-center justify-between gap-2">
                                            <span class="text-[10px] text-neutral-500">Цена</span>
                                            <span class="tabular-nums font-mono text-xs text-neutral-200">
                                                {formatNumber(upload.result.price)} cr
                                            </span>
                                        </div>
                                    </div>
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="text-[10px] text-neutral-600">Keyspace списка</span>
                                        <span class="tabular-nums font-mono text-[10px] text-neutral-400">
                                            {formatInt(upload.result.keyspacePerHash * upload.result.hashCount)}
                                        </span>
                                    </div>
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="truncate font-mono text-[10px] text-neutral-600">
                                            id: {upload.result.taskId}
                                        </span>
                                        <button
                                            type="button"
                                            onclick={resetUpload}
                                            class="border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300"
                                        >
                                            Новый список
                                        </button>
                                    </div>
                                {/if}
                            </div>
                        {/if}
                    </div>
                </div>
            </Panel>

            <Panel title="Аккаунт" meta="заказчик">
                <div class="flex flex-col gap-3">
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Пользователь</span>
                        <span class="text-xs text-neutral-300">@{orders?.username ?? "—"}</span>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">ID аккаунта</span>
                        <span class="max-w-[55%] truncate font-mono text-[11px] text-neutral-400">
                            {orders?.accountId ?? "—"}
                        </span>
                    </div>
                    <div class="flex items-center justify-between">
                        <span class="text-xs uppercase tracking-[0.2em] text-neutral-500">Обновлено</span>
                        <span class="text-xs text-neutral-400">
                            {orders?.fetchedAt
                                ? new Date(orders.fetchedAt).toLocaleTimeString("ru-RU")
                                : "—"}
                        </span>
                    </div>
                    <div class="flex items-center gap-2 border-t border-neutral-800 pt-3">
                        <button
                            type="button"
                            onclick={() => worker.ordersRefresh()}
                            class="flex-1 border border-neutral-700 px-2 py-1.5 text-[11px] uppercase tracking-widest text-neutral-300 transition-colors hover:border-neutral-500"
                        >
                            Обновить
                        </button>
                        <button
                            type="button"
                            onclick={() => worker.ordersLogout()}
                            class="flex-1 border border-neutral-800 px-2 py-1.5 text-[11px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-red-800 hover:text-red-400"
                        >
                            Выйти
                        </button>
                    </div>
                </div>
            </Panel>
        </div>

        <Panel title="Активные заказы" meta={`${activeOrders.length} в работе`}>
            {#if activeOrders.length === 0}
                <p class="text-sm text-neutral-500">Нет активных заказов.</p>
            {:else}
                <div class="flex flex-col divide-y divide-neutral-800">
                    {#each activeOrders as order (order.id)}
                        <div class="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                            <div class="flex items-start justify-between gap-3">
                                <div class="flex min-w-0 flex-col gap-0.5">
                                    <span class="truncate font-mono text-xs text-neutral-200">
                                        {orderTitle(order)}
                                    </span>
                                    <span class="truncate text-[11px] text-neutral-500">
                                        маска: {order.mask}
                                    </span>
                                    {#if foundLabel(order)}
                                        <span class="tabular-nums text-[11px] text-neutral-400">
                                            {foundLabel(order)}
                                        </span>
                                    {/if}
                                </div>
                                <div class="flex shrink-0 items-center gap-2">
                                    <StatusDot
                                        tone={order.status === "active"
                                            ? "warning"
                                            : order.status === "pending"
                                              ? "warning"
                                              : "neutral"}
                                        label={order.status === "active"
                                            ? "в работе"
                                            : order.status === "pending"
                                              ? "ожидает"
                                              : order.status}
                                        size="sm"
                                    />
                                    <button
                                        type="button"
                                        onclick={() => worker.ordersCancel(order.id)}
                                        class="border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-red-800 hover:text-red-400"
                                    >
                                        Отменить
                                    </button>
                                </div>
                            </div>
                            {#if order.progress !== null && order.progress !== undefined}
                                <div class="flex items-center gap-2">
                                    <div class="h-1 flex-1 overflow-hidden bg-neutral-800">
                                        <div
                                            class="h-full bg-neutral-200 transition-all"
                                            style={`width: ${Math.min(100, Math.max(0, order.progress))}%`}
                                        ></div>
                                    </div>
                                    <span class="tabular-nums text-[10px] text-neutral-500">
                                        {Math.round(order.progress)}%
                                    </span>
                                </div>
                            {/if}
                            <div class="flex items-center justify-between text-[10px] text-neutral-600">
                                <span class="truncate font-mono">id: {order.id}</span>
                                <span class="tabular-nums">
                                    {new Date(order.createdAt).toLocaleString("ru-RU")}
                                </span>
                            </div>
                            {#if isBatch(order)}
                                {@render resultsBlock(order)}
                            {/if}
                        </div>
                    {/each}
                </div>
            {/if}
        </Panel>

        <Panel title="Завершённые заказы" meta={`${finishedOrders.length} всего`}>
            {#if finishedOrders.length === 0}
                <p class="text-sm text-neutral-500">Пока нет завершённых заказов.</p>
            {:else}
                <div class="flex flex-col divide-y divide-neutral-800">
                    {#each finishedOrders as order (order.id)}
                        <div class="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                            <div class="flex items-start justify-between gap-3">
                                <div class="flex min-w-0 flex-col gap-0.5">
                                    <span class="truncate font-mono text-xs text-neutral-300">
                                        {orderTitle(order)}
                                    </span>
                                    <span class="truncate text-[11px] text-neutral-500">
                                        маска: {order.mask}
                                    </span>
                                    {#if foundLabel(order)}
                                        <span class="tabular-nums text-[11px] text-neutral-400">
                                            {foundLabel(order)}
                                        </span>
                                    {/if}
                                    {#if order.status === "partial"}
                                        <span class="text-[11px] text-yellow-500">
                                            {partialLabel(order)}
                                        </span>
                                        {#if reasonLabel(order)}
                                            <span class="text-[10px] text-neutral-500">
                                                причина: {reasonLabel(order)}
                                            </span>
                                        {/if}
                                        {#if order.depositRefunded}
                                            <span class="tabular-nums text-[10px] text-neutral-500">
                                                депозит возвращён: {formatNumber(order.refundedAmount ?? 0)} cr
                                            </span>
                                        {/if}
                                    {:else if order.status === "failed"}
                                        <span class="text-[11px] text-red-400">
                                            не выполнено{order.depositRefunded
                                                ? ", депозит возвращён"
                                                : ""}
                                        </span>
                                        {#if reasonLabel(order)}
                                            <span class="text-[10px] text-neutral-500">
                                                причина: {reasonLabel(order)}
                                            </span>
                                        {/if}
                                        {#if order.depositRefunded}
                                            <span class="tabular-nums text-[10px] text-neutral-500">
                                                возвращено: {formatNumber(order.refundedAmount ?? 0)} cr
                                            </span>
                                        {/if}
                                    {/if}
                                    {#if order.result}
                                        <span class="truncate font-mono text-xs text-green-500">
                                            результат: {order.result}
                                        </span>
                                    {/if}
                                </div>
                                <StatusDot
                                    tone={order.status === "completed"
                                        ? "success"
                                        : order.status === "partial"
                                          ? "warning"
                                          : "error"}
                                    label={order.status === "completed"
                                        ? "выполнен"
                                        : order.status === "partial"
                                          ? "частично"
                                          : "провал"}
                                    size="sm"
                                />
                            </div>
                            <div class="flex items-center justify-between text-[10px] text-neutral-600">
                                <span class="truncate font-mono">id: {order.id}</span>
                                <span class="tabular-nums">
                                    {new Date(order.createdAt).toLocaleString("ru-RU")}
                                </span>
                            </div>
                            {#if isBatch(order)}
                                {@render resultsBlock(order)}
                            {/if}
                        </div>
                    {/each}
                </div>
            {/if}
        </Panel>
    {/if}
</div>

<!-- Найденные пары batch-заказа: кнопки «находки»/«Скачать .pot» + таблица
     `hash:password` с копированием по клику. Только монохром + статусный цвет. -->
{#snippet resultsBlock(order: WebUiOrderSummary)}
    {@const entry = results[order.id]}
    <div class="flex flex-col gap-1.5">
        <div class="flex flex-wrap items-center gap-2">
            <button
                type="button"
                onclick={() => toggleResults(order.id)}
                class="border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300"
            >
                {entry?.open ? "Скрыть находки" : "Показать находки"}
            </button>
            <button
                type="button"
                onclick={() => void downloadPot(order.id)}
                disabled={downloading[order.id]}
                class="border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300 disabled:cursor-not-allowed disabled:opacity-40"
            >
                {downloading[order.id] ? "готовим…" : "Скачать .pot"}
            </button>
            {#if entry?.foundCount !== undefined}
                <span class="tabular-nums text-[10px] text-neutral-600">
                    найдено {formatInt(entry.foundCount)} из {formatInt(entry.hashCount ?? order.hashCount ?? 0)}
                </span>
            {/if}
        </div>
        {#if entry?.open}
            {#if entry.loading && entry.items.length === 0}
                <span class="text-[10px] text-neutral-500">загружаем находки…</span>
            {:else if entry.error}
                <div class="flex items-start gap-2">
                    <StatusDot tone="error" size="sm" />
                    <span class="text-[10px] text-red-400">{entry.error}</span>
                </div>
            {:else if entry.items.length === 0}
                <span class="text-[10px] text-neutral-600">пока ничего не найдено</span>
            {:else}
                <div class="max-h-64 overflow-auto border border-neutral-800">
                    <table class="w-full border-collapse text-left">
                        <thead class="sticky top-0 bg-neutral-950">
                            <tr class="border-b border-neutral-800 text-[9px] uppercase tracking-[0.2em] text-neutral-500">
                                <th class="px-2 py-1 font-normal">Хеш</th>
                                <th class="px-2 py-1 font-normal">Пароль</th>
                                <th class="px-2 py-1 text-right font-normal">Копировать</th>
                            </tr>
                        </thead>
                        <tbody>
                            {#each entry.items as pair, index (index)}
                                {@const sep = pair.indexOf(":")}
                                <tr class="border-b border-neutral-900 last:border-0">
                                    <td
                                        class="max-w-[18rem] truncate px-2 py-1 font-mono text-[10px] text-neutral-400"
                                        title={sep >= 0 ? pair.slice(0, sep) : pair}
                                    >
                                        {sep >= 0 ? pair.slice(0, sep) : pair}
                                    </td>
                                    <td
                                        class="max-w-[14rem] truncate px-2 py-1 font-mono text-[10px] text-green-500"
                                        title={sep >= 0 ? pair.slice(sep + 1) : ""}
                                    >
                                        {sep >= 0 ? pair.slice(sep + 1) : "—"}
                                    </td>
                                    <td class="px-2 py-1 text-right">
                                        <button
                                            type="button"
                                            onclick={() => void copyPair(pair)}
                                            class="border border-neutral-800 px-1.5 py-0.5 text-[9px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300"
                                        >
                                            {copied === pair ? "скопировано" : "копировать"}
                                        </button>
                                    </td>
                                </tr>
                            {/each}
                        </tbody>
                    </table>
                </div>
                {#if entry.nextOffset !== null && entry.nextOffset !== undefined}
                    <button
                        type="button"
                        onclick={() => void loadMoreResults(order.id)}
                        disabled={entry.loading}
                        class="self-start border border-neutral-800 px-2 py-1 text-[10px] uppercase tracking-widest text-neutral-500 transition-colors hover:border-neutral-600 hover:text-neutral-300 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        {entry.loading ? "загружаем…" : "Загрузить ещё"}
                    </button>
                {/if}
            {/if}
        {/if}
    </div>
{/snippet}
