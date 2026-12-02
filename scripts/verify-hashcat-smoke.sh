#!/usr/bin/env bash
#
# ── SMOKE-ПРОВЕРКА hashcat-верификации (PoR) ────────────────────────────────
#
# Зачем: серверный PoR-верификатор запускает hashcat для режимов, которые не
# покрывает in-process путь. В контейнере `hashcat-server` эта команда когда-то
# «зависала» (>30 с) и находки отбрасывались по таймауту (exit 124). Реальная
# причина — заниженный CPU-лимит контейнера (0.3 CPU), а не OpenCL runtime:
# инициализация CPU-бэкенда hashcat (self-test/autotune) требует CPU.
#
# Скрипт прогоняет ОБА кейса:
#   1) верный пароль   → hashcat exit 0 (verified);
#   2) неверный пароль → hashcat exit 1 (rejected).
# Провал, если:
#   • код не 0/1 (в т.ч. 124 — timeout);
#   • время > HASHCAT_SMOKE_MAX_MS (по умолчанию 5000 мс).
#
# Использование:
#   scripts/verify-hashcat-smoke.sh                  # авто: docker-контейнер
#                                                    # hashcat-server, если он
#                                                    # запущен, иначе локально
#   scripts/verify-hashcat-smoke.sh --local          # локальный hashcat в PATH
#   scripts/verify-hashcat-smoke.sh --container NAME # явный контейнер
#   HASHCAT_SMOKE_MAX_MS=5000 scripts/verify-hashcat-smoke.sh
#
# Переменные:
#   HASHCAT_CONTAINER         имя контейнера (по умолчанию hashcat-server)
#   HASHCAT_BIN               путь к hashcat для локального режима (default: hashcat)
#   HASHCAT_SMOKE_MAX_MS      порог времени на один кейс, мс (default 5000)
#   HASHCAT_SMOKE_TIMEOUT_SEC таймаут процесса, с (default: ceil(MAX_MS/1000))
#
# Выход: 0 — оба кейса прошли; 1 — провал проверки; 2 — ошибка окружения.

set -u

MAX_MS="${HASHCAT_SMOKE_MAX_MS:-5000}"
CONTAINER="${HASHCAT_CONTAINER:-hashcat-server}"
HASHCAT_BIN="${HASHCAT_BIN:-hashcat}"
MODE="auto"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --local) MODE="local"; shift ;;
        --container)
            MODE="docker"
            CONTAINER="${2:-}"
            if [[ -z "$CONTAINER" ]]; then
                echo "Ошибка: --container требует имя" >&2
                exit 2
            fi
            shift 2
            ;;
        --max-ms)
            MAX_MS="${2:-}"
            if [[ -z "$MAX_MS" ]]; then
                echo "Ошибка: --max-ms требует число" >&2
                exit 2
            fi
            shift 2
            ;;
        -h|--help)
            sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "Неизвестный аргумент: $1" >&2
            exit 2
            ;;
    esac
done

if ! [[ "$MAX_MS" =~ ^[0-9]+$ ]] || [[ "$MAX_MS" -le 0 ]]; then
    echo "Ошибка: HASHCAT_SMOKE_MAX_MS/--max-ms должно быть положительным целым" >&2
    exit 2
fi
TIMEOUT_SEC="${HASHCAT_SMOKE_TIMEOUT_SEC:-$(( (MAX_MS + 999) / 1000 ))}"

# Авто-режим: контейнер hashcat-server, если он существует и запущен, иначе локально.
if [[ "$MODE" == "auto" ]]; then
    if command -v docker >/dev/null 2>&1 && \
       docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
        MODE="docker"
    else
        MODE="local"
    fi
fi

# Один и тот же хеш md5("password") для обоих кейсов: отличается только кандидат.
HASH="5f4dcc3b5aa765d61d8327deb882cf99"
CORRECT_PASSWORD="password"
WRONG_PASSWORD="wrongpass"

PASS_COUNT=0
FAIL_COUNT=0

fail() {
    FAIL_COUNT=$(( FAIL_COUNT + 1 ))
}

pass() {
    PASS_COUNT=$(( PASS_COUNT + 1 ))
}

