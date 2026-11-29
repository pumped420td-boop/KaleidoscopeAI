import { createHmac } from "node:crypto";
import { store } from "./store.js";
import { logger } from "./logger.js";
import type { AccountAssetBalance, OHLCCandle } from "./store.js";
import { getCoinByPair } from "./coins.js";

// ── Binance.US REST API client ───────────────────────────────────────────────

const BASE_URL = "https://api.binance.us";
const OHLC_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RECONCILIATION_TOLERANCE = 1e-8;

export interface BinanceOrderFill {
  price: string;
  qty: string;
  commission: string;
  commissionAsset: string;
  [key: string]: unknown;
}

export interface BinanceOrderResponse {
  symbol?: string;
  orderId?: number;
  clientOrderId?: string;
  transactTime?: number;
  price?: string;
  origQty?: string;
  executedQty?: string;
  cummulativeQuoteQty?: string;
  status?: string;
  timeInForce?: string;
  type?: string;
  side?: "BUY" | "SELL";
  fills?: BinanceOrderFill[];
  [key: string]: unknown;
}

export interface OrderAccounting {
  executedQty: number;
  quoteQty: number;
  averagePrice: number;
  commissionsByAsset: Record<string, number>;
  netBaseAcquired: number;
  baseConsumed: number;
  netQuoteSpent: number;
  netQuoteReceived: number;
  expectedBalanceDeltas: Record<string, number>;
}

export interface BalanceReconciliation {
  reconciled: boolean;
  expectedDeltas: Record<string, number>;
  actualDeltas: Record<string, number>;
}

function near(left: number, right: number): boolean {
  return Math.abs(left - right) <= Math.max(
    RECONCILIATION_TOLERANCE,
    Math.max(Math.abs(left), Math.abs(right)) * 1e-10,
  );
}

function requiredOrderAmount(value: unknown, field: string, allowZero = false): number {
  const amount = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  if (!Number.isFinite(amount) || amount < 0 || (!allowZero && amount === 0)) {
    throw new Error(`Missing or invalid ${field} in Binance order response`);
  }
  return amount;
}

export function accountForOrderFills(
  order: BinanceOrderResponse,
  side: "BUY" | "SELL",
  baseAsset: string,
  quoteAsset: string,
): OrderAccounting {
  if (order.side && order.side !== side) {
    throw new Error(`Binance order side mismatch: expected ${side}, received ${order.side}`);
  }
  if (!Array.isArray(order.fills) || order.fills.length === 0) {
    throw new Error("Binance FULL order response is missing fills");
  }

  const executedQty = requiredOrderAmount(order.executedQty, "executedQty");
  const quoteQty = requiredOrderAmount(order.cummulativeQuoteQty, "cummulativeQuoteQty");
  const commissionsByAsset: Record<string, number> = {};
  let fillQtyTotal = 0;
  let fillQuoteTotal = 0;

  for (const [index, fill] of order.fills.entries()) {
    const price = requiredOrderAmount(fill.price, `fills[${index}].price`);
    const qty = requiredOrderAmount(fill.qty, `fills[${index}].qty`);
    const commission = requiredOrderAmount(fill.commission, `fills[${index}].commission`, true);
    if (typeof fill.commissionAsset !== "string" || fill.commissionAsset.trim() === "") {
      throw new Error(`Missing commissionAsset in Binance fill ${index}`);
    }
    fillQtyTotal += qty;
    fillQuoteTotal += qty * price;
    commissionsByAsset[fill.commissionAsset] =
      (commissionsByAsset[fill.commissionAsset] ?? 0) + commission;
  }

  if (!near(fillQtyTotal, executedQty) || !near(fillQuoteTotal, quoteQty)) {
    throw new Error("Binance order totals do not match the returned fills");
  }

  const expectedBalanceDeltas: Record<string, number> = {};
  const addDelta = (asset: string, amount: number) => {
    expectedBalanceDeltas[asset] = (expectedBalanceDeltas[asset] ?? 0) + amount;
  };
  addDelta(baseAsset, side === "BUY" ? fillQtyTotal : -fillQtyTotal);
  addDelta(quoteAsset, side === "BUY" ? -fillQuoteTotal : fillQuoteTotal);
  for (const [asset, commission] of Object.entries(commissionsByAsset)) {
    addDelta(asset, -commission);
  }

  const baseCommission = commissionsByAsset[baseAsset] ?? 0;
  const quoteCommission = commissionsByAsset[quoteAsset] ?? 0;
  const netBaseAcquired = side === "BUY" ? fillQtyTotal - baseCommission : 0;
  const baseConsumed = side === "SELL" ? fillQtyTotal + baseCommission : 0;
  const netQuoteSpent = side === "BUY" ? fillQuoteTotal + quoteCommission : 0;
  const netQuoteReceived = side === "SELL" ? fillQuoteTotal - quoteCommission : 0;

  if (side === "BUY" && netBaseAcquired <= 0) {
    throw new Error("Base-asset commissions consume the entire Binance buy fill");
  }
  if (side === "SELL" && netQuoteReceived < 0) {
    throw new Error("Quote-asset commissions exceed Binance sell proceeds");
  }

  return {
    executedQty: fillQtyTotal,
    quoteQty: fillQuoteTotal,
    averagePrice: fillQuoteTotal / fillQtyTotal,
    commissionsByAsset,
    netBaseAcquired,
    baseConsumed,
    netQuoteSpent,
    netQuoteReceived,
    expectedBalanceDeltas,
  };
}

