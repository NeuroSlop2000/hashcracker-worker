`bench-rtx-4070-super-object` - исходник
`bench-rtx-4070-super-object-striped` - вырезано 50 слишком сильных и слабых алгоритмов
`bench-rtx-4070-super-complexity` - результат обработки обрезанного файла скриптом `bench_complexity_between_algorithms.py`

# Результат на цельном файле

```
> python3 bench_complexity.py
Контрольная сумма: 100.0000000000% (должна быть ≈ 100%)

Топ-10 самых сложных алгоритмов:
  89.60517376% — VeraCrypt Streebog-512 + XTS 1024 bit + boot-mode (legacy)
  1.40008084% — scrypt
  0.93338723% — VeraCrypt Whirlpool + XTS 1536 bit (legacy)
  0.88717994% — VeraCrypt Whirlpool + XTS 1536 bit
  0.85338261% — VeraCrypt Streebog-512 + XTS 1536 bit + boot-mode
  0.80004619% — VeraCrypt Streebog-512 + XTS 512 bit (legacy)
  0.71115217% — VeraCrypt Streebog-512 + XTS 512 bit
  0.56355455% — VeraCrypt Streebog-512 + XTS 1024 bit + boot-mode
  0.53979020% — VeraCrypt Whirlpool + XTS 1024 bit (legacy)
  0.53979020% — VeraCrypt Whirlpool + XTS 1024 bit

Топ-10 самых лёгких алгоритмов:
  0.0000000004% — PKZIP Master Key
  0.0000000004% — MurmurHash
  0.0000000003% — MurmurHash64A (zero seed)
  0.0000000003% — MurmurHash64A
  0.0000000003% — MurmurHash64A truncated (zero seed)
  0.0000000002% — Bitcoin WIF private key (P2WPKH, Bech32), uncompressed
  0.0000000002% — Bitcoin WIF private key (P2PKH), uncompressed
  0.0000000002% — Bitcoin WIF private key (P2SH(P2WPKH)), uncompressed
  0.0000000001% — Java Object hashCode()
  0.0000000000% — STDOUT

Готово! Обработано 557 алгоритмов.

```

# Результат на обрезанном файле

```
> python3 bench_complexity_between_algorithms.py
Контрольная сумма: 100.0000000000% (должна быть ≈ 100%)

Топ-10 самых сложных алгоритмов:
  10.28639558% — BitLocker
  9.21358132% — Telegram Desktop >= v2.1.14 (PBKDF2-HMAC-SHA512)
  4.56334859% — ENCsecurity Datavault (PBKDF2/keychain)
  4.16213674% — VirtualBox (PBKDF2-HMAC-SHA256 & AES-256-XTS)
  3.41937653% — GPG (AES-128/AES-256 (SHA-512($pass)))
  3.19347404% — VirtualBox (PBKDF2-HMAC-SHA256 & AES-128-XTS)
  3.16125418% — mega.nz password-protected link (PBKDF2-HMAC-SHA512)
  3.06989490% — NetIQ SSPR (PBKDF2WithHmacSHA512)
  3.05589383% — Bitcoin/Litecoin wallet.dat
  2.18122897% — LUKS v1 SHA-512 + Twofish

Топ-10 самых лёгких алгоритмов:
  0.0000002014% — MySQL323
  0.0000001984% — MurmurHash3
  0.0000001944% — PKZIP Master Key
  0.0000001748% — MurmurHash
  0.0000001476% — MurmurHash64A (zero seed)
  0.0000001471% — MurmurHash64A
  0.0000001415% — MurmurHash64A truncated (zero seed)
  0.0000001211% — Bitcoin WIF private key (P2WPKH, Bech32), uncompressed
  0.0000001209% — Bitcoin WIF private key (P2PKH), uncompressed
  0.0000001189% — Bitcoin WIF private key (P2SH(P2WPKH)), uncompressed

Готово! Обработано 500 алгоритмов.

```
