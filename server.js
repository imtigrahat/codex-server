'use strict';
/**
 * Codex Server — standalone, Render-ready.
 * Watches the Kazi Arpa Telegram channel (public page, no login),
 * paper-trades its signals on a virtual $50 balance, and serves a
 * live-chart dashboard. No paid services, no API keys.
 *
 * Price feeds:
 *   1. Dukascopy public tick feed (.bi5, LZMA) — real market ticks.
 *   2. Yahoo Finance chart API — fallback (FX 1m is close-only/flat).
 *
 * Paper trading: $1 base stake, martingale chain per pair, payout 0.92.
 * Settles against the real entry-minute candle (or the channel's own
 * result post when it arrives first).
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const LZMA = require('lzma');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const JOURNAL_FILE = path.join(DATA_DIR, 'journal.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PAYOUT = 0.92;          // Quotex OTC payout used for paper wins (~89-94% observed)
const BASE_STAKE = 1;         // $1 first entry
const START_BALANCE = 50;     // virtual $50

const SYMBOLS = {
  XAUUSD: { duk: 'XAUUSD', yahoo: 'GC=F',     digits: 2, label: 'Gold' },
  EURUSD: { duk: 'EURUSD', yahoo: 'EURUSD=X', digits: 5, label: 'Euro / US Dollar' },
  GBPUSD: { duk: 'GBPUSD', yahoo: 'GBPUSD=X', digits: 5, label: 'Pound / US Dollar' },
  CADCHF: { duk: 'CADCHF', yahoo: 'CADCHF=X', digits: 5, label: 'Can. Dollar / Franc' },
  NZDJPY: { duk: 'NZDJPY', yahoo: 'NZDJPY=X', digits: 3, label: 'NZ Dollar / Yen' },
  EURGBP: { duk: 'EURGBP', yahoo: 'EURGBP=X', digits: 5, label: 'Euro / Pound' },
  GBPCHF: { duk: 'GBPCHF', yahoo: 'GBPCHF=X', digits: 5, label: 'Pound / Franc' },
  AUDCHF: { duk: 'AUDCHF', yahoo: 'AUDCHF=X', digits: 5, label: 'Aussie / Franc' },
  USDARS: { duk: null,     yahoo: 'USDARS=X', digits: 3, label: 'US Dollar / Peso' },
};
const SYMBOL_LIST = Object.keys(SYMBOLS);

// ---------------------------------------------------------------- state
let state = {
  balance: START_BALANCE,
  wins: 0,
  losses: 0,
  trades: [],          // settled trades (newest last)
  openTrades: [],      // awaiting settlement
  chains: {},          // pair -> { gale, nextStake }
  signalsToday: 0,
  startedAt: new Date().toISOString(),
};
let journal = [];       // every event, newest last (cap 1000)
let signals = [];       // parsed channel messages, newest last (cap 100)
let lastSignalPoll = null;
let lastSignalPollOk = false;

function loadPersisted() {
  try {
    if (fs.existsSync(STATE_FILE)) state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
    if (fs.existsSync(JOURNAL_FILE)) journal = JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'));
  } catch (e) { console.error('[state] load failed:', e.message); }
}
function persist() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    fs.writeFileSync(JOURNAL_FILE, JSON.stringify(journal.slice(-1000), null, 2));
  } catch (e) { console.error('[state] save failed:', e.message); }
}
loadPersisted();

function logEvent(type, data) {
  const ev = Object.assign({ time: new Date().toISOString(), type }, data);
  journal.push(ev);
  if (journal.length > 1000) journal = journal.slice(-1000);
  persist();
  return ev;
}

// ---------------------------------------------------------------- time helpers
function dhakaParts(date) {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const g = (t) => parseInt(p.find((x) => x.type === t).value, 10);
  return { y: g('year'), mo: g('month'), d: g('day'), h: g('hour'), mi: g('minute') };
}
function dhakaTime(date) {
  const p = dhakaParts(date);
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
}
function dhakaDateTime(date) {
  const p = dhakaParts(date);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')} ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
}
// "19:04" (or "19:04:00") on the Dhaka date of `anchor` -> UTC ms of that minute
function dhakaEntryMs(hhmm, anchor) {
  const m = String(hhmm).match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const p = dhakaParts(anchor);
  // Dhaka = UTC+6, so UTC hour = Dhaka hour - 6 (Date.UTC handles overflow)
  return Date.UTC(p.y, p.mo - 1, p.d, parseInt(m[1], 10) - 6, parseInt(m[2], 10), 0, 0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fetch helper
async function fetchText(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/json,*/*', 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.text();
  } finally { clearTimeout(t); }
}
async function fetchBuffer(url, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return Buffer.from(await res.arrayBuffer());
  } finally { clearTimeout(t); }
}

