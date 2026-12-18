// Uangii market data builder. Node 20+, no dependencies.
// Writes docs/prices.json (served by GitHub Pages). Each source is isolated:
// a failing source keeps its previous entries instead of failing the whole run.
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const OUT = process.env.OUT_FILE || 'docs/prices.json';
const SYMBOLS = JSON.parse(await readFile(new URL('../symbols.json', import.meta.url), 'utf8'));
const UA = 'Mozilla/5.0 (compatible; UangiiPriceBot/1.0)';
const OZ_GRAMS = 31.1034768;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);

async function getJson(url, init = {}, tries = 3, timeoutMs = 30000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, headers: { 'User-Agent': UA, Accept: 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        // Do not retry permanent 4xx errors (e.g. 404 for unknown IDX symbols); do retry 408/429/5xx.
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          err.noRetry = true;
        }
        throw err;
      }
      return await res.json();
    } catch (e) {
      last = e;
      if (e?.noRetry || i === tries - 1) break;
      await sleep(Math.min(1500 * (i + 1) * (tries > 3 ? 2 : 1), 20000));
    }
  }
  throw new Error(`${url}: ${last?.message}`);
}

let previous = { assets: {}, fx: {} };
try { previous = JSON.parse(await readFile(OUT, 'utf8')); } catch { /* first run */ }

const next = {}; // key -> {p,c,d,n?}
const report = {};
const failedSources = [];
const valid = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;
const put = (key, p, c, d, n) => { if (valid(p)) next[key] = n ? { p, c, d, n } : { p, c, d }; };

// ---- FX -------------------------------------------------------------------
let usdIdr = previous.fx?.USD ?? null;
try {
  let rate = null;
  try { rate = (await getJson('https://api.frankfurter.dev/v1/latest?base=USD&symbols=IDR')).rates?.IDR; } catch { /* fallback */ }
  if (!valid(rate)) rate = (await getJson('https://open.er-api.com/v6/latest/USD')).rates?.IDR;
  if (valid(rate) && valid(usdIdr) && (rate / usdIdr > 1.5 || rate / usdIdr < 0.5)) throw new Error(`implausible rate ${rate} (previous ${usdIdr})`);
  if (valid(rate)) { usdIdr = rate; report.fx = 'ok'; } else throw new Error('no rate');
} catch (e) { report.fx = `failed: ${e.message}`; failedSources.push('fx'); }

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// ---- IDX stocks (Yahoo, kode + .JK; daftar kode ada di symbols.json) -------
{
  let ok = 0, fail = 0, streak = 0, aborted = false;
  await pool(SYMBOLS.idx || [], 4, async (code) => {
    // Circuit breaker: 40 kegagalan berturut-turut = Yahoo sedang menolak; berhenti agar tidak kena timeout job.
    if (aborted) return;
    let good = false;
    try {
      const q = await yahoo(`${code}.JK`);
      if (q) { put(`IDX:${code.toUpperCase()}`, q.price, q.currency || 'IDR', q.date, q.name); ok++; good = true; } else fail++;
    } catch { fail++; }
    streak = good ? 0 : streak + 1;
    if (streak >= 40) aborted = true;
    await sleep(250);
  });
  const idxTotal = SYMBOLS.idx?.length || 0;
  report.idx = `ok ${ok}, failed ${fail}${aborted ? `, aborted (skipped ${idxTotal - ok - fail})` : ''}`;
  // Gagal bila di bawah 80% daftar (43 kode yang memang tidak dikenal Yahoo ≈ 4,5%, jadi aman).
  if (idxTotal > 0 && ok < idxTotal * 0.8) failedSources.push('idx');
}

// ---- Reksa dana (Pasardana, sudah berizin) --------------------------------
const PD = 'https://pasardana.id/api';
try {
  const cal = await getJson(`${PD}/FundSearchResult/GetLastBusinessCalendar?date=${today()}`, {}, 5);
  const d = new Date(cal);
  const date = `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`;
  const rows = await getJson(`${PD}/FundSearchResult/GetAll?Date=${encodeURIComponent(date)}&pageBegin=1&pageLength=5000&sortField=Name&sortOrder=ASC`, {}, 5, 90000);
  let n = 0;
  for (const r of rows) {
    const id = r.IsinCode || (r.Id ? `PD${r.Id}` : null);
    if (!id || !valid(r.NetAssetValue)) continue;
    put(`FUND:${id}`, r.NetAssetValue, r.Currency === 1 ? 'USD' : 'IDR', (r.LastUpdate || '').slice(0, 10) || today(), r.Name);
    n++;
  }
  if (n < 300) throw new Error(`only ${n} rows`);
  report.funds = `ok (${n})`;
} catch (e) { report.funds = `failed: ${e.message}`; failedSources.push('funds'); }