export function reconcileOrderBalances(
  before: Record<string, AccountAssetBalance>,
  after: Record<string, AccountAssetBalance>,
  expectedBalanceDeltas: Record<string, number>,
): BalanceReconciliation {
  const expectedDeltas: Record<string, number> = {};
  const actualDeltas: Record<string, number> = {};
  let reconciled = true;

  for (const asset of Object.keys(expectedBalanceDeltas)) {
    const expected = expectedBalanceDeltas[asset] ?? 0;
    const actual = (after[asset]?.total ?? 0) - (before[asset]?.total ?? 0);
    expectedDeltas[asset] = expected;
    actualDeltas[asset] = actual;
    if (!near(actual, expected)) reconciled = false;
  }

  return { reconciled, expectedDeltas, actualDeltas };
}

function withTimeout(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

function sign(queryString: string, secret: string): string {
  return createHmac("sha256", secret).update(queryString).digest("hex");
}

export function hasBinanceCredentials(): boolean {
  return Boolean(process.env.BINANCE_API_KEY && process.env.BINANCE_SECRET);
}

async function publicGet<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), {
    headers: { "User-Agent": "BinanceTradingBot/1.0" },
    signal: withTimeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Binance.US public request failed: ${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

async function privateRequest<T>(
  path: string,
  params: Record<string, string> = {},
  method: "GET" | "POST" | "DELETE" = "GET"
): Promise<T> {
  const apiKey = process.env.BINANCE_API_KEY;
  const apiSecret = process.env.BINANCE_SECRET;
  if (!apiKey || !apiSecret) {
    throw new Error("BINANCE_API_KEY and BINANCE_SECRET environment variables are required");
  }
  const timestamp = Date.now().toString();
  const allParams = { ...params, timestamp };
  const queryString = new URLSearchParams(allParams).toString();
  const signature = sign(queryString, apiSecret);
  const url = `${BASE_URL}${path}?${queryString}&signature=${signature}`;

  const res = await fetch(url, {
    method,
    headers: {
      "X-MBX-APIKEY": apiKey,
      "User-Agent": "BinanceTradingBot/1.0",
    },
    signal: withTimeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Binance.US ${method} ${path} failed: ${res.status} ${text}`);
  }
  return res.json() as Promise<T>;
}

interface BinanceTicker {
  symbol: string;
  lastPrice: string;
  openPrice: string;
  highPrice: string;
  lowPrice: string;
  volume: string;
  quoteVolume: string;
}

export async function fetchOHLC(pair: string): Promise<OHLCCandle[]> {
  const cached = store.ohlcCache[pair];
  if (cached && Date.now() - cached.lastUpdated < OHLC_TTL_MS) {
    return cached.candles;
  }

  try {
    const data = await publicGet<(string | number)[][]>("/api/v3/klines", {
      symbol: pair,
      interval: "1h",
      limit: "100",
    });

    const candles: OHLCCandle[] = data.map((row) => ({
      time: Math.floor(Number(row[0]) / 1000),
      open: parseFloat(String(row[1])),
      high: parseFloat(String(row[2])),
      low: parseFloat(String(row[3])),
      close: parseFloat(String(row[4])),
      vwap: parseFloat(String(row[4])),
      volume: parseFloat(String(row[5])),
    }));

    store.ohlcCache[pair] = { candles, lastUpdated: Date.now() };
    return candles;
  } catch (err) {
    logger.warn({ err, pair }, "OHLC fetch failed, using cached data");
    return store.ohlcCache[pair]?.candles ?? [];
  }
}

export async function prefetchAllOHLC(pairs: string[], concurrency = 4): Promise<void> {
  const stale = pairs.filter((p) => {
    const cached = store.ohlcCache[p];
    return !cached || Date.now() - cached.lastUpdated >= OHLC_TTL_MS - 30_000;
  });
  if (stale.length === 0) return;

  for (let i = 0; i < stale.length; i += concurrency) {
    const batch = stale.slice(i, i + concurrency);
    await Promise.all(batch.map((pair) => fetchOHLC(pair).catch(() => {})));
    if (i + concurrency < stale.length) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

export async function fetchAccountBalances(): Promise<Record<string, AccountAssetBalance>> {
  const data = await privateRequest<{
    balances: { asset: string; free: string; locked?: string }[];
  }>("/api/v3/account");
  const result: Record<string, AccountAssetBalance> = {};
  for (const balance of data.balances) {
    const free = Number(balance.free);
    const locked = Number(balance.locked ?? "0");
    if (!balance.asset || !Number.isFinite(free) || free < 0 || !Number.isFinite(locked) || locked < 0) {
      throw new Error(`Invalid Binance account balance for ${balance.asset || "unknown asset"}`);
    }
    result[balance.asset] = { free, locked, total: free + locked };
  }
  return result;
}

export async function fetchBalance(): Promise<Record<string, string>> {
  const balances = await fetchAccountBalances();
  return Object.fromEntries(Object.entries(balances).map(([asset, balance]) => [asset, String(balance.free)]));
}

export async function fetchUsdBalance(): Promise<number> {
  const balance = await fetchAccountBalances();
  return balance.USD?.free ?? 0;
}

export async function fetchUsdtBalance(): Promise<number> {
  const balance = await fetchAccountBalances();
  return balance.USDT?.free ?? 0;
}

export async function placeMarketBuy(
  pair: string,
  quoteOrderQty: string,
): Promise<BinanceOrderResponse> {
  return privateRequest<BinanceOrderResponse>("/api/v3/order", {
    symbol: pair,
    side: "BUY",
    type: "MARKET",
    quoteOrderQty,
    newOrderRespType: "FULL",
  }, "POST");
}

export async function placeMarketSell(pair: string, quantity: string): Promise<BinanceOrderResponse> {
  const qty = Number.parseFloat(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error(`Invalid sell quantity for ${pair}: ${quantity}`);
  }

  const exchangeInfo = await publicGet<{
    symbols: Array<{
      symbol: string;
      filters: Array<{ filterType: string; stepSize?: string }>;
    }>;
  }>("/api/v3/exchangeInfo", { symbol: pair });
  const pairInfo = exchangeInfo.symbols.find((item) => item.symbol === pair);
  const marketStepSize = pairInfo?.filters.find(
    (filter) => filter.filterType === "MARKET_LOT_SIZE",
  )?.stepSize;
  const lotStepSize = pairInfo?.filters.find(
    (filter) => filter.filterType === "LOT_SIZE",
  )?.stepSize;
  const stepSizeText =
    marketStepSize && Number(marketStepSize) > 0 ? marketStepSize : lotStepSize;
  const stepSize = stepSizeText ? Number(stepSizeText) : 0;
  if (!stepSizeText || !Number.isFinite(stepSize) || stepSize <= 0) {
    throw new Error(`Could not find a valid sell stepSize for ${pair}`);
  }

  const roundedQty = Math.floor(qty / stepSize) * stepSize;
  if (!Number.isFinite(roundedQty) || roundedQty <= 0) {
    throw new Error(`Sell quantity for ${pair} is below stepSize ${stepSizeText}`);
  }
  const stepSizeDecimals = stepSizeText.includes(".")
    ? stepSizeText.split(".")[1].length
    : 0;
  const roundedQuantity = roundedQty.toFixed(stepSizeDecimals);

  return privateRequest<BinanceOrderResponse>("/api/v3/order", {
    symbol: pair,
    side: "SELL",
    type: "MARKET",
    quantity: roundedQuantity,
    newOrderRespType: "FULL",
  }, "POST");
}

/** Fetch the latest traded price for a single pair directly from Binance.US. */
export async function fetchSymbolPrice(pair: string): Promise<number> {
  const data = await publicGet<{ symbol: string; price: string }>("/api/v3/ticker/price", { symbol: pair });
  const price = parseFloat(data.price);
  if (!isFinite(price) || price <= 0) throw new Error(`Invalid price for ${pair}: ${data.price}`);
  return price;
}

/** Fetch the current best bid and ask for a Binance.US pair. */
export async function fetchBookTicker(
  pair: string,
): Promise<{ bidPrice: number; askPrice: number; bidQty: number; askQty: number } | null> {
  try {
    const data = await publicGet<{
      bidPrice: string;
      askPrice: string;
      bidQty: string;
      askQty: string;
    }>(
      "/api/v3/ticker/bookTicker",
      { symbol: pair },
    );
    const bidPrice = Number(data.bidPrice);
    const askPrice = Number(data.askPrice);
    const bidQty = Number(data.bidQty);
    const askQty = Number(data.askQty);
    if (
      !Number.isFinite(bidPrice) ||
      !Number.isFinite(askPrice) ||
      !Number.isFinite(bidQty) ||
      !Number.isFinite(askQty) ||
      bidPrice <= 0 ||
      askPrice <= 0 ||
      bidQty <= 0 ||
      askQty <= 0 ||
      bidPrice > askPrice
    ) {
      throw new Error(`Invalid Binance.US book ticker for ${pair}`);
    }
    return { bidPrice, askPrice, bidQty, askQty };
  } catch (err) {
    logger.warn({ err, pair }, "Binance.US book ticker fetch failed");
    return null;
  }
}

/** Refresh the market cache for all given Binance.US pairs in batches of 20 */
export async function updateTickerCache(pairs: string[]): Promise<void> {
  const BATCH = 20;
  const cacheForPair = (pair: string) =>
    pair.endsWith("USDT") ? store.usdtMarketCache : store.marketCache;
  const symbolForPair = (pair: string) =>
    getCoinByPair(pair)?.symbol ?? pair.replace(/(?:USDT|USD)$/, "");

  for (let i = 0; i < pairs.length; i += BATCH) {
    const batch = pairs.slice(i, i + BATCH);
    try {
      const tickers = await publicGet<BinanceTicker[]>("/api/v3/ticker/24hr", {
        symbols: JSON.stringify(batch),
      });

      let updated = 0;
      const returnedPairs = new Set<string>();
      for (const t of tickers) {
        returnedPairs.add(t.symbol);
        const price = parseFloat(t.lastPrice);
        const open = parseFloat(t.openPrice);
        const symbol = symbolForPair(t.symbol);
        const cache = cacheForPair(t.symbol);
        if (!isFinite(price) || price <= 0) {
          // Binance.US can return a zero lastPrice for an inactive market.
          // Never leave an older value in the cache as if it were current.
          delete cache[symbol];
          continue;
        }
        const change24h = open > 0 ? ((price - open) / open) * 100 : 0;

        cache[symbol] = {
          price,
          change24h,
          volume24h: parseFloat(t.quoteVolume),
          high24h: parseFloat(t.highPrice),
          low24h: parseFloat(t.lowPrice),
          lastUpdated: Date.now(),
        };
        updated++;
      }

      // Retry missing or invalid symbols individually so one incomplete batch
      // cannot leave stale prices in the cache.
      const retryPairs = batch.filter((pair) => !returnedPairs.has(pair) ||
        !cacheForPair(pair)[symbolForPair(pair)]);
      if (retryPairs.length > 0) {
        await Promise.all(retryPairs.map(async (pair) => {
          const symbol = symbolForPair(pair);
          const cache = cacheForPair(pair);
          try {
            const price = await fetchSymbolPrice(pair);
            const previous = cache[symbol];
            cache[symbol] = {
              price,
              change24h: previous?.change24h ?? 0,
              volume24h: previous?.volume24h ?? 0,
              high24h: previous?.high24h ?? price,
              low24h: previous?.low24h ?? price,
              lastUpdated: Date.now(),
            };
          } catch (err) {
            delete cache[symbol];
            logger.warn({ err, symbol, pair }, "Symbol price retry failed — stale price removed");
          }
        }));
      }

      logger.debug({ batchStart: i, batchSize: batch.length, updated, retried: retryPairs.length }, "Ticker batch updated");
    } catch (err) {
      // A batch failure must not make all of its symbols wait for the next
      // scan. Retry each symbol directly from Binance.US now.
      await Promise.all(batch.map(async (pair) => {
        const symbol = symbolForPair(pair);
        const cache = cacheForPair(pair);
        try {
          const price = await fetchSymbolPrice(pair);
          const previous = cache[symbol];
          cache[symbol] = {
            price,
            change24h: previous?.change24h ?? 0,
            volume24h: previous?.volume24h ?? 0,
            high24h: previous?.high24h ?? price,
            low24h: previous?.low24h ?? price,
            lastUpdated: Date.now(),
          };
        } catch (retryErr) {
          delete cache[symbol];
          logger.warn({ err, retryErr, symbol, pair }, "Ticker batch and symbol retry failed — stale price removed");
        }
      }));
    }

    if (i + BATCH < pairs.length) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
