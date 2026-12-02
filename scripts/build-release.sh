#!/usr/bin/env bash
#
# build-release.sh — сборка самодостаточных релизных бандлов hashcat-воркера
# для Linux и Windows.
#
# Бандл — это папка, которую можно скопировать на целевую машину и запустить
# как есть. Она содержит ВСЁ необходимое для воркера:
#
#   release/hashcat-worker-<os>-x64/
#   ├── hashcat-worker[.exe]   # скомпилированный воркер (bun build --compile)
#   ├── hashcat/               # самодостаточный дистрибутив hashcat
#   │   ├── hashcat[.exe]      #   исполняемый файл hashcat
#   │   ├── modules/           #   модули ядер (выбранной платформы)
#   │   ├── OpenCL/ charsets/ rules/ …   #   данные hashcat
#   ├── run-worker.sh|bat      # лаунчер (устанавливает переменные и запускает)
#   └── README.md              # инструкция
#
# Воркер сам находит встроенный hashcat (см. client/adapters/driven/hashcat/
# hashcatLocator.ts): он ищет папку hashcat/ рядом со своим исполняемым файлом.
#
# Использование:
#   scripts/build-release.sh [linux|windows|all] [--hashcat=download|system|<dir>]
#                            [--with-landing]
#
#   Цель (по умолчанию — обе, если не указана):
#     linux     — собрать бандл для Linux x86-64
#     windows   — собрать бандл для Windows x86-64 (кросс-компиляция с bun)
#     all       — собрать оба
#
#   Лендинг:
#     --with-landing — дополнительно собрать статический лендинг (landing/,
#                      SvelteKit + adapter-static). Результат — готовая статика
#                      в landing/build для деплоя на любой static hosting/nginx.
#                      Лендинг НЕ входит в бандлы воркера и по умолчанию не
#                      собирается — только по этому флагу (или BUILD_LANDING=1).
#
#   Источник hashcat (по умолчанию download):
#     --hashcat=download   — скачать официальный архив hashcat с GitHub Releases
#                            и распаковать (нужен 7z/7zz/7zr в PATH)
#     --hashcat=system     — собрать hashcat из системной установки (только Linux;
#                            бинарь/usr/bin/hashcat + /usr/lib/hashcat/modules +
#                            /usr/share/hashcat)
#     --hashcat=<dir>      — использовать уже распакованную папку hashcat
#                            (содержит hashcat.bin|hashcat.exe, modules/, OpenCL/...)
#
# Прочие переменные окружения:
#   HASHCAT_VERSION  — версия hashcat для загрузки (по умолчанию 6.2.6)
#   OUT_DIR          — каталог вывода (по умолчанию release/)
#   ARCHIVE          — дополнительно упаковать бандлы в tar.gz/zip (1/0)
#   BUILD_LANDING    — 1 — собрать лендинг (аналог --with-landing)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# ── Конфигурация ─────────────────────────────────────────────────────────────
HASHCAT_VERSION="${HASHCAT_VERSION:-6.2.6}"

# Версия воркера — попадает в README бандла и имя тега релиза.
WORKER_VERSION="${WORKER_VERSION:-0.1.0}"
OUT_DIR="${OUT_DIR:-release}"
HASHCAT_SRC="${HASHCAT_SRC:-download}"
MAKE_ARCHIVE="${ARCHIVE:-0}"
BUILD_LANDING="${BUILD_LANDING:-0}"

# Официальный архив hashcat на GitHub Releases (один .7z, внутри — hashcat-<V>/).
# Содержит и Linux (hashcat.bin) и Windows (hashcat.exe) бинари + modules/OpenCL/...
HC_DOWNLOAD_URL="https://github.com/hashcat/hashcat/releases/download/v${HASHCAT_VERSION}/hashcat-${HASHCAT_VERSION}.7z"

# Временный каталог для скачивания/распаковки hashcat
WORK_DIR="${TMPDIR:-/tmp}/hc-release-build-$$"