# Выполнить один кейс. Печатает ПОЛНЫЙ вывод hashcat (без tail), затем строку
# HASHCAT_SMOKE_EXIT=<rc> HASHCAT_SMOKE_MS=<ms>. Результат — в RUN_RC / RUN_MS /
# RUN_OUTPUT (глобальные переменные, чтобы не ловить вывод подоболочки).
run_case() {
    local password="$1"

    if [[ "$MODE" == "docker" ]]; then
        RUN_OUTPUT="$(docker exec "$CONTAINER" sh -c "
            hf=\$(mktemp /tmp/hc-smoke-hash.XXXXXX) || exit 97
            wf=\$(mktemp /tmp/hc-smoke-word.XXXXXX) || exit 98
            trap 'rm -f \"\$hf\" \"\$wf\"' EXIT
            printf '%s\n' '$HASH' > \"\$hf\"
            printf '%s\n' '$password' > \"\$wf\"
            S=\$(date +%s%N)
            timeout ${TIMEOUT_SEC} hashcat -m 0 -a 0 \"\$hf\" \"\$wf\" \
                --potfile-disable --restore-disable --force -D 1 \
                --session hc_smoke_\$\$ >/tmp/hc-smoke.out 2>&1
            RC=\$?
            E=\$(date +%s%N)
            cat /tmp/hc-smoke.out
            rm -f /tmp/hc-smoke.out
            printf '\nHASHCAT_SMOKE_EXIT=%s HASHCAT_SMOKE_MS=%s\n' \"\$RC\" \"\$(( (E-S)/1000000 ))\"
        " 2>&1)"
    else
        local tmpdir
        tmpdir="$(mktemp -d)" || { echo "Ошибка: mktemp" >&2; exit 2; }
        printf '%s\n' "$HASH" > "$tmpdir/hash.txt"
        printf '%s\n' "$password" > "$tmpdir/word.txt"
        RUN_OUTPUT="$(
            S=$(date +%s%N)
            timeout "$TIMEOUT_SEC" "$HASHCAT_BIN" -m 0 -a 0 \
                "$tmpdir/hash.txt" "$tmpdir/word.txt" \
                --potfile-disable --restore-disable --force -D 1 \
                --session "hc_smoke_$$_$RANDOM" >/dev/null 2>&1
            RC=$?
            E=$(date +%s%N)
            printf 'HASHCAT_SMOKE_EXIT=%s HASHCAT_SMOKE_MS=%s\n' "$RC" "$(( (E-S)/1000000 ))"
        )"
        rm -rf "$tmpdir"
    fi

    RUN_RC="$(printf '%s\n' "$RUN_OUTPUT" | sed -n 's/.*HASHCAT_SMOKE_EXIT=\([0-9-]*\).*/\1/p' | tail -1)"
    RUN_MS="$(printf '%s\n' "$RUN_OUTPUT" | sed -n 's/.*HASHCAT_SMOKE_MS=\([0-9-]*\).*/\1/p' | tail -1)"
}

check_case() {
    local label="$1" expected_rc="$2" password="$3"

    echo "────────────────────────────────────────────────────────────────────"
    echo "Кейс: $label (ожидается exit $expected_rc)"
    echo "────────────────────────────────────────────────────────────────────"
    run_case "$password"
    printf '%s\n' "$RUN_OUTPUT"
    echo "────────────────────────────────────────────────────────────────────"

    if [[ -z "${RUN_RC:-}" || -z "${RUN_MS:-}" ]]; then
        echo "FAIL [$label]: не удалось получить код/время (окружение?)"
        fail
        return
    fi
    if [[ "$RUN_RC" != "$expected_rc" ]]; then
        echo "FAIL [$label]: exit=$RUN_RC, ожидался $expected_rc"
        [[ "$RUN_RC" == "124" ]] && echo "      → сработал timeout ${TIMEOUT_SEC}s (hashcat завис)"
        fail
        return
    fi
    if [[ "$RUN_MS" -gt "$MAX_MS" ]]; then
        echo "FAIL [$label]: ${RUN_MS} мс > порога ${MAX_MS} мс"
        fail
        return
    fi
    echo "PASS [$label]: exit=$RUN_RC, ${RUN_MS} мс (порог ${MAX_MS} мс)"
    pass
}

echo "hashcat smoke: режим=$MODE, порог=${MAX_MS} мс, timeout=${TIMEOUT_SEC}s"
if [[ "$MODE" == "docker" ]]; then
    echo "Контейнер: $CONTAINER"
    docker exec "$CONTAINER" sh -c 'hashcat --version' 2>&1 || {
        echo "Ошибка: hashcat недоступен в контейнере" >&2
        exit 2
    }
    docker exec "$CONTAINER" sh -c 'hashcat -I 2>&1 | head -20' 2>&1 || true
    # Подсказка про CPU-лимит: при 0.3 CPU инициализация hashcat занимает 15–20 с.
    CPU_MAX="$(docker exec "$CONTAINER" sh -c 'cat /sys/fs/cgroup/cpu.max 2>/dev/null' 2>/dev/null || true)"
    if [[ -n "$CPU_MAX" ]]; then
        echo "CPU-лимит контейнера (cpu.max): $CPU_MAX  # 100000=1 CPU; 400000=4 CPU"
    fi
else
    command -v "$HASHCAT_BIN" >/dev/null 2>&1 || {
        echo "Ошибка: $HASHCAT_BIN не найден в PATH" >&2
        exit 2
    }
    "$HASHCAT_BIN" --version 2>&1 || true
fi

check_case "верный пароль" 0 "$CORRECT_PASSWORD"
check_case "неверный пароль" 1 "$WRONG_PASSWORD"

echo "════════════════════════════════════════════════════════════════════"
echo "Итог: PASS=$PASS_COUNT FAIL=$FAIL_COUNT (порог ${MAX_MS} мс на кейс)"
if [[ "$FAIL_COUNT" -gt 0 ]]; then
    echo "ПРОВЕРКА НЕ ПРОЙДЕНА."
    echo "Что проверить:"
    echo "  1) CPU-лимит сервера ≥ 2.0 (docker-compose.yaml, deploy.resources.limits.cpus);"
    echo "  2) docker exec <container> hashcat -I — виден CPU-бэкенд (Intel NEO);"
    echo "  3) для hex-режимов можно обойтись без hashcat: VERIFY_MODE=inprocess;"
    echo "  4) Intel NEO сломан → POCL fallback: docker build --build-arg INSTALL_POCL=1 ."
    echo "     (POCL медленнее на первом прогоне: компиляция кернелов LLVM)."
    exit 1
fi
echo "ОК: верификация hashcat работает в пределах порога."
exit 0

