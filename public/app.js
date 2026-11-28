'use strict';
/* Codex Server dashboard — hand-rolled canvas chart. No TradingView anywhere. */
const PAIRS = ['XAUUSD', 'EURUSD', 'GBPUSD', 'CADCHF', 'NZDJPY', 'EURGBP', 'GBPCHF', 'AUDCHF', 'USDARS'];
const state = {
  view: 'signals',
  symbol: 'XAUUSD',
  tf: 1, // minutes per candle: 1, 30, 60
  candles: [],
  source: '',
  marketOpen: true,
  lastCandleDhaka: null,
  flat: false,
  loading: false,
  signals: [],
  account: null,
  journal: [],
  focus: null, // { pair, entryMs, outcome } — marker to draw
};

const $ = (s) => document.querySelector(s);
const fmtMoney = (n) => '$' + Number(n).toFixed(2);
const fmtDhaka = (ms) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(ms));

// --------------------------------------------------------------- tabs
document.querySelectorAll('nav.menu button').forEach((b) => {
  b.addEventListener('click', () => showView(b.dataset.view));
});
function showView(v) {
  state.view = v;
  document.querySelectorAll('nav.menu button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  if (v === 'chart') { resizeChart(); drawChart(); }
}

// --------------------------------------------------------------- data
async function jget(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ' -> HTTP ' + r.status);
  return r.json();
}

async function refreshAccount() {
  try {
    const a = await jget('/api/account');
    state.account = a;
    $('#st-balance').textContent = fmtMoney(a.balance);
    $('#st-wins').textContent = a.wins;
    $('#st-losses').textContent = a.losses;
    $('#st-winrate').textContent = a.winRate == null ? '—' : a.winRate + '%';
    $('#st-signals').textContent = a.signalsToday;
  } catch (e) { /* keep last values */ }
}

async function refreshSignals() {
  try {
    const d = await jget('/api/signals');
    state.signals = d.signals || [];
    $('#sig-updated').textContent = d.updatedAt ? '· updated ' + fmtDhaka(new Date(d.updatedAt).getTime()) + ' Dhaka' : '';
    renderFeed();
  } catch (e) { /* keep last */ }
}

async function refreshJournal() {
  try {
    const d = await jget('/api/journal');
    state.journal = d.events || [];
    renderJournal();
  } catch (e) { /* keep last */ }
}

function renderFeed() {
  const feed = $('#feed');
  const items = state.signals.filter((s) => s.kind !== 'other');
  if (!items.length) {
    feed.innerHTML = '<div class="empty">No signals yet — the server polls the channel every 30s.</div>';
    return;
  }
  feed.innerHTML = items.map((s) => {
    const cls = s.kind === 'avoid' ? ' avoid' : s.kind === 'result' ? ' result' : s.kind === 'partial' ? ' partial' : '';
    let mid = '';
    if (s.kind === 'signal') {
      mid = `<div class="meta">Entry ${s.entryTime || '?'} Dhaka · M1 · Price ${s.price != null ? s.price : '—'}</div>`
        + `<span class="tag">Tap to open chart</span>`;
    } else if (s.kind === 'possible') {
      mid = `<div class="meta">Waiting for confirmation</div><span class="tag">POSSIBLE ENTRY</span>`;
    } else if (s.kind === 'avoid') {
      mid = `<div class="meta">Do not take this entry</div><span class="tag avoidtag">AVOID</span>`;
    } else if (s.kind === 'result') {
      mid = `<div class="meta">${s.entryTime ? 'Entry ' + s.entryTime + ' Dhaka · ' : ''}${s.mtg || ''}${s.sure ? ' · SURESHOT' : ''}${s.tally ? ` · Win ${s.tally.w} | Loss ${s.tally.l}` : ''}</div>`;
    } else if (s.kind === 'partial') {
      mid = `<div class="meta">${s.rows ? s.rows.length + ' results' : ''}${s.tally ? ` · Total ${s.tally.w}x${s.tally.l}` : ''}${s.platform ? ' · ' + s.platform : ''}</div>`;
    }
    const dir = s.direction ? `<span class="dir ${s.direction === 'CALL' ? 'call' : 'put'}">${s.direction === 'CALL' ? '🟢 CALL' : '🔴 PUT'}</span>` : '';
    return `<div class="sig${cls}" data-id="${s.id}">
      <div class="row1"><span class="pair">${s.pair || '—'}</span>${dir}</div>${mid}</div>`;
  }).join('');
  feed.querySelectorAll('.sig[data-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const s = state.signals.find((x) => x.id === el.dataset.id);
      if (s && s.pair && s.kind === 'signal') openSignalChart(s);
    });
  });
}

