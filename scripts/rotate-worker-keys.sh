#!/usr/bin/env bash
#
# rotate-worker-keys.sh — ротация приватного ключа подписи потфайла воркера.
#
# Зачем это нужно
# ---------------
# Воркер подписывает находки Ed25519-ключом из `worker_ed25519.json`
# (каталог `WORKER_DATA_DIR`, по умолчанию `client/adapters/data`), а сервер
# проверяет подписи публичным ключом аккаунта. Если приватный ключ попал в
# историю git / резервную копию / чужой доступ — он считается
# СКОМПРОМЕТИРОВАННЫМ. Изъятие файла из git НЕ отзывает уже утёкший секрет:
# ключ нужно физически заменить на всех реальных воркерах.
#
# Что делает скрипт
# -----------------
# Для каждого каталога данных воркера:
#   1) проверяет наличие `worker_ed25519.json`;
#   2) делает резервную копию `worker_ed25519.json.bak-<ts>` с правами 0600;
#   3) удаляет оригинальный `worker_ed25519.json`;
#   4) НЕ трогает потфайл и прочие данные (`potfile.db`, `potfile.db-wal`,
#      `potfile.db-shm`, `hashcat.potfile`, `*.migrated-*`, `*.corrupt-*`).
# После перезапуска воркер сгенерирует новую пару ключей, зарегистрируется
# заново (`POST /api/v1/workers/register` с `publicKey`) — сервер заменит
# сохранённый публичный ключ, и новые подписи начнут приниматься.
#
# Ключ перегенерируется ТОЛЬКО при старте воркера. Пока воркер не перезапущен,
# он продолжает подписывать старым (скомпрометированным) ключом из памяти.
#
# Использование
# -------------
#   scripts/rotate-worker-keys.sh [--data-dir DIR]... [--dry-run] [--yes]
#                                 [--restart-docker]
#
#   --data-dir DIR   Каталог данных воркера. Можно указать несколько раз.
#                    По умолчанию: env WORKER_DATA_DIR (несколько путей через
#                    ':') или `client/adapters/data` в корне репозитория.
#   --dry-run        Только показать, что было бы удалено; ничего не менять.
#   --yes, -y        Неинтерактивный режим (без запроса подтверждения).
#   --restart-docker Перезапустить контейнеры воркеров после ротации. Список
#                    сервисов: env WORKER_CONTAINER_SERVICES (по умолчанию
#                    `worker-1 worker-2`). Если сервиса нет в docker-compose —
#                    перезапускается контейнер `hashcat-<service>`. Если docker
#                    недоступен — warn и продолжение (не падаем).
#   --help, -h       Эта справка.
#
# Переменные окружения
#   WORKER_DATA_DIR             каталоги данных (разделитель ':').
#   WORKER_CONTAINER_SERVICES   имена сервисов/воркеров для --restart-docker.
#
# Коды возврата
#   0 — ротация выполнена (или dry-run), все каталоги обработаны;
#   1 — были ошибки (нет прав, не удалось создать бэкап/удалить ключ);
#   2 — ошибка аргументов.
#
# Примеры
#   # посмотреть, что будет удалено (dev-воркер)
#   scripts/rotate-worker-keys.sh --dry-run
#
#   # ротировать ключ dev-воркера и перезапустить контейнеры
#   scripts/rotate-worker-keys.sh --yes --restart-docker
#
#   # ротировать несколько каталогов (прод + dev) без docker
#   scripts/rotate-worker-keys.sh --data-dir /srv/worker/data \
#                                 --data-dir /opt/worker/data --yes
#
#   # внутри контейнера (каталог данных принадлежит root)
#   docker exec hashcat-worker-1 bash /app/scripts/rotate-worker-keys.sh \
#       --data-dir /app/client/adapters/data --yes
#
# ВАЖНО: после ротации обязательно перезапустите воркер(ы) и убедитесь по
# логам сервера, что зарегистрирован НОВЫЙ публичный ключ и potfile-sync идёт
# без `rejected`/401. Подробности — BUILD.md, раздел «Данные и секреты воркера».

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# ── Конфигурация ─────────────────────────────────────────────────────────────
DRY_RUN=0
ASSUME_YES=0
RESTART_DOCKER=0
DATA_DIRS=()
KEY_FILENAME="worker_ed25519.json"