log() { printf '\033[1;32m[build-release]\033[0m %s\n' "$*" >&2; }
err() { printf '\033[1;31m[build-release:ERROR]\033[0m %s\n' "$*" >&2; }

find_7z() {
    for b in 7z 7zz 7zr 7za 7zip; do
        if command -v "$b" >/dev/null 2>&1; then echo "$b"; return 0; fi
    done
    return 1
}

usage() {
    sed -n '2,50p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-0}"
}

# ── Источник hashcat ─────────────────────────────────────────────────────────

# Скачиваем и распаковываем официальный архив; печатаем путь к hashcat-<V>/
download_hashcat() {
    local sevenz
    sevenz="$(find_7z)" || { err "Для --hashcat=download нужен 7-Zip (7z/7zz/7zr) в PATH."; return 1; }

    local archive="$WORK_DIR/hashcat-${HASHCAT_VERSION}.7z"
    mkdir -p "$WORK_DIR"
    if [[ ! -f "$archive" ]]; then
        log "Скачиваю hashcat ${HASHCAT_VERSION}: $HC_DOWNLOAD_URL"
        curl -fSL --retry 3 -o "$archive" "$HC_DOWNLOAD_URL"
    else
        log "Архив уже скачан: $archive"
    fi

    log "Распаковываю: $sevenz x $archive"
    ( cd "$WORK_DIR" && "$sevenz" x -y "$archive" >/dev/null )

    echo "$WORK_DIR/hashcat-${HASHCAT_VERSION}"
}

# Собираем самодостаточный hashcat из системной установки (только Linux);
# печатаем путь к каталогу, который станет «hashcat/» в бандле.
system_hashcat() {
    if [[ "$(uname -s)" != "Linux" ]]; then
        err "--hashcat=system поддерживается только на Linux."; return 1
    fi
    command -v hashcat >/dev/null 2>&1 || { err "hashcat не найден в PATH."; return 1; }

    local dst="$WORK_DIR/hashcat-system"
    rm -rf "$dst" && mkdir -p "$dst"

    # Исполняемый файл
    cp "$(command -v hashcat)" "$dst/hashcat"

    # Модули ядер (Debian/Ubuntu хранят их отдельно от /usr/share/hashcat)
    if [[ -d /usr/lib/hashcat/modules ]]; then
        cp -r /usr/lib/hashcat/modules "$dst/modules"
    fi

    # Данные (charsets, layouts, masks, OpenCL, rules, tools, tunings, hashcat.hcstat2)
    if [[ -d /usr/share/hashcat ]]; then
        ( cd /usr/share/hashcat && cp -rL charsets layouts masks OpenCL rules tools tunings hashcat.hcstat2 "$dst/" 2>/dev/null || true )
    fi

    chmod +x "$dst/hashcat"
    echo "$dst"
}

# Определяем каталог с содержимым hashcat (корень, где лежит hashcat.bin|.exe)
resolve_hashcat_root() {
    case "$HASHCAT_SRC" in
        download) download_hashcat ;;
        system)   system_hashcat ;;
        *)
            if [[ -d "$HASHCAT_SRC" ]]; then
                echo "$HASHCAT_SRC"
            else
                err "Каталог hashcat не найден: $HASHCAT_SRC"; return 1
            fi
            ;;
    esac
}

# ── Сборка веб-интерфейса воркера (Svelte 5 + Skeleton) ──────────────────────
build_webui() {
    local root="$ROOT/webui"
    if [[ ! -d "$root" ]]; then
        err "Каталог веб-интерфейса не найден: $root"; return 1
    fi
    if ! command -v npm >/dev/null 2>&1; then
        err "Для сборки веб-интерфейса нужен npm/node (для Vite + Svelte)."; return 1
    fi
    log "Собираю веб-интерфейс: npm install + npm run build (webui/)"
    ( cd "$root" && npm install --no-audit --no-fund && npm run build ) || {
        err "Сборка веб-интерфейса завершилась с ошибкой"; return 1; }
    log "Веб-интерфейс собран: $root/dist"
}