function renderJournal() {
  const list = $('#journal-list');
  if (!state.journal.length) {
    list.innerHTML = '<div class="empty">Nothing logged yet.</div>';
    return;
  }
  list.innerHTML = state.journal.map((e) => {
    const cls = e.type === 'trade_win' ? ' win' : e.type === 'trade_loss' ? ' loss' : (e.type === 'trade_placed' ? ' trade' : '');
    const label = {
      signal: `SIGNAL ${e.pair || ''} ${e.direction || ''} @ ${e.entryTime || ''}`,
      trade_placed: `TRADE ${e.pair} ${e.direction} $${e.stake} @ ${e.entryTime}`,
      trade_win: `WIN ${e.pair} ${e.direction} $${e.stake} → ${fmtMoney(e.balance)}`,
      trade_loss: `LOSS ${e.pair} ${e.direction} $${e.stake} → ${fmtMoney(e.balance)}`,
      trade_draw: `DRAW ${e.pair} ${e.direction} $${e.stake}`,
      miss: `MISS ${e.pair || ''} ${e.direction || ''} @ ${e.entryTime || ''} — ${e.reason || ''}`,
      channel_result: `CHANNEL RESULT ${e.pair || ''} ${e.entryTime || ''} ${e.mtg || ''}${e.sure ? ' SURESHOT' : ''}`,
      avoid: `AVOID ${e.pair || ''} ${e.direction || ''}`,
      partial: `PARTIAL RESULT — ${e.rows || 0} rows${e.tally ? ` · ${e.tally.w}x${e.tally.l}` : ''}`,
      reset: 'Paper account reset',
    }[e.type] || e.type;
    return `<div class="je${cls}"><span>${label}</span><span class="t">${fmtDhaka(new Date(e.time).getTime())}</span></div>`;
  }).join('');
}

// --------------------------------------------------------------- chart
const canvas = $('#chart');
const ctx = canvas.getContext('2d');

function resizeChart() {
  const r = canvas.parentElement.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
}
window.addEventListener('resize', () => { if (state.view === 'chart') { resizeChart(); drawChart(); } });

function aggregate(candles, tfMin) {
  if (tfMin <= 1) return candles;
  const out = [];
  const bucket = tfMin * 60000;
  for (const c of candles) {
    const t = Math.floor(c.t / bucket) * bucket;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, c.h);
      last.l = Math.min(last.l, c.l);
      last.c = c.c;
    } else out.push({ t, o: c.o, h: c.h, l: c.l, c: c.c });
  }
  return out;
}

async function loadCandles() {
  const sym = state.symbol;
  state.loading = true;
  try {
    const d = await jget('/api/candles?symbol=' + sym + '&minutes=1440');
    if (sym !== state.symbol) return; // pair changed mid-fetch — drop stale data
    state.candles = d.candles || [];
    state.source = d.source || '';
    state.marketOpen = d.marketOpen;
    state.lastCandleDhaka = d.lastCandleDhaka;
    state.flat = d.flat;
    const badge = $('#live-badge');
    badge.classList.toggle('closed', !state.marketOpen);
    $('#live-label').textContent = state.marketOpen ? 'LIVE' : 'MARKET CLOSED — LAST SESSION ' + (state.lastCandleDhaka || '');
    $('#chart-src').textContent =
      (state.source ? 'Source: ' + state.source.toUpperCase() : 'Source: —')
      + (state.flat ? ' · line chart (1m closes only)' : '')
      + (state.candles.length ? ' · ' + state.candles.length + ' candles' : ' · no candles');
  } catch (e) {
    if (sym !== state.symbol) return;
    $('#chart-src').textContent = 'Chart feed error: ' + e.message;
  } finally {
    if (sym === state.symbol) state.loading = false;
    drawChart();
  }
}

