# Uangii market data

Job harian gratis yang membuat `docs/prices.json` untuk fitur harga otomatis di aplikasi Uangii.

## Sumber

| Aset | Sumber | Kunci di `prices.json` |
|---|---|---|
| Saham IDX | Pasardana `StockSearchResult` (harga penutupan), cadangan Yahoo | `IDX:BBCA` |
| Reksa dana | Pasardana `FundSearchResult` (NAV harian) | `FUND:<ISIN>` atau `FUND:PD<Id>` bila tanpa ISIN |
| Saham/ETF US | Yahoo chart API (daftar di `symbols.json`) | `US:AAPL` |
| Kripto | CoinGecko (USD, daftar di `symbols.json`) | `CRYPTO:BTC` |
| Emas | Harga spot XAU (gold-api.com, cadangan Yahoo `GC=F`), per gram | `GOLD:XAU` (USD), `GOLD:XAU_IDR` (IDR) |
| Kurs | frankfurter.dev, cadangan open.er-api.com | `fx.USD` (IDR per 1 USD) |

Harga bersifat indikatif dan bisa tertunda. Emas adalah harga spot dunia, bukan harga Antam atau Pegadaian.

## Pasang (sekali saja)

1. Buat repo **publik** di GitHub, lalu salin isi folder ini ke akar repo (termasuk `.github/`).
2. Settings → Actions → General → Workflow permissions: pilih **Read and write permissions**.
3. Settings → Pages → Source: **Deploy from a branch**, branch `main`, folder `/docs`.
4. Tab Actions → **Update prices** → Run workflow (jalankan manual sekali).
5. Alamat hasilnya: `https://<username>.github.io/<repo>/prices.json`. Isi alamat itu di `MarketPriceConfig.PRICES_URL` pada aplikasi.

## Perilaku aman

- Satu sumber gagal tidak membatalkan yang lain; harga lama tetap dipakai dengan tanggal `d` yang lama.
- Lonjakan harga di atas +50% atau di bawah -50% dalam satu run ditahan sampai nilai baru yang sama muncul lagi di run berikutnya.
- Workflow berhenti dengan error hanya bila tidak ada satu pun sumber yang berhasil.

## Izin data

Pasardana tidak menyediakan API publik resmi. Endpoint yang dipakai adalah endpoint internal situsnya. Minta izin tertulis sebelum rilis, dan matikan sumber ini bila ditolak (hapus blok Pasardana di `scripts/update-prices.mjs`).
