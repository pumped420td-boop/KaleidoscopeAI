---
name: Binance.US migration
description: Exchange replaced from Kraken to Binance.US; key differences in API shape and signing.
---

## What changed
- `artifacts/api-server/src/lib/kraken.ts` fully rewritten to call `https://api.binance.us`. File name kept to avoid touching all importers.
- `artifacts/api-server/src/lib/coins.ts` — 50 USD pairs (not USDT/USDC), Binance.US symbols stored in the `krakenPair` field (e.g. `BTCUSD`).

## API differences vs Kraken
- Ticker batch: `GET /api/v3/ticker/24hr?symbols=["BTCUSD","ETHUSD"]` → returns array of `{ symbol, lastPrice, openPrice, highPrice, lowPrice, volume, quoteVolume }`.
- OHLC: `GET /api/v3/klines?symbol=BTCUSD&interval=1h&limit=100` → row[0] is openTime in **milliseconds** (divide by 1000 for store).
- Private signing: HMAC-SHA256 of the URL query string (not Kraken's two-step SHA256+HMAC-SHA512). Header is `X-MBX-APIKEY`.
- Account balance: `GET /api/v3/account` → `{ balances: [{ asset, free, locked }] }`. USD key is `"USD"`.
- Market buy uses `quoteOrderQty` (spend X dollars). Market sell uses `quantity` (sell X units).

## Live order ledger

For every live order, use Binance's complete response and fill list as the authority. Require commission and commissionAsset for every fill. Reduce acquired base quantity only by commissions paid in the base asset; account separately for quote-asset and third-asset commissions. Reconcile free-plus-locked account balances after execution. Do not estimate actual fees or apply a percentage sell buffer when fill data exists. If fill commission data is missing or balances do not reconcile, persist a reconciliation issue and halt trading for that symbol.

**Why:** Binance.US can charge a fee in the base asset, quote asset, or a third asset, so applying a fixed fee or sell buffer can corrupt local holdings.

**How to apply:** Request FULL order responses, preserve them with the trade/issue record, and use actual balance snapshots for post-order reconciliation. Sell quantity is floored only to the pair's exchange step size.

## Credentials

Private Binance.US requests read only `process.env.BINANCE_API_KEY` and `process.env.BINANCE_SECRET`. Credentials must be configured in the API server environment; there is no app-submitted, local `.env`, or hardcoded fallback.

**Why:** The user explicitly requested environment-only credentials after Render reported that API keys were not configured.

**How to apply:** If Binance reports missing credentials, verify those exact variable names in Render and redeploy/restart the API. Never ask for or print their values.

## On migration
Delete `artifacts/api-server/data/bot-state.json` — saved trades reference old Kraken pair names and will fail lookups.

**Why:** Binance.US pair symbols (BTCUSD) differ from Kraken's (XXBTZUSD). Old state is incompatible.