// ---------------------------------------------------------------- Dukascopy
// .bi5 = LZMA-Alone stream. Tick record = 20 bytes big-endian:
//   u32 time ms offset in hour | i32 ask | i32 bid | f32 askVol | f32 bidVol
// ask/bid are price * 10^digits. Candles use mid price (ask+bid)/2.
const hourCache = new Map();      // key "SYM|yyyy-mm-dd-hh" -> { at, candlesByMinute }
const HOUR_CACHE_TTL = 15 * 60 * 1000;
let dukaCooldownUntil = 0;
let dukaLastCall = 0;

function lzmaDecompress(buf) {
  return new Promise((resolve, reject) => {
    // LZMA-JS: callback gets (result, error); error 0 = ok.
    // result may be a binary string, a Uint8Array, or a plain Array of bytes.
    LZMA.decompress(new Uint8Array(buf), (result, error) => {
      if (error) return reject(new Error('lzma: ' + error));
      try {
        if (typeof result === 'string') {
          const out = Buffer.alloc(result.length);
          for (let i = 0; i < result.length; i++) out[i] = result.charCodeAt(i) & 0xff;
          resolve(out);
        } else if (result instanceof Uint8Array || Array.isArray(result)) {
          resolve(Buffer.from(result));
        } else {
          reject(new Error('lzma: unexpected result type ' + typeof result));
        }
      } catch (e) { reject(e); }
    });
  });
}

async function dukaHourTicks(symbol, utcDate, deadline) {
  const y = utcDate.getUTCFullYear();
  const mo = utcDate.getUTCMonth(); // 0-indexed — Dukascopy wants MM-1
  const d = utcDate.getUTCDate();
  const h = utcDate.getUTCHours();
  const key = `${symbol}|${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}-${String(h).padStart(2, '0')}`;
  const cached = hourCache.get(key);
  if (cached && Date.now() - cached.at < HOUR_CACHE_TTL) return cached.ticks;
  if (Date.now() < dukaCooldownUntil) throw new Error('dukascopy cooling down after 429/block');

  // Serial + spaced: Dukascopy rate-limits hard per IP (429 then connection drops).
  const gap = Date.now() - dukaLastCall;
  if (gap < 1500) await sleep(1500 - gap);
  dukaLastCall = Date.now();

  const url = `https://datafeed.dukascopy.com/datafeed/${symbol}/${y}/${String(mo).padStart(2, '0')}/${String(d).padStart(2, '0')}/${String(h).padStart(2, '0')}h_ticks.bi5`;
  let buf;
  let lastErr = null;
  // Dukascopy drops connections under load — retry transient network errors only.
  // Tight 10s timeout: a hung socket must not stall the dashboard for 25s.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (deadline && Date.now() > deadline) throw new Error('dukascopy time budget exceeded');
    try {
      buf = await fetchBuffer(url, 10000);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      if (e.status === 404) { // no ticks this hour (e.g. weekend) — not an error
        hourCache.set(key, { at: Date.now(), ticks: [] });
        return [];
      }
      if (e.status === 429) break; // rate-limited: do not hammer, fall through to cooldown
      if (attempt < 1) await sleep(1500); // transient network error: one retry
    }
  }
  if (lastErr) {
    if (lastErr.status === 429 || !lastErr.status) dukaCooldownUntil = Date.now() + 90 * 1000;
    throw lastErr;
  }
  const dec = await lzmaDecompress(buf);
  const digits = SYMBOLS[symbol] ? SYMBOLS[symbol].digits : 5;
  const scale = Math.pow(10, digits);
  const ticks = [];
  for (let i = 0; i + 20 <= dec.length; i += 20) {
    const ms = dec.readUInt32BE(i);
    const ask = dec.readInt32BE(i + 4) / scale;
    const bid = dec.readInt32BE(i + 8) / scale;
    ticks.push({ ms, mid: (ask + bid) / 2 });
  }
  hourCache.set(key, { at: Date.now(), ticks });
  return ticks;
}