// ---- Yahoo helper (US stocks, fallbacks) ----------------------------------
async function yahoo(symbol) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`, {}, 2);
  const m = j.chart?.result?.[0]?.meta;
  if (!m || !valid(m.regularMarketPrice)) return null;
  const t = m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString().slice(0, 10) : today();
  const name = (m.longName || m.shortName || '').toString().trim() || undefined;
  return { price: m.regularMarketPrice, currency: m.currency, date: t, name };
}

// ---- US stocks -------------------------------------------------------------
{
  let ok = 0, fail = 0;
  for (const sym of SYMBOLS.us || []) {
    try {
      const q = await yahoo(sym);
      if (q) { put(`US:${sym.toUpperCase()}`, q.price, q.currency || 'USD', q.date, q.name); ok++; } else fail++;
    } catch { fail++; }
    await sleep(350);
  }
  report.us = `ok ${ok}, failed ${fail}`;
  if ((SYMBOLS.us?.length || 0) > 0 && ok < SYMBOLS.us.length * 0.8) failedSources.push('us');
}

// ---- Crypto (CoinGecko, USD) ----------------------------------------------
try {
  const ids = Object.values(SYMBOLS.crypto || {});
  const rows = await getJson(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids.join(',')}&per_page=250&page=1`);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  let n = 0;
  for (const [sym, id] of Object.entries(SYMBOLS.crypto || {})) {
    const r = byId[id];
    if (r && valid(r.current_price)) { put(`CRYPTO:${sym.toUpperCase()}`, r.current_price, 'USD', today(), r.name); n++; }
  }
  if (!n) throw new Error('no prices');
  report.crypto = `ok (${n})`;
} catch (e) { report.crypto = `failed: ${e.message}`; failedSources.push('crypto'); }

// ---- Gold spot (indicative, per gram) ------------------------------------
try {
  let usdOz = null;
  try { usdOz = (await getJson('https://api.gold-api.com/price/XAU')).price; } catch { /* fallback */ }
  if (!valid(usdOz)) usdOz = (await yahoo('GC=F'))?.price;
  if (!valid(usdOz)) throw new Error('no spot');
  put('GOLD:XAU', usdOz / OZ_GRAMS, 'USD', today(), 'Emas spot dunia per gram (XAU)');          // USD per gram
  if (valid(usdIdr)) put('GOLD:XAU_IDR', (usdOz / OZ_GRAMS) * usdIdr, 'IDR', today(), 'Emas spot dunia per gram (XAU, Rupiah)'); // IDR per gram
  report.gold = 'ok';
} catch (e) { report.gold = `failed: ${e.message}`; failedSources.push('gold'); }

// ---- Merge with previous: carry over failures, guard against spikes -------
const assets = {};
const nowMs = Date.now();
const MAX_CARRY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
let carried = 0, held = 0, pruned = 0;
for (const [key, old] of Object.entries(previous.assets || {})) {
  if (!next[key]) {
    const oldMs = old?.d ? Date.parse(old.d) : NaN;
    if (Number.isFinite(oldMs) && (nowMs - oldMs) > MAX_CARRY_AGE_MS) {
      pruned++;
      continue;
    }
    assets[key] = old;
    carried++;
  }
}
for (const [key, cur] of Object.entries(next)) {
  const old = previous.assets?.[key];
  if (old && valid(old.p)) {
    const ratio = cur.p / old.p;
    if (ratio > 1.5 || ratio < 0.5) {
      // Suspicious jump: keep the old price until the new level repeats within 15%
      // (a real split or crash stays near the new level; a bad tick reverts).
      const confirmed = old.x && Math.abs(cur.p - old.x) / old.x < 0.15;
      if (!confirmed) { assets[key] = { ...old, x: cur.p }; held++; continue; }
    }
  }
  // Pertahankan nama lama bila sumber kali ini tidak memberi nama.
  assets[key] = !cur.n && old?.n ? { ...cur, n: old.n } : cur;
}

const fxOut = valid(usdIdr) ? { USD: usdIdr } : {};
// Tulis file hanya bila harga/kurs benar-benar berubah, supaya tidak ada commit kosong 4x sehari
// (generatedAt = waktu data terakhir berubah).
const unchanged = JSON.stringify({ fx: previous.fx ?? {}, assets: previous.assets ?? {} }) === JSON.stringify({ fx: fxOut, assets });
const out = {
  schema: 1,
  generatedAt: unchanged && previous.generatedAt ? previous.generatedAt : new Date().toISOString(),
  fx: fxOut,
  assets,
};
await mkdir(dirname(OUT), { recursive: true });
if (!unchanged || !previous.generatedAt) await writeFile(OUT, JSON.stringify(out));
report.write = unchanged ? 'skipped (no change)' : 'written';
const summary = { ...report, total: Object.keys(assets).length, carried, held, pruned, failedSources };
console.log(JSON.stringify(summary, null, 2));

if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = [
    '### Uangii Market Prices Update',
    '',
    '| Source | Status |',
    '|---|---|',
    ...Object.entries(report).map(([k, v]) => `| ${k} | ${v} |`),
    '',
    `- **Total assets:** ${summary.total}`,
    `- **Carried over:** ${carried} (pruned >30d: ${pruned})`,
    `- **Held (spike/split guard):** ${held}`,
    `- **Degraded sources:** ${failedSources.length ? failedSources.join(', ') : 'none'}`,
    '',
  ];
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}
if (process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, `degraded=${failedSources.length > 0}\nfailed_sources=${failedSources.join(',')}\n`);
}
if (Object.keys(next).length === 0) { console.error('No source returned data'); process.exit(1); }