# ── Сборка лендинга (SvelteKit + adapter-static) ─────────────────────────────
# Результат — чистая статика в landing/build (деплой на static hosting/nginx).
# В бандлы воркера лендинг НЕ копируется: это отдельный сайт.
build_landing() {
    local root="$ROOT/landing"
    if [[ ! -d "$root" ]]; then
        err "Каталог лендинга не найден: $root (нужен для --with-landing/BUILD_LANDING=1)"; return 1
    fi
    if ! command -v npm >/dev/null 2>&1; then
        err "Для сборки лендинга нужен npm/node (для SvelteKit + Vite)."; return 1
    fi
    log "Собираю лендинг: npm install + npm run build (landing/)"
    ( cd "$root" && npm install --no-audit --no-fund && npm run build ) || {
        err "Сборка лендинга завершилась с ошибкой"; return 1; }
    if [[ ! -d "$root/build" ]]; then
        err "Сборка лендинга не создала landing/build"; return 1
    fi
    log "Лендинг собран: landing/build"
}

# ── Сборка одного бандла ─────────────────────────────────────────────────────

# $1 = linux|windows
build_target() {
    local os="$1"
    local is_win=0; [[ "$os" == "windows" ]] && is_win=1

    local bun_target="bun-${os}-x64"
    local bundle="$OUT_DIR/hashcat-worker-${os}-x64"
    local worker="$bundle/hashcat-worker"
    [[ $is_win -eq 1 ]] && worker="$bundle/hashcat-worker.exe"

    log "══ Сборка бандла: $os (${bun_target}) ══"
    rm -rf "$bundle"
    mkdir -p "$bundle"

    # 1) Воркер: компилируем клиент в standalone-бинар со встроенным Bun-рантаймом
    log "Компилирую воркер: bun build --compile --target=${bun_target}"
    local extra=()
    # --windows-hide-console работает только при нативной компиляции на Windows
    # (из Linux кросс-компиляция его не принимает). Необязателен — воркер это
    # консольный процесс; скрытие окна при желании можно включить при сборке на Windows.
    if [[ $is_win -eq 1 ]] && [[ "$(uname -s)" =~ MINGW|MSYS|CYGWIN ]]; then
        extra+=(--windows-hide-console)
    fi
    bun build --compile --target="$bun_target" \
        "${extra[@]}" \
        --outfile="$worker" \
        client/index.ts

    # 2) Hashcat: копируем самодостаточный дистрибутив в бандл
    log "Копирую hashcat ($HASHCAT_SRC) → $bundle/hashcat"
    local hc_root
    hc_root="$(resolve_hashcat_root)"
    mkdir -p "$bundle/hashcat"
    cp -r "$hc_root"/. "$bundle/hashcat/"

    local hc_in_bundle="$bundle/hashcat"
    if [[ $is_win -eq 1 ]]; then
        # Windows: используем hashcat.exe, выкидываем linux-бинар и linux-модули (.so)
        rm -f "$hc_in_bundle/hashcat.bin" "$hc_in_bundle/hashcat" "$hc_in_bundle/example"*.sh
        find "$hc_in_bundle/modules" -type f -name '*.so' -delete 2>/dev/null || true
        [[ -f "$hc_in_bundle/hashcat.exe" ]] || { err "hashcat.exe не найден в источнике."; return 1; }
    else
        # Linux: приводим бинарь к имени «hashcat» (в официальном архиве — hashcat.bin)
        if [[ -f "$hc_in_bundle/hashcat.bin" ]]; then
            mv -f "$hc_in_bundle/hashcat.bin" "$hc_in_bundle/hashcat"
        elif [[ -f "$hc_in_bundle/hashcat" ]]; then
            :
        else
            err "hashcat (linux-бинар) не найден в источнике."; return 1
        fi
        rm -f "$hc_in_bundle/hashcat.exe" "$hc_in_bundle/example"*.cmd "$hc_in_bundle/example"*.hash
        find "$hc_in_bundle/modules" -type f -name '*.dll' -delete 2>/dev/null || true
    fi
    chmod +x "$hc_in_bundle/hashcat" 2>/dev/null || true

    # 2.5) Веб-интерфейс воркера: копируем собранный SPA (webui/dist → webui/)
    log "Копирую веб-интерфейс → $bundle/webui"
    if [[ -d "$ROOT/webui/dist" ]]; then
        mkdir -p "$bundle/webui"
        cp -r "$ROOT/webui/dist"/. "$bundle/webui/"
    else
        err "webui/dist отсутствует — соберите веб-интерфейс (build_webui)."
        return 1
    fi

    # 3) Лаунчер и README
    if [[ $is_win -eq 1 ]]; then
        write_launcher_win "$bundle" "$worker"
    else
        write_launcher_linux "$bundle" "$worker"
    fi
    write_readme "$bundle" "$os" "$worker"

    log "Готово: $bundle"
    du -sh "$bundle"

    if [[ "$MAKE_ARCHIVE" == "1" ]]; then
        if [[ $is_win -eq 1 ]]; then
            if command -v zip >/dev/null 2>&1; then
                ( cd "$OUT_DIR" && zip -qr "hashcat-worker-${os}-x64.zip" "hashcat-worker-${os}-x64" )
                log "Архив: $OUT_DIR/hashcat-worker-${os}-x64.zip"
            else
                ( cd "$OUT_DIR" && tar -czf "hashcat-worker-${os}-x64.tar.gz" "hashcat-worker-${os}-x64" )
                log "Архив: $OUT_DIR/hashcat-worker-${os}-x64.tar.gz"
            fi
        else
            ( cd "$OUT_DIR" && tar -czf "hashcat-worker-${os}-x64.tar.gz" "hashcat-worker-${os}-x64" )
            log "Архив: $OUT_DIR/hashcat-worker-${os}-x64.tar.gz"
        fi
    fi
}
# ── Лаунчеры ─────────────────────────────────────────────────────────────────