function ticksToCandles(ticks, hourStartMs) {
  const byMin = new Map();
  for (const t of ticks) {
    const m = Math.floor(t.ms / 60000);
    const b = byMin.get(m) || { o: t.mid, h: t.mid, l: t.mid, c: t.mid, n: 0 };
    if (t.mid > b.h) b.h = t.mid;
    if (t.mid < b.l) b.l = t.mid;
    b.c = t.mid;
    b.n++;
    byMin.set(m, b);
  }
  return [...byMin.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([m, b]) => ({ t: hourStartMs + m * 60000, o: +b.o.toFixed(5), h: +b.h.toFixed(5), l: +b.l.toFixed(5), c: +b.c.toFixed(5), n: b.n }));
}

async function dukaCandles(symbol, minutesBack, deadline) {
  const cfg = SYMBOLS[symbol];
  if (!cfg || !cfg.duk) throw new Error(`no Dukascopy feed for ${symbol}`);
  const now = Date.now();
  const from = now - minutesBack * 60000;
  const hours = [];
  const startHour = Math.floor(from / 3600000) * 3600000;
  for (let h = startHour; h <= now; h += 3600000) hours.push(h);
  let all = [];
  for (const h of hours) {
    const ticks = await dukaHourTicks(cfg.duk, new Date(h), deadline);
    all = all.concat(ticksToCandles(ticks, h).filter((c) => c.t >= from));
  }
  all.sort((a, b) => a.t - b.t);
  return all;
}

// FX trades Sun 22:00 UTC -> Fri 22:00 UTC. Outside that, no ticks exist.
function isMarketHour(ms) {
  const d = new Date(ms);
  const day = d.getUTCDay(); // 0 Sun .. 6 Sat
  const h = d.getUTCHours();
  if (day === 6) return false;
  if (day === 0 && h < 22) return false;
  if (day === 5 && h >= 22) return false;
  return true;
}

// Walk back newest-first (skipping closed-market hours without fetching)
// until `want` candles are found or `maxFiles` hour-files were fetched.
async function dukaCandlesBack(symbol, minutesBack, maxFiles, want, deadline) {
  const cfg = SYMBOLS[symbol];
  if (!cfg || !cfg.duk) throw new Error(`no Dukascopy feed for ${symbol}`);
  const now = Date.now();
  const from = now - minutesBack * 60000;
  let all = [];
  let fetched = 0;
  for (let h = Math.floor(now / 3600000) * 3600000; h >= Math.floor(from / 3600000) * 3600000; h -= 3600000) {
    if (all.length >= want || fetched >= maxFiles) break;
    if (!isMarketHour(h)) continue;
    const ticks = await dukaHourTicks(cfg.duk, new Date(h), deadline);
    fetched++;
    all = all.concat(ticksToCandles(ticks, h).filter((c) => c.t >= from));
  }
  all.sort((a, b) => a.t - b.t);
  return all;
}