log() { printf '\033[1;32m[rotate-worker-keys]\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33m[rotate-worker-keys:WARN]\033[0m %s\n' "$*" >&2; }
err() { printf '\033[1;31m[rotate-worker-keys:ERROR]\033[0m %s\n' "$*" >&2; }

usage() {
    # Печатаем шапку файла (комментарии до `set -euo pipefail`) без решёток.
    awk 'NR > 1 && /^set -euo pipefail/ { exit } NR > 1 { sub(/^# ?/, ""); print }' \
        "${BASH_SOURCE[0]}" >&2
}

# ── Разбор аргументов ────────────────────────────────────────────────────────
while (($# > 0)); do
    case "$1" in
        --data-dir)
            shift
            if (($# == 0)) || [[ -z "${1:-}" ]]; then
                err "--data-dir требует путь к каталогу данных воркера"
                exit 2
            fi
            DATA_DIRS+=("$1")
            ;;
        --data-dir=*)
            DATA_DIRS+=("${1#*=}")
            ;;
        --dry-run)
            DRY_RUN=1
            ;;
        --yes|-y)
            ASSUME_YES=1
            ;;
        --restart-docker)
            RESTART_DOCKER=1
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            err "Неизвестный аргумент: $1"
            usage
            exit 2
            ;;
    esac
    shift
done

