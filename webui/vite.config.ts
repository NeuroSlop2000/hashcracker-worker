import { defineConfig } from "vite"
import { svelte } from "@sveltejs/vite-plugin-svelte"
import tailwindcss from "@tailwindcss/vite"

// Сборка производится в `webui/dist` (статичный SPA), который раздаёт воркер.
export default defineConfig({
    plugins: [svelte(), tailwindcss()],
    build: {
        outDir: "dist",
        emptyOutDir: true,
        target: "esnext",
    },
    server: {
        // Для локальной разработки UI вне воркера.
        port: 5173,
        // Прокси на локальный воркер: UI в dev-режиме открывается с 5173, но
        // WebSocket `/ws` и HTTP-эндпоинты заказов (`/api/v1/batch`,
        // `/api/v1/orders/:id/results`) живут на WEBUI_PORT воркера (9999).
        // Так `npm run dev` работает против запущенного воркера без CORS.
        proxy: {
            "/api": {
                target: `http://localhost:${process.env.WEBUI_PORT ?? "9999"}`,
                changeOrigin: true,
            },
            "/ws": {
                target: `ws://localhost:${process.env.WEBUI_PORT ?? "9999"}`,
                ws: true,
            },
        },
    },
})