// ---------------------------------------------------------------- Yahoo fallback
const yahooCache = new Map(); // symbol -> { at, candles }
async function yahooCandles(symbol) {
  const cfg = SYMBOLS[symbol];
  if (!cfg) throw new Error(`unknown symbol ${symbol}`);
  const cached = yahooCache.get(symbol);
  if (cached && Date.now() - cached.at < 60 * 1000) return cached.candles;
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cfg.yahoo)}?range=7d&interval=1m`;
  const text = await fetchText(url, 20000);
  const j = JSON.parse(text);
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error('yahoo: no data for ' + cfg.yahoo);
  const q = r.indicators.quote[0];
  const candles = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if (c == null) continue;
    candles.push({
      t: r.timestamp[i] * 1000,
      o: o == null ? c : +o.toFixed(5),
      h: h == null ? c : +h.toFixed(5),
      l: l == null ? c : +l.toFixed(5),
      c: +c.toFixed(5),
      n: 0,
    });
  }
  candles.sort((a, b) => a.t - b.t);
  yahooCache.set(symbol, { at: Date.now(), candles });
  return candles;
}

// ---------------------------------------------------------------- candles API
// Walk back 4h -> 12h -> 1d -> 3d -> 7d until the last session's candles found
// (weekends: market closed, so the 4h window is empty).
const candleCache = new Map(); // symbol -> { at, payload }
async function getCandles(symbol, minutes = 240) {
  const cacheKey = `${symbol}|${minutes}`;
  const cached = candleCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 30 * 1000) return cached.payload;
  const now = Date.now();
  let candles = [];
  let source = 'none';
  let error = null;
  // Dukascopy gets a 12s total time budget per request — if it stalls or is
  // rate-limited, fall through to Yahoo fast instead of hanging the dashboard.
  const dukaDeadline = Date.now() + 12000;
  // 1) Dukascopy, last 4h window (fast, real ticks)
  try {
    candles = await dukaCandles(symbol, Math.min(minutes, 240), dukaDeadline);
    if (candles.length) source = 'dukascopy';
  } catch (e) { error = 'dukascopy: ' + e.message; }
  // 2) Dukascopy walk-back (weekends / closed market) — newest-first, market hours only
  if (!candles.length) {
    try {
      candles = await dukaCandlesBack(symbol, 7 * 24 * 60, 12, 150, dukaDeadline);
      if (candles.length) source = 'dukascopy';
    } catch (e) { error = (error ? error + '; ' : '') + 'dukascopy-walkback: ' + e.message; }
  }
  // 3) Yahoo 7d fallback (also the walk-back for closed markets)
  if (!candles.length) {
    try {
      const all = await yahooCandles(symbol);
      candles = all.slice(-Math.max(minutes, 240));
      if (candles.length) source = 'yahoo';
    } catch (e) { error = (error ? error + '; ' : '') + 'yahoo: ' + e.message; }
  }
  const last = candles[candles.length - 1];
  const flat = candles.length > 10 &&
    candles.filter((c) => c.o === c.h && c.h === c.l && c.l === c.c).length / candles.length > 0.9;
  const payload = {
    symbol,
    source,
    marketOpen: !!last && (now - last.t) < 20 * 60 * 1000,
    lastCandleDhaka: last ? dhakaDateTime(new Date(last.t)) : null,
    flat,
    candles,
    error: candles.length ? null : (error || 'no candles from any feed'),
  };
  candleCache.set(cacheKey, { at: Date.now(), payload });
  return payload;
}

// ---------------------------------------------------------------- Telegram
// Public preview page — no login, no token. Messages use mathematical
// Unicode (bold/italic letters + digits), so NFKC-normalize first.
const TG_URL = 'https://t.me/s/KaziArpaTrades';
const KNOWN_PAIRS = ['EURUSD', 'GBPUSD', 'AUDCHF', 'CADCHF', 'NZDJPY', 'EURGBP', 'GBPCHF', 'USDARS'];
const normText = (s) => (s || '').normalize('NFKC');

function parseTgPage(html) {
  const out = [];
  // Each message: <div class="tgme_widget_message" ... data-post="KaziArpaTrades/123">
  //   <time datetime="2026-11-28T13:03:16+00:00">…</time>
  //   <div class="tgme_widget_message_text js-message_text" …>…</div>
  const re = /data-post="KaziArpaTrades\/(\d+)"[\s\S]*?<time datetime="([^"]+)"[\s\S]*?<div class="tgme_widget_message_text js-message_text"[^>]*>([\s\S]*?)<\/div>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[3]
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    out.push({ postId: m[1], msgTime: m[2], text: normText(raw).trim() });
  }
  return out;
}

function findPair(text) {
  const m = text.toUpperCase().match(/\b(EURUSD|GBPUSD|AUDCHF|CADCHF|NZDJPY|EURGBP|GBPCHF|USDARS)(?:-OTC)?Q?\b/);
  return m ? m[1] : null;
}
function findDirection(text) {
  const u = text.toUpperCase();
  if (/\bCALL\b|\bBUY\b/.test(u)) return 'CALL';
  if (/\bPUT\b|\bSELL\b/.test(u)) return 'PUT';
  return null;
}

function classifyMessage(msg) {
  const t = msg.text;
  const u = t.toUpperCase();
  const pair = findPair(t);
  const direction = findDirection(t);
  const base = { id: `tg-${msg.postId}`, postId: msg.postId, msgTime: msg.msgTime, pair, direction, raw: t };

  if (u.includes('PARTIAL RESULT')) {
    const rows = [];
    const rowRe = /([A-Z]{6})(?:-OTC)?Q?\s*-\s*(BUY|SELL)\s*(✅¹|✅|❎|⚖️)/g;
    let rm;
    while ((rm = rowRe.exec(t)) !== null) {
      rows.push({ pair: rm[1], direction: rm[2] === 'BUY' ? 'CALL' : 'PUT', mark: rm[3], win: rm[3].startsWith('✅') });
    }
    const tally = t.match(/TOTAL RATE:\s*(\d+)\s*[x×]\s*(\d+)/i);
    const gale = [...t.matchAll(/GALE\s*(\d)\s*[→\->]+\s*(\d+)\s*x\s*(\d+)/gi)].map((g) => ({ level: +g[1], w: +g[2], l: +g[3] }));
    return Object.assign(base, { kind: 'partial', rows, tally: tally ? { w: +tally[1], l: +tally[2] } : null, gale, platform: /HFM/i.test(t) ? 'HFM MetaTrader 4' : null });
  }
  if (u.includes('POSSIBLE ENTRY') && u.includes('AVOID')) {
    return Object.assign(base, { kind: 'avoid' });
  }
  if (u.includes('POSSIBLE ENTRY')) {
    return Object.assign(base, { kind: 'possible' });
  }
  if (u.includes('RESULT') && u.includes('====')) {
    const timeM = t.match(/(\d{1,2}:\d{2})/);
    const winM = t.match(/WIN:\s*(\d+)\s*\|\s*LOSS:\s*(\d+)/i);
    const mtg = (t.match(/MTG\s*WIN\s*[¹1]*/i) ? 'MTG WIN' : null)
      || (t.match(/MTG\s*LOSS/i) ? 'MTG LOSS' : null);
    const sure = /SURESHOT/i.test(t);
    return Object.assign(base, {
      kind: 'result',
      entryTime: timeM ? timeM[1] : null,
      tally: winM ? { w: +winM[1], l: +winM[2] } : null,
      mtg, sure,
    });
  }
  if (u.includes('SIGNAL') && pair && direction) {
    const timeM = t.match(/TIME[^0-9]*(\d{1,2}:\d{2}(?::\d{2})?)/i) || t.match(/(\d{1,2}:\d{2}:\d{2})/);
    const priceM = t.match(/PRICE[^0-9]*(\d+\.\d+)/i);
    return Object.assign(base, {
      kind: 'signal',
      entryTime: timeM ? timeM[1].slice(0, 5) : null,
      price: priceM ? parseFloat(priceM[1]) : null,
      expiry: /M1/i.test(t) ? 'M1' : null,
    });
  }
  return Object.assign(base, { kind: 'other' });
}

let tgPollInFlight = false;
// postIds already turned into journal events (rebuilt from the journal file,
// so a restart never re-logs the same channel messages as fresh).
const processedPosts = new Set(journal.filter((e) => e.postId).map((e) => String(e.postId)));
async function pollTelegram() {
  if (tgPollInFlight) return;
  tgPollInFlight = true;
  try {
    const html = await fetchText(TG_URL, 20000);
    const msgs = parseTgPage(html).map(classifyMessage);
    const seen = new Set(signals.map((s) => s.id));
    const fresh = msgs.filter((s) => !seen.has(s.id));
    if (fresh.length) {
      signals = msgs.slice(-100);
      state.signalsToday = signals.filter((s) => s.kind === 'signal').length;
      for (const s of fresh) {
        if (s.postId && processedPosts.has(String(s.postId))) continue;
        if (s.postId) processedPosts.add(String(s.postId));
        if (s.kind === 'signal') {
          logEvent('signal', { pair: s.pair, direction: s.direction, entryTime: s.entryTime, price: s.price, postId: s.postId });
          onNewSignal(s);
        } else if (s.kind === 'result') {
          logEvent('channel_result', { pair: s.pair, entryTime: s.entryTime, tally: s.tally, mtg: s.mtg, sure: s.sure, postId: s.postId });
          onChannelResult(s);
        } else if (s.kind === 'avoid') {
          logEvent('avoid', { pair: s.pair, direction: s.direction, postId: s.postId });
        } else if (s.kind === 'partial') {
          logEvent('partial', { tally: s.tally, rows: s.rows.length, postId: s.postId });
        }
      }
      persist();
    }
    lastSignalPoll = new Date().toISOString();
    lastSignalPollOk = true;
  } catch (e) {
    lastSignalPoll = new Date().toISOString();
    lastSignalPollOk = false;
    console.error('[telegram] poll failed:', e.message);
  } finally { tgPollInFlight = false; }
}

// ---------------------------------------------------------------- paper trading
function chainFor(pair) {
  if (!state.chains[pair]) state.chains[pair] = { gale: 0, nextStake: BASE_STAKE };
  return state.chains[pair];
}

function onNewSignal(sig) {
  if (!sig.pair || !sig.direction || !sig.entryTime) return;
  const entryMs = dhakaEntryMs(sig.entryTime, new Date(sig.msgTime));
  if (!entryMs) return;
  const now = Date.now();
  // Trade only if entry is imminent (<= 120s away) or just passed (<= 30s late).
  // Signals normally arrive ~1 min before entry; anything older is a miss.
  if (entryMs - now > 120000) {
    // Future signal — queue it; the settle loop picks it up at entry time.
    if (!state.openTrades.some((t) => t.signalId === sig.id)) {
      state.openTrades.push({ signalId: sig.id, pair: sig.pair, direction: sig.direction, entryTime: sig.entryTime, entryMs, price: sig.price, stake: null, status: 'queued' });
      persist();
    }
    return;
  }
  if (now - entryMs > 30000) {
    logEvent('miss', { pair: sig.pair, direction: sig.direction, entryTime: sig.entryTime, reason: 'entry window already passed' });
    return;
  }
  placeTrade(sig, entryMs);
}

function placeTrade(sig, entryMs) {
  const chain = chainFor(sig.pair);
  const stake = chain.nextStake;
  if (stake > state.balance) {
    logEvent('miss', { pair: sig.pair, direction: sig.direction, entryTime: sig.entryTime, reason: `martingale stake $${stake} exceeds balance $${state.balance.toFixed(2)}` });
    chain.gale = 0; chain.nextStake = BASE_STAKE;
    return;
  }
  state.balance = +(state.balance - stake).toFixed(2);
  const trade = {
    id: `tr-${Date.now()}-${sig.pair}`,
    signalId: sig.id, pair: sig.pair, direction: sig.direction,
    entryTime: sig.entryTime, entryMs, price: sig.price,
    stake, status: 'open', placedAt: new Date().toISOString(),
  };
  state.openTrades.push(trade);
  logEvent('trade_placed', { pair: trade.pair, direction: trade.direction, entryTime: trade.entryTime, stake, balance: state.balance });
  persist();
}

async function settleTrade(trade, channelOutcome) {
  // Prefer the channel's own result post when it matches pair+entry time.
  let outcome = channelOutcome || null;
  let settlePrice = null;
  if (!outcome) {
    try {
      const { candles } = await getCandles(trade.pair, 240);
      const c = candles.find((x) => x.t === trade.entryMs);
      if (c) {
        settlePrice = c.c;
        const ref = trade.price != null ? trade.price : c.o;
        outcome = trade.direction === 'CALL' ? (c.c > ref ? 'WIN' : 'LOSS') : (c.c < ref ? 'WIN' : 'LOSS');
        if (c.c === ref) outcome = 'DRAW';
      }
    } catch (e) { console.error('[settle] candle fetch failed:', e.message); }
  }
  if (!outcome) return false; // keep open, retry next cycle
  const chain = chainFor(trade.pair);
  trade.status = outcome;
  trade.settledAt = new Date().toISOString();
  trade.settlePrice = settlePrice;
  if (outcome === 'WIN') {
    state.balance = +(state.balance + trade.stake * (1 + PAYOUT)).toFixed(2);
    state.wins++;
    chain.gale = 0; chain.nextStake = BASE_STAKE;
  } else if (outcome === 'LOSS') {
    state.losses++;
    chain.gale++;
    chain.nextStake = BASE_STAKE * Math.pow(2, chain.gale);
  }
  state.trades.push(trade);
  state.openTrades = state.openTrades.filter((t) => t.id !== trade.id);
  logEvent(outcome === 'WIN' ? 'trade_win' : outcome === 'LOSS' ? 'trade_loss' : 'trade_draw',
    { pair: trade.pair, direction: trade.direction, entryTime: trade.entryTime, stake: trade.stake, balance: state.balance, settlePrice });
  persist();
  return true;
}

function onChannelResult(res) {
  if (!res.pair || !res.entryTime) return;
  const open = state.openTrades.find((t) => t.pair === res.pair && t.entryTime === res.entryTime && t.status === 'open');
  if (!open) return;
  // RESULT post implies the trade resolved; SURESHOT/MTG WIN => WIN, else use tally movement.
  const outcome = res.sure || res.mtg === 'MTG WIN' ? 'WIN' : (res.mtg === 'MTG LOSS' ? 'LOSS' : null);
  if (outcome) settleTrade(open, outcome);
}

async function settleLoop() {
  const now = Date.now();
  for (const t of [...state.openTrades]) {
    if (t.status === 'queued' && t.entryMs - now <= 120000 && now - t.entryMs <= 30000) {
      // entry window reached for a queued signal
      const sig = signals.find((s) => s.id === t.signalId);
      state.openTrades = state.openTrades.filter((x) => x.id !== t.id);
      if (sig) placeTrade(sig, t.entryMs);
      else logEvent('miss', { pair: t.pair, direction: t.direction, entryTime: t.entryTime, reason: 'signal no longer in feed' });
      continue;
    }
    if (t.status === 'open' && now > t.entryMs + 60000) {
      await settleTrade(t, null);
    }
    // Safety: a trade that cannot settle (no candle + no channel result,
    // e.g. weekend OTC signals with no FX candles) must not stay open forever.
    // After 15 min, refund the stake and mark it expired.
    if (t.status === 'open' && now > t.entryMs + 15 * 60000) {
      state.balance = +(state.balance + t.stake).toFixed(2);
      t.status = 'expired';
      t.settledAt = new Date().toISOString();
      state.trades.push(t);
      state.openTrades = state.openTrades.filter((x) => x.id !== t.id);
      logEvent('trade_expired', { pair: t.pair, direction: t.direction, entryTime: t.entryTime, stake: t.stake, balance: state.balance, reason: 'no candle and no channel result within 15 min — stake refunded' });
      persist();
    }
    if (t.status === 'queued' && now - t.entryMs > 120000) {
      state.openTrades = state.openTrades.filter((x) => x.id !== t.id);
      logEvent('miss', { pair: t.pair, direction: t.direction, entryTime: t.entryTime, reason: 'entry window passed while queued' });
    }
  }
  persist();
}

// ---------------------------------------------------------------- express
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.get('/api/candles', async (req, res) => {
  const symbol = String(req.query.symbol || 'XAUUSD').toUpperCase();
  if (!SYMBOLS[symbol]) return res.status(400).json({ error: `unknown symbol ${symbol}`, symbols: SYMBOL_LIST });
  const minutes = Math.max(60, Math.min(10080, parseInt(req.query.minutes, 10) || 240));
  try {
    const payload = await getCandles(symbol, minutes);
    res.json(payload);
  } catch (e) {
    res.status(502).json({ symbol, source: 'none', marketOpen: false, candles: [], error: e.message });
  }
});

app.get('/api/signals', (req, res) => {
  res.json({ updatedAt: lastSignalPoll, ok: lastSignalPollOk, count: signals.length, signals: signals.slice(-50).reverse() });
});

app.get('/api/account', (req, res) => {
  const total = state.wins + state.losses;
  res.json({
    balance: state.balance,
    wins: state.wins,
    losses: state.losses,
    winRate: total ? Math.round((state.wins / total) * 100) : null,
    trades: state.trades.length,
    openTrades: state.openTrades.length,
    signalsToday: state.signalsToday,
    chains: state.chains,
    startedAt: state.startedAt,
  });
});

app.get('/api/journal', (req, res) => {
  res.json({ count: journal.length, events: journal.slice(-200).reverse() });
});

app.post('/api/reset', (req, res) => {
  state = { balance: START_BALANCE, wins: 0, losses: 0, trades: [], openTrades: [], chains: {}, signalsToday: state.signalsToday, startedAt: state.startedAt };
  logEvent('reset', { balance: START_BALANCE });
  res.json({ ok: true, balance: state.balance });
});

// ---------------------------------------------------------------- start
const server = app.listen(PORT, () => {
  console.log(`[codex-server] listening on :${PORT} — ${new Date().toISOString()}`);
  pollTelegram();
  setInterval(pollTelegram, 30000);
  setInterval(() => { settleLoop().catch((e) => console.error('[settle]', e.message)); }, 10000);
});
server.on('error', (e) => { console.error('[server] listen error:', e.message); process.exit(1); });

module.exports = { app, getCandles, dukaCandles, dukaCandlesBack, dukaHourTicks, ticksToCandles, lzmaDecompress, parseTgPage, classifyMessage, onNewSignal, placeTrade, settleTrade, getState: () => state, getJournal: () => journal };
