# Codex Server

Standalone, Render-ready server for the Codex project. Watches the Kazi Arpa
Telegram channel, paper-trades its signals on a virtual **$50** balance, and
serves a live-chart dashboard. No paid services, no API keys.

## What it does

- **Signals** — polls the public page `https://t.me/s/KaziArpaTrades` every
  30s (no login, no token). Parses signals (pair, CALL/PUT, Dhaka entry time,
  price), POSSIBLE ENTRY notices, AVOID notices, SURESHOT tags, result posts
  and the PARTIAL RESULT tally.
- **Paper trading** — $1 base stake, martingale chain per pair (stake doubles
  after a loss, only while the next stake fits the balance). Settles each trade
  against the real entry-minute candle (or the channel's own result post when
  it arrives first). Payout 0.92. W/L, win rate and balance in memory +
  `data/journal.json` (every signal, trade, win, loss and miss).
- **Chart** — the server's own hand-rolled canvas candlestick chart. No
  TradingView widget, library or logo anywhere. 9 pairs, 1-minute candles,
  Asia/Dhaka. Tapping a signal opens its pair's chart with an arrow + dot
  marker under the entry candle.
- **Dashboard** — dark neon Quant Pilot style, one-screen app, no scroll,
  bottom menubar: Signals / Chart / Journal / Settings. Matches the approved
  Space design exactly.

## Price feeds

1. **Dukascopy** (primary) — public tick feed
   `datafeed.dukascopy.com/datafeed/<SYM>/<yyyy>/<MM-1>/<dd>/<HH>h_ticks.bi5`,
   LZMA-decoded, aggregated to 1m OHLC on mid price. Real market ticks.
   Dukascopy rate-limits hard per IP (429, then dropped connections), so the
   server fetches hour files serially with 1.5s gaps, caches them 15 min,
   backs off 90s after a 429/block, retries transient failures once, and gives
   Dukascopy a 12s total time budget per request before falling through to
   Yahoo — the dashboard never hangs on a blocked feed.
2. **Yahoo Finance** (fallback) — `query2.finance.yahoo.com` chart API,
   7d range, 1m interval. Note: Yahoo serves EURUSD/GBPUSD 1m as
   **close-only (flat) candles**; XAUUSD via `GC=F` has real OHLC.
   The API flags this (`flat: true` in `/api/candles`).

Weekends: the FX market is closed, so the chart walks back 4h → 12h → 1d →
3d → 7d until the last session's candles are found, and returns
`marketOpen: false` plus the last candle's Dhaka time (shown as a
"MARKET CLOSED — LAST SESSION" badge).

## API

| Route | What it does |
|---|---|
| `GET /health` | `{"status":"ok"}` — UptimeRobot ping target |
| `GET /api/candles?symbol=XAUUSD&minutes=240` | 1m candles + `source`, `marketOpen`, `lastCandleDhaka`, `flat` |
| `GET /api/signals` | Parsed channel messages (newest first) |
| `GET /api/account` | Balance, W/L, win rate, open trades |
| `GET /api/journal` | Journal events (newest first) |
| `POST /api/reset` | Reset the virtual $50 paper account |

## Run locally

```bash
npm install
node server.js
# open http://localhost:3000
```

## Deploy on Render (free tier)

1. Push this folder to a GitHub repo:
   ```bash
   git init
   git add .
   git commit -m "Codex Server v1"
   git branch -M main
   git remote add origin https://github.com/<you>/codex-server.git
   git push -u origin main
   ```
2. Render dashboard → **New → Blueprint** → connect the repo (uses
   `render.yaml`: one free web service, `npm install`, `node server.js`,
   health check `/health`). Or **New → Web Service** manually with the same
   build/start commands.
3. Wait for the deploy, then open the service URL — the dashboard is served
   from `/`.

## Keep it awake (free tier sleeps after 15 min idle)

UptimeRobot (free): create an **HTTP(s) monitor** for
`https://<your-service>.onrender.com/health`, interval **10 minutes**.

## Notes

- **Journal persistence:** the free Render disk is ephemeral — `data/` resets
  when the instance restarts or redeploys. The Google Sheet
  ([Kazi Arpa Live Signals — 27 Nov 2026](https://docs.google.com/spreadsheets/d/1UJwQjsAOlXMkE9Q3IDSqvDtJc8uRaleCeVCgdDBcE9A/edit))
  is the durable record.
- **HFM MT4:** the channel's result posts claim "Platform: HFM MetaTrader 4",
  but this server does **not** read HFM prices — it compares against real
  market prices (Dukascopy/Yahoo). For majors the feeds agree within a
  fraction of a pip; a borderline 1-minute candle can settle differently.
  Matching HFM exactly would need an HFM account + an MT4 bridge.
- **Demo only:** watch-only paper test. No real money, no deposits, no live
  trading.