write_launcher_linux() {
    local bundle="$1" worker="$2"
    cat > "$bundle/run-worker.sh" <<'EOF'
#!/usr/bin/env bash
# Запуск hashcat-воркера из релизного бандла. Самодостаточен:
# hashcat берётся из подпапки hashcat/ рядом с воркером.
#
# Все переменные ниже можно переопределить через окружение перед запуском,
# например:
#   WS_SERVER_URL=ws://192.168.1.10:8080 WORKER_NAME=pc-1 ./run-worker.sh
set -euo pipefail

# Каталог бандла (где лежит этот скрипт)
BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Окружение оркестратора: production → hashcracker.ru за Caddy
# (WS wss://hashcracker.ru/ws, REST https://hashcracker.ru/api/*),
# dev → localhost (ws://localhost:8080, http://localhost:9090).
# Для локального сервера/теста: ORCHESTRATOR_ENV=dev ./run-worker.sh
: "${ORCHESTRATOR_ENV:=production}"
export ORCHESTRATOR_ENV

# Адрес WebSocket-сервера оркестратора. НЕ задаём по умолчанию: пусто = взять
# адрес по ORCHESTRATOR_ENV (production → wss://hashcracker.ru/ws,
# dev → ws://localhost:8080). Переопределяется для своего сервера:
#   WS_SERVER_URL=ws://192.168.1.10:8080 ./run-worker.sh
if [[ -n "${WS_SERVER_URL:-}" ]]; then export WS_SERVER_URL; fi

# REST API оркестратора (пусто = вывести из WS_SERVER_URL: wss → https://host,
# ws → http://host:9090). Переопределяется для нестандартной схемы.
if [[ -n "${ORCHESTRATOR_HTTP_URL:-}" ]]; then export ORCHESTRATOR_HTTP_URL; fi

# Имя воркера (workerId). Если оставить пустым — сгенерируется автоматически.
: "${WORKER_NAME:=worker-$(hostname)}"
export WORKER_NAME

# Уровень логов: debug | info | warn | error
: "${LOG_LEVEL:=info}"
export LOG_LEVEL

# Порт локального веб-интерфейса воркера (read-only дашборд)
: "${WEBUI_PORT:=9999}"
export WEBUI_PORT

# Найти встроенный hashcat рядом с воркером (можно переопределить через HASHCAT_BIN)
export BUNDLE_DIR

exec "$BUNDLE_DIR/hashcat-worker" "$@"
EOF
    chmod +x "$bundle/run-worker.sh"
}