function drawChart() {
  const W = canvas.width, H = canvas.height;
  const dpr = window.devicePixelRatio || 1;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#070b18';
  ctx.fillRect(0, 0, W, H);
  const data = aggregate(state.candles, state.tf).slice(-160);
  const padR = 64 * dpr, padB = 22 * dpr, padT = 10 * dpr, padL = 6 * dpr;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  ctx.font = `${11 * dpr}px sans-serif`;
  if (!data.length) {
    ctx.fillStyle = '#8b96c2';
    ctx.textAlign = 'center';
    ctx.fillText((state.loading || state.marketOpen) ? 'Loading candles…' : 'Market closed — no candles in this window', W / 2, H / 2);
    return;
  }
  let hi = -Infinity, lo = Infinity;
  for (const c of data) { hi = Math.max(hi, c.h); lo = Math.min(lo, c.l); }
  const pad = (hi - lo) * 0.06 || 0.0001;
  hi += pad; lo -= pad;
  const x = (i) => padL + (i + 0.5) * (plotW / data.length);
  const y = (p) => padT + (1 - (p - lo) / (hi - lo)) * plotH;
  // grid + price labels
  ctx.strokeStyle = 'rgba(139,150,194,.14)';
  ctx.fillStyle = '#8b96c2';
  ctx.lineWidth = 1;
  ctx.textAlign = 'left';
  for (let g = 0; g <= 4; g++) {
    const p = lo + ((hi - lo) * g) / 4;
    const yy = y(p);
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
    ctx.fillText(p.toFixed(5).replace(/0+$/, '').replace(/\.$/, '.0'), W - padR + 6 * dpr, yy + 4 * dpr);
  }
  // time labels
  ctx.textAlign = 'center';
  for (let i = 0; i < data.length; i += Math.ceil(data.length / 5)) {
    ctx.fillText(fmtDhaka(data[i].t), x(i), H - 6 * dpr);
  }
  // candles — flat feed (Yahoo FX 1m is close-only) draws as a line of closes
  if (state.flat) {
    ctx.strokeStyle = '#4d7cfe';
    ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    data.forEach((c, i) => { if (i === 0) ctx.moveTo(x(i), y(c.c)); else ctx.lineTo(x(i), y(c.c)); });
    ctx.stroke();
    ctx.lineTo(x(data.length - 1), padT + plotH);
    ctx.lineTo(x(0), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(77,124,254,.10)';
    ctx.fill();
    const lastC = data[data.length - 1];
    ctx.fillStyle = '#4d7cfe';
    ctx.beginPath(); ctx.arc(x(data.length - 1), y(lastC.c), 3.5 * dpr, 0, Math.PI * 2); ctx.fill();
  } else {
    const bw = Math.max(1.5 * dpr, (plotW / data.length) * 0.62);
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      const up = c.c >= c.o;
      ctx.strokeStyle = up ? '#22e584' : '#ff5470';
      ctx.fillStyle = up ? '#22e584' : '#ff5470';
      ctx.beginPath(); ctx.moveTo(x(i), y(c.h)); ctx.lineTo(x(i), y(c.l)); ctx.stroke();
      const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
      ctx.fillRect(x(i) - bw / 2, top, bw, Math.max(1.5 * dpr, bot - top));
    }
  }
  // last price line
  const last = data[data.length - 1];
  ctx.setLineDash([4 * dpr, 4 * dpr]);
  ctx.strokeStyle = last.c >= last.o ? '#22e584' : '#ff5470';
  ctx.beginPath(); ctx.moveTo(padL, y(last.c)); ctx.lineTo(W - padR, y(last.c)); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = ctx.strokeStyle;
  ctx.fillRect(W - padR, y(last.c) - 9 * dpr, padR - 4 * dpr, 18 * dpr);
  ctx.fillStyle = '#04060f';
  ctx.textAlign = 'left';
  ctx.fillText(last.c.toFixed(5).replace(/0+$/, '').replace(/\.$/, '.0'), W - padR + 6 * dpr, y(last.c) + 4 * dpr);
  // entry-candle marker (arrow + dot under the candle)
  if (state.focus) {
    const idx = data.findIndex((c) => Math.abs(c.t - state.focus.entryMs) < (state.tf * 60000) / 2 + 1);
    if (idx >= 0) {
      const c = data[idx];
      const cx = x(idx), cy = y(c.l) + 16 * dpr;
      const win = state.focus.outcome !== 'LOSS';
      ctx.fillStyle = win ? '#22e584' : '#ff5470';
      ctx.beginPath();
      ctx.moveTo(cx, cy - 8 * dpr); ctx.lineTo(cx - 6 * dpr, cy + 2 * dpr); ctx.lineTo(cx + 6 * dpr, cy + 2 * dpr);
      ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.arc(cx, cy + 9 * dpr, 3.5 * dpr, 0, Math.PI * 2); ctx.fill();
    }
  }
}

function openSignalChart(sig) {
  state.symbol = sig.pair;
  $('#pair-select').value = sig.pair;
  const anchor = sig.msgTime ? new Date(sig.msgTime) : new Date();
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(anchor);
  const g = (t) => parseInt(parts.find((x) => x.type === t).value, 10);
  const m = String(sig.entryTime || '00:00').match(/^(\d{1,2}):(\d{2})/);
  const entryMs = m ? Date.UTC(g('year'), g('month') - 1, g('day'), parseInt(m[1], 10) - 6, parseInt(m[2], 10)) : null;
  state.focus = entryMs ? { pair: sig.pair, entryMs, outcome: null } : null;
  state.candles = []; state.loading = true;
  showView('chart');
  loadCandles();
}

// --------------------------------------------------------------- controls
const sel = $('#pair-select');
PAIRS.forEach((p) => {
  const o = document.createElement('option');
  o.value = p; o.textContent = p;
  sel.appendChild(o);
});
sel.value = state.symbol;
sel.addEventListener('change', () => { state.symbol = sel.value; state.focus = null; state.candles = []; state.loading = true; drawChart(); loadCandles(); });
document.querySelectorAll('#tf-buttons button').forEach((b) => {
  b.addEventListener('click', () => {
    state.tf = parseInt(b.dataset.tf, 10);
    document.querySelectorAll('#tf-buttons button').forEach((x) => x.classList.toggle('on', x === b));
    drawChart();
  });
});
$('#btn-reset').addEventListener('click', async () => {
  if (!confirm('Reset the virtual $50 paper account?')) return;
  await fetch('/api/reset', { method: 'POST' });
  refreshAccount(); refreshJournal();
});

// --------------------------------------------------------------- boot + poll
async function tick() {
  await refreshAccount();
  await refreshSignals();
  await refreshJournal();
  if (state.view === 'chart') loadCandles();
}
tick();
setInterval(tick, 30000);
setInterval(() => { if (state.view === 'chart') loadCandles(); }, 30000);
loadCandles();