# Каталоги по умолчанию: env WORKER_DATA_DIR (через ':') или dev-каталог.
if ((${#DATA_DIRS[@]} == 0)); then
    if [[ -n "${WORKER_DATA_DIR:-}" ]]; then
        IFS=':' read -r -a DATA_DIRS <<<"${WORKER_DATA_DIR}"
    else
        DATA_DIRS=("${ROOT}/client/adapters/data")
    fi
fi

# Убираем пустые элементы (лишние ':' в WORKER_DATA_DIR) и приводим к абсолютным.
NORMALIZED_DIRS=()
for d in "${DATA_DIRS[@]}"; do
    [[ -n "$d" ]] || continue
    if [[ "$d" != /* ]]; then
        d="${ROOT}/${d}"
    fi
    NORMALIZED_DIRS+=("$d")
done
DATA_DIRS=("${NORMALIZED_DIRS[@]}")

if ((${#DATA_DIRS[@]} == 0)); then
    err "Не задано ни одного каталога данных воркера"
    exit 2
fi

# ── Подтверждение ────────────────────────────────────────────────────────────
if ((DRY_RUN == 0 && ASSUME_YES == 0)); then
    if [[ -t 0 ]]; then
        log "Будут обработаны каталоги данных:"
        for d in "${DATA_DIRS[@]}"; do printf '    %s\n' "$d" >&2; done
        read -r -p "Удалить приватный ключ (с бэкапом 0600)? [y/N] " answer
        case "$answer" in
            y|Y|yes|YES) ;;
            *)
                warn "Отменено пользователем — ничего не изменено."
                exit 0
                ;;
        esac
    else
        warn "stdin не TTY — подтверждение пропущено (неинтерактивный запуск)."
    fi
fi

# ── Ротация по каталогам ─────────────────────────────────────────────────────
TS="$(date +%Y%m%dT%H%M%S)"
ROTATED=0
SKIPPED=0
FAILED=0

for dir in "${DATA_DIRS[@]}"; do
    key="${dir}/${KEY_FILENAME}"
    log "Каталог данных воркера: ${dir}"

    if [[ ! -d "$dir" ]]; then
        warn "каталог не существует — пропуск (${dir})"
        SKIPPED=$((SKIPPED + 1))
        continue
    fi

    if [[ ! -e "$key" ]]; then
        warn "${KEY_FILENAME} отсутствует — ключ уже удалён или ещё не создан; пропуск"
        SKIPPED=$((SKIPPED + 1))
        continue
    fi

    backup="${key}.bak-${TS}"

    if ((DRY_RUN == 1)); then
        log "[dry-run] будет создан бэкап: ${backup} (права 0600)"
        log "[dry-run] будет удалён ключ:   ${key}"
        log "[dry-run] потфайл и прочие данные НЕ затрагиваются: potfile.db*, hashcat.potfile"
        log "[dry-run] новый ключ был бы сгенерирован при следующем старте воркера"
        ROTATED=$((ROTATED + 1))
        continue
    fi

    # Бэкап: сначала копия, и только после успеха — удаление оригинала.
    # `cp -p` может не сработать без прав (каталог root) — это явная ошибка.
    if ! cp -p -- "$key" "$backup" 2>/dev/null; then
        err "не удалось создать бэкап ${backup} (нет прав на каталог? запустите от root/через docker exec)"
        FAILED=$((FAILED + 1))
        continue
    fi
    if ! chmod 600 -- "$backup"; then
        err "не удалось выставить права 0600 на ${backup}"
        FAILED=$((FAILED + 1))
        continue
    fi

    if ! rm -f -- "$key"; then
        err "не удалось удалить ${key} (бэкап остался: ${backup})"
        FAILED=$((FAILED + 1))
        continue
    fi

    ROTATED=$((ROTATED + 1))
    log "Бэкап ключа: ${backup} (0600)"
    log "Приватный ключ удалён: ${key}"
    log "Новый ключ будет сгенерирован при СЛЕДУЮЩЕМ старте воркера (файл создастся автоматически)."
    log "Потфайл не затронут: potfile.db*, hashcat.potfile и прочие данные на месте."
done

# ── Итог ─────────────────────────────────────────────────────────────────────
if ((DRY_RUN == 1)); then
    log "Dry-run завершён: к ротации ${ROTATED} каталог(ов), пропущено ${SKIPPED}, ошибок ${FAILED}. Ничего не изменено."
else
    log "Готово: ротировано ${ROTATED} каталог(ов), пропущено ${SKIPPED}, ошибок ${FAILED}."
fi

if ((FAILED > 0)); then
    exit 1
fi

# ── (Опционально) перезапуск контейнеров воркеров ───────────────────────────
if ((DRY_RUN == 0 && RESTART_DOCKER == 1)); then
    if ((ROTATED == 0)); then
        log "--restart-docker: ключи не менялись, перезапуск не требуется."
        exit 0
    fi
    if ! command -v docker >/dev/null 2>&1; then
        warn "docker не найден — перезапуск контейнеров пропущен. Перезапустите воркеры вручную."
        exit 0
    fi

    # Список сервисов: env или дефолт (dev-воркеры из docker-compose.yaml).
    SERVICES_STR="${WORKER_CONTAINER_SERVICES:-worker-1 worker-2}"
    read -r -a SERVICES <<<"$SERVICES_STR"

    # Сервисы, объявленные в локальном docker-compose (файл может быть изменён —
    # используем то, что есть; ошибка `docker compose config` не критична).
    COMPOSE_SERVICES=""
    if docker compose version >/dev/null 2>&1; then
        COMPOSE_SERVICES="$(docker compose config --services 2>/dev/null || true)"
    fi

    for svc in "${SERVICES[@]}"; do
        [[ -n "$svc" ]] || continue
        if grep -qx -- "$svc" <<<"$COMPOSE_SERVICES"; then
            log "docker compose restart ${svc}"
            docker compose restart "$svc" || warn "не удалось перезапустить сервис '${svc}'"
            continue
        fi
        # Fallback: сервис не объявлен в текущем compose (например, закомментирован).
        # Перезапускаем существующий контейнер по имени hashcat-<service>, если он жив.
        container="hashcat-${svc}"
        if docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null | grep -qx 'true'; then
            log "сервис '${svc}' не объявлен в docker-compose — docker restart ${container}"
            docker restart "$container" || warn "не удалось перезапустить контейнер '${container}'"
        else
            warn "контейнер/сервис '${svc}' не запущен — перезапуск пропущен"
        fi
    done
    log "Перезапуск инициирован. Дождитесь регистрации и первого potfile-sync, проверьте логи сервера."
fi