write_launcher_win() {
    local bundle="$1" worker="$2"
    cat > "$bundle/run-worker.bat" <<'EOF'
@echo off
REM Запуск hashcat-воркера из релизного бандла (Windows).
REM hashcat берётся из подпапки hashcat\ рядом с воркером.
setlocal

set "BUNDLE_DIR=%~dp0"

REM Окружение оркестратора: production -> hashcracker.ru (Caddy),
REM dev -> localhost. Переопределяется: set ORCHESTRATOR_ENV=dev
if "%ORCHESTRATOR_ENV%"=="" set "ORCHESTRATOR_ENV=production"

REM WS_SERVER_URL/ORCHESTRATOR_HTTP_URL НЕ задаём: пусто = адрес по
REM ORCHESTRATOR_ENV (production -> wss://hashcracker.ru/ws,
REM dev -> ws://localhost:8080). Свой сервер:
REM   set WS_SERVER_URL=ws://192.168.1.10:8080 & run-worker.bat

if "%WORKER_NAME%"=="" set "WORKER_NAME=worker-%random%"
if "%LOG_LEVEL%"=="" set "LOG_LEVEL=info"
if "%WEBUI_PORT%"=="" set "WEBUI_PORT=9999"

if "%WS_SERVER_URL%"=="" (echo [worker] Сервер: по умолчанию для %ORCHESTRATOR_ENV%) else (echo [worker] Сервер: %WS_SERVER_URL%)
echo [worker] Имя:    %WORKER_NAME%
echo [worker] Дэшборд:  http://localhost:%WEBUI_PORT%
"%BUNDLE_DIR%hashcat-worker.exe" %*
EOF
}

# ── README бандла ────────────────────────────────────────────────────────────

write_readme() {
    local bundle="$1" os="$2" worker="$3"
    local launcher; [[ "$os" == "windows" ]] && launcher="run-worker.bat" || launcher="run-worker.sh"
    local wname; wname="${worker##*/}"
    cat > "$bundle/README.md" <<EOF
# hashcracker worker (${os}, x64)

Готовый к запуску воркер распределённой сети hashcracker. Содержит всё
необходимое: скомпилированный воркер (Bun) и сам hashcat в папке \`hashcat/\` —
отдельная установка или docker не нужны.

Версия воркера: \`${WORKER_VERSION}\` · hashcat: \`${HASHCAT_VERSION}\`

## Запуск

\`\`\`bash
./${launcher}
\`\`\`

## Параметры (переменные окружения)

| Переменная          | Назначение                             | По умолчанию          |
| ------------------- | -------------------------------------- | --------------------- |
| \`ORCHESTRATOR_ENV\`  | \`production\` (hashcracker.ru) или \`dev\` (localhost) | \`production\` |
| \`WS_SERVER_URL\`     | адрес WebSocket-сервера оркестратора (пусто = по ORCHESTRATOR_ENV) | \`wss://hashcracker.ru/ws\` |
| \`ORCHESTRATOR_HTTP_URL\` | REST base URL (пусто = вывести из WS_SERVER_URL) | \`https://hashcracker.ru\` |
| \`WORKER_NAME\`       | имя воркера (workerId)                 | worker-<hostname/random> |
| \`LOG_LEVEL\`         | уровень логов: debug/info/warn/error   | \`info\`                |
| \`HASHCAT_BIN\`       | путь к hashcat (если нужен свой)       | автоматически из бандла |
| \`WEBUI_PORT\`        | порт локального веб-интерфейса воркера | \`9999\`                |

Примеры:
\`\`\`bash
# прод (по умолчанию): сервер hashcracker.ru
./${launcher}

# локальный/dev-сервер
ORCHESTRATOR_ENV=dev ./${launcher}

# свой сервер
WS_SERVER_URL=ws://192.168.1.10:8080 WORKER_NAME=pc-1 ./${launcher}
\`\`\`

## Локальный веб-интерфейс воркера

Воркер раздаёт собственный дашборд (Svelte 5 + Skeleton UI, монохромная
чёрно-белая тема, цвет — только у статусов). Статика лежит в \`webui/\`, данные
идут по WebSocket (\`/ws\`).

Откройте в браузере:

\`\`\`text
http://localhost:${WEBUI_PORT:-9999}
\`\`\`

Разделы: обзор, работа (текущий чанк и прогресс), заказы и баланс, статистика
пула, настройки hashcat (устройства, профиль нагрузки, пауза, адрес
оркестратора).

## Что внутри

- \`webui/\` — статика локального веб-интерфейса воркера
- \`${wname}\` — воркер (Bun, standalone)
- \`hashcat/\` — hashcat с модулями и данными (самодостаточный)
- \`LICENSE\` — условия использования (без права распространения)

Документация, исходники и сообщения об ошибках — в репозитории
https://github.com/NeuroSlop2000/hashcracker-worker
EOF
    if [[ -f "$ROOT/LICENSE" ]]; then
        cp "$ROOT/LICENSE" "$bundle/LICENSE"
    fi
    echo "  README → $bundle/README.md"
}

# ── Точка входа ──────────────────────────────────────────────────────────────

main() {
    local targets=()

    for arg in "$@"; do
        case "$arg" in
            linux|windows|all)
                if [[ "$arg" == "all" ]]; then targets=(linux windows); else targets+=("$arg"); fi
                ;;
            --hashcat=*) HASHCAT_SRC="${arg#--hashcat=}" ;;
            --with-landing) BUILD_LANDING=1 ;;
            -h|--help)   usage 0 ;;
            *) err "Неизвестный аргумент: $arg"; usage 1 ;;
        esac
    done

    [[ ${#targets[@]} -eq 0 ]] && targets=(linux windows)

    # Лендинг собирается ТОЛЬКО явно и не входит в бандлы воркера. Проверяем
    # каталог заранее — до скачивания hashcat и тяжёлой компиляции.
    if [[ "$BUILD_LANDING" == "1" && ! -d "$ROOT/landing" ]]; then
        err "Каталог лендинга не найден: $ROOT/landing (нужен для --with-landing/BUILD_LANDING=1)"
        return 1
    fi

    command -v bun >/dev/null 2>&1 || { err "bun не найден в PATH."; return 1; }

    # Собираем веб-интерфейс воркера один раз (бандлы его просто копируют).
    build_webui || return 1

    # Лендинг — отдельная статика (landing/build), в бандлы не копируется.
    if [[ "$BUILD_LANDING" == "1" ]]; then
        build_landing || return 1
    fi

    rm -rf "$WORK_DIR" && mkdir -p "$WORK_DIR"
    trap 'rm -rf "$WORK_DIR"' EXIT

    for os in "${targets[@]}"; do
        build_target "$os"
    done

    log "Готово. Бандлы в: $OUT_DIR/"
}

main "$@"
