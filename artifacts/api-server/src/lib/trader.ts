import { store } from "./store.js";
import { COINS, getUsdtPair } from "./coins.js";
import { analyzeCoins } from "./voting.js";
import {
  updateTickerCache,
  fetchUsdBalance,
  fetchUsdtBalance,
  fetchAccountBalances,
  accountForOrderFills,
  reconcileOrderBalances,
  placeMarketBuy,
  placeMarketSell,
  fetchSymbolPrice,
  fetchBookTicker,
  type BinanceOrderResponse,
} from "./binance.js";
import { encodePattern, recordPatternOutcome } from "./strategies/ml.js";
import { saveMlState } from "./persistence.js";
import { logger } from "./logger.js";
import type { QuoteAsset, ReconciliationIssue, StoredTrade, TradeCloseReason } from "./store.js";

const SCAN_INTERVAL_MS = 20_000;    // 20 seconds
const VOTES_REFRESH_MS = 20_000;    // background votes refresh when bot is off
const MARKET_REFRESH_MS = 20_000;   // background market cache refresh when bot is off
const MIN_VOLUME_USD = 20_000;
const SWAP_MIN_ADVANTAGE = 0.05;
const SWAP_CONFIRMATION_SCANS = 3;
const VOTE_EXIT_CONFIRMATION_SCANS = 5;
const SELL_SIGNAL_REENTRY_COOLDOWN_MS = 5 * 60_000;
const SWAP_REENTRY_COOLDOWN_MS = 10 * 60_000;

let scanInterval: ReturnType<typeof setInterval> | null = null;
let votesInterval: ReturnType<typeof setInterval> | null = null;
let marketInterval: ReturnType<typeof setInterval> | null = null;
let scanInProgress = false;

async function refreshMarketCache(): Promise<void> {
  try {
    await updateTickerCache(COINS.flatMap((c) => [c.pair, getUsdtPair(c)]));
  } catch {
    // ignore — will retry next cycle
  }
}

interface SelectedMarket {
  pair: string;
  quoteAsset: QuoteAsset;
  price: number;
}

async function selectMarket(symbol: string): Promise<SelectedMarket | null> {
  const coin = COINS.find((c) => c.symbol === symbol);
  if (!coin) return null;

  const usd = store.marketCache[symbol];
  let market: SelectedMarket | null = null;
  if (usd && usd.volume24h >= MIN_VOLUME_USD) {
    market = { pair: coin.pair, quoteAsset: "USD", price: usd.price };
  }

  const usdt = store.usdtMarketCache[symbol];
  if (!market && usdt && usdt.volume24h >= MIN_VOLUME_USD) {
    market = { pair: getUsdtPair(coin), quoteAsset: "USDT", price: usdt.price };
  }

  if (!market) return null;

  const book = await fetchBookTicker(market.pair);
  if (!book) return null;
  const spread = (book.askPrice - book.bidPrice) / book.askPrice;
  if (spread > 0.005) return null;
  if (book.askPrice * book.askQty < 50 || book.bidPrice * book.bidQty < 50) return null;

  return market;
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function balanceDeltas(
  before: Record<string, { total: number }>,
  after: Record<string, { total: number }>,
): Record<string, number> {
  const assets = new Set([...Object.keys(before), ...Object.keys(after)]);
  return Object.fromEntries(
    [...assets].map((asset) => [asset, (after[asset]?.total ?? 0) - (before[asset]?.total ?? 0)]),
  );
}

function markReconciliationRequired(issue: Omit<ReconciliationIssue, "createdAt">): void {
  const completeIssue: ReconciliationIssue = {
    ...issue,
    createdAt: new Date().toISOString(),
  };
  store.requireReconciliation(completeIssue);
  logger.error(
    {
      symbol: issue.symbol,
      pair: issue.pair,
      side: issue.side,
      reason: issue.reason,
      orderId: issue.orderId,
      expectedDeltas: issue.expectedDeltas,
      actualDeltas: issue.actualDeltas,
    },
    "RECONCILIATION_REQUIRED",
  );
  saveMlState();
}

function meetsEntryCriteria(
  result: { decision: string; confidence: number },
  voteThreshold: number,
): boolean {
  return result.decision === "buy" && result.confidence >= voteThreshold / 14;
}

async function openTrade(
  symbol: string,
  pair: string,
  quoteAsset: QuoteAsset,
  name: string,
  price: number,
  winningStrategies: string[],
  entryConfidence = 0
): Promise<void> {
  if (store.isReconciliationRequired(symbol)) {
    logger.warn({ symbol, pair }, "Trading halted for reconciliation-required position");
    return;
  }
  if (store.isBanned(symbol)) {
    logger.debug({ symbol }, "Trade entry rejected — symbol is on cooldown");
    return;
  }
  if (store.isSwapBanned(symbol)) {
    logger.debug({ symbol }, "Trade entry rejected — recent swap cooldown");
    return;
  }
  if (store.isSellSignalBanned(symbol)) {
    logger.debug({ symbol }, "Trade entry rejected — recent sell-signal cooldown");
    return;
  }

  const openTrades = store.getOpenTrades();
  if (openTrades.length >= store.settings.maxConcurrentTrades) return;

  const available = store.getAvailableForTrade(quoteAsset);
  // Each slot receives a fixed share of the quote asset's configured
  // allocation. Do not divide the remaining balance by remaining slots:
  // with one USD trade open, a first USDT trade must still receive the same
  // 25% slot size rather than consuming the unused USD slot.
  const perTrade = store.getAllocatedAmount(quoteAsset) / store.settings.maxConcurrentTrades;
  if (perTrade < 10 || available < perTrade) {
    logger.warn({ symbol }, "Insufficient balance to open trade");
    return;
  }

  let quantity = perTrade / price;
  let entryPrice = price;
  let investedAmount = perTrade;
  let buyOrderResponse: BinanceOrderResponse | undefined;

  if (store.settings.mode === "live") {
    let beforeBalances: Awaited<ReturnType<typeof fetchAccountBalances>>;
    try {
      beforeBalances = await fetchAccountBalances();
      store.updateLiveAccountBalances(beforeBalances);
      const livePrice = await fetchSymbolPrice(pair);
      const assetBalance = beforeBalances[symbol]?.total ?? 0;
      const holdingValue = assetBalance * livePrice;
      if (!Number.isFinite(holdingValue)) {
        throw new Error(`Invalid estimated holding value for ${symbol}`);
      }
      if (holdingValue > 1) {
        logger.info({ symbol, assetBalance, livePrice, holdingValue }, "Skipping buy - already holding");
        return;
      }
    } catch (err) {
      logger.error({ err, symbol }, "Failed to verify Binance balance; skipping live buy");
      return;
    }

    try {
      buyOrderResponse = await placeMarketBuy(pair, perTrade.toFixed(2));
    } catch (err) {
      let actualDeltas: Record<string, number> | undefined;
      try {
        const afterBalances = await fetchAccountBalances();
        store.updateLiveAccountBalances(afterBalances);
        actualDeltas = balanceDeltas(beforeBalances, afterBalances);
      } catch (balanceErr) {
        logger.error({ err: balanceErr, symbol }, "Failed to refresh balances after uncertain buy response");
      }
      markReconciliationRequired({
        symbol,
        pair,
        side: "BUY",
        reason: `Buy order outcome could not be confirmed: ${err instanceof Error ? err.message : String(err)}`,
        actualDeltas,
      });
      return;
    }

    let accounting;
    try {
      accounting = accountForOrderFills(buyOrderResponse, "BUY", symbol, quoteAsset);
    } catch (err) {
      let actualDeltas: Record<string, number> | undefined;
      try {
        const afterBalances = await fetchAccountBalances();
        store.updateLiveAccountBalances(afterBalances);
        actualDeltas = balanceDeltas(beforeBalances, afterBalances);
      } catch (balanceErr) {
        logger.error({ err: balanceErr, symbol }, "Failed to refresh balances after incomplete buy fills");
      }
      markReconciliationRequired({
        symbol,
        pair,
        side: "BUY",
        orderId: buyOrderResponse.orderId,
        reason: `Buy fill commission data is incomplete: ${err instanceof Error ? err.message : String(err)}`,
        orderResponse: buyOrderResponse,
        actualDeltas,
      });
      return;
    }

    store.addCommissionsByAsset(accounting.commissionsByAsset);
    quantity = accounting.netBaseAcquired;
    entryPrice = accounting.averagePrice;
    investedAmount = accounting.netQuoteSpent;

    let reconciliationReason: string | undefined;
    let actualDeltas: Record<string, number> | undefined;
    try {
      const afterBalances = await fetchAccountBalances();
      store.updateLiveAccountBalances(afterBalances);
      const reconciliation = reconcileOrderBalances(
        beforeBalances,
        afterBalances,
        accounting.expectedBalanceDeltas,
      );
      actualDeltas = reconciliation.actualDeltas;
      if (!reconciliation.reconciled) {
        reconciliationReason = "Post-buy Binance balances do not match fill-level commissions";
      }
    } catch (err) {
      reconciliationReason = `Could not verify post-buy Binance balances: ${err instanceof Error ? err.message : String(err)}`;
    }

    if (reconciliationReason) {
      // The fill data still gives an exact local quantity, but this position is
      // frozen until the exchange/account discrepancy is reconciled.
      store.requireReconciliation({
        symbol,
        pair,
        side: "BUY",
        createdAt: new Date().toISOString(),
        reason: reconciliationReason,
        orderId: buyOrderResponse.orderId,
        expectedDeltas: accounting.expectedBalanceDeltas,
        actualDeltas,
      });
    }
  }

  if (store.settings.mode === "paper") {
    if (quoteAsset === "USDT") store.paperUsdtBalance -= perTrade;
    else store.paperBalance -= perTrade;
  }

  const trade: StoredTrade = {
    id: generateId(),
    symbol,
    pair,
    name,
    entryPrice,
    currentPrice: entryPrice,
    quantity,
    investedUsd: investedAmount,
    profitPercent: 0,
    profitUsd: 0,
    status: "open",
    strategy: "Voting Consensus",
    winningStrategies,
    openedAt: new Date().toISOString(),
    closedAt: null,
    paperMode: store.settings.mode === "paper",
    quoteAsset,
    highestPrice: entryPrice,
    trailingActive: false,
    entryConfidence,
    closeReason: null,
    ...(buyOrderResponse ? { buyOrderResponse } : {}),
  };

  store.trades.push(trade);
  logger.info({ symbol, price: entryPrice, perTrade: investedAmount, quantity, mode: store.settings.mode }, "Trade opened");
  if (store.isReconciliationRequired(symbol)) {
    logger.error(
      { symbol, pair, orderId: buyOrderResponse?.orderId },
      "RECONCILIATION_REQUIRED",
    );
  }
  saveMlState();
}

export async function closeTrade(
  trade: StoredTrade,
  reason: Exclude<TradeCloseReason, null>,
  exitPrice?: number,
): Promise<void> {
  if (store.isReconciliationRequired(trade.symbol)) {
    logger.warn({ symbol: trade.symbol, pair: trade.pair }, "Trading halted for reconciliation-required position");
    return;
  }

  const quoteAsset = trade.quoteAsset ?? "USD";
  const priceCache = quoteAsset === "USDT" ? store.usdtMarketCache : store.marketCache;
  let price = exitPrice ?? priceCache[trade.symbol]?.price ?? trade.currentPrice;
  let exitValue = trade.quantity * price;

  if (store.settings.mode === "live") {
    let beforeBalances: Awaited<ReturnType<typeof fetchAccountBalances>>;
    try {
      beforeBalances = await fetchAccountBalances();
      store.updateLiveAccountBalances(beforeBalances);
    } catch (err) {
      logger.error({ err, symbol: trade.symbol }, "Failed to verify Binance balance; skipping live sell");
      return;
    }

    const freeBaseBalance = beforeBalances[trade.symbol]?.free ?? 0;
    if (freeBaseBalance + 1e-8 < trade.quantity) {
      markReconciliationRequired({
        symbol: trade.symbol,
        pair: trade.pair,
        side: "SELL",
        tradeId: trade.id,
        reason: `Local position quantity ${trade.quantity} exceeds Binance free balance ${freeBaseBalance}`,
      });
      return;
    }

    let sellOrderResponse: BinanceOrderResponse;
    try {
      sellOrderResponse = await placeMarketSell(trade.pair, String(trade.quantity));
      trade.sellOrderResponses = [...(trade.sellOrderResponses ?? []), sellOrderResponse];
    } catch (err) {
      let actualDeltas: Record<string, number> | undefined;
      try {
        const afterBalances = await fetchAccountBalances();
        store.updateLiveAccountBalances(afterBalances);
        actualDeltas = balanceDeltas(beforeBalances, afterBalances);
      } catch (balanceErr) {
        logger.error({ err: balanceErr, symbol: trade.symbol }, "Failed to refresh balances after uncertain sell response");
      }
      markReconciliationRequired({
        symbol: trade.symbol,
        pair: trade.pair,
        side: "SELL",
        tradeId: trade.id,
        reason: `Sell order outcome could not be confirmed: ${err instanceof Error ? err.message : String(err)}`,
        actualDeltas,
      });
      return;
    }

    let accounting;
    try {
      accounting = accountForOrderFills(sellOrderResponse, "SELL", trade.symbol, quoteAsset);
    } catch (err) {
      let actualDeltas: Record<string, number> | undefined;
      try {
        const afterBalances = await fetchAccountBalances();
        store.updateLiveAccountBalances(afterBalances);
        actualDeltas = balanceDeltas(beforeBalances, afterBalances);
      } catch (balanceErr) {
        logger.error({ err: balanceErr, symbol: trade.symbol }, "Failed to refresh balances after incomplete sell fills");
      }
      markReconciliationRequired({
        symbol: trade.symbol,
        pair: trade.pair,
        side: "SELL",
        orderId: sellOrderResponse.orderId,
        tradeId: trade.id,
        reason: `Sell fill commission data is incomplete: ${err instanceof Error ? err.message : String(err)}`,
        actualDeltas,
      });
      return;
    }

    store.addCommissionsByAsset(accounting.commissionsByAsset);

    let afterBalances: Awaited<ReturnType<typeof fetchAccountBalances>>;
    try {
      afterBalances = await fetchAccountBalances();
      store.updateLiveAccountBalances(afterBalances);
    } catch (err) {
      markReconciliationRequired({
        symbol: trade.symbol,
        pair: trade.pair,
        side: "SELL",
        orderId: sellOrderResponse.orderId,
        tradeId: trade.id,
        reason: `Could not verify post-sell Binance balances: ${err instanceof Error ? err.message : String(err)}`,
        expectedDeltas: accounting.expectedBalanceDeltas,
      });
      return;
    }

    const reconciliation = reconcileOrderBalances(
      beforeBalances,
      afterBalances,
      accounting.expectedBalanceDeltas,
    );
    if (!reconciliation.reconciled) {
      markReconciliationRequired({
        symbol: trade.symbol,
        pair: trade.pair,
        side: "SELL",
        orderId: sellOrderResponse.orderId,
        tradeId: trade.id,
        reason: "Post-sell Binance balances do not match fill-level commissions",
        expectedDeltas: reconciliation.expectedDeltas,
        actualDeltas: reconciliation.actualDeltas,
      });
      return;
    }

    if (Math.abs(accounting.baseConsumed - trade.quantity) > 1e-8) {
      markReconciliationRequired({
        symbol: trade.symbol,
        pair: trade.pair,
        side: "SELL",
        orderId: sellOrderResponse.orderId,
        tradeId: trade.id,
        reason: "Sell fills do not fully reconcile with the local position quantity",
        expectedDeltas: reconciliation.expectedDeltas,
        actualDeltas: reconciliation.actualDeltas,
      });
      return;
    }

    price = accounting.averagePrice;
    exitValue = accounting.netQuoteReceived;
  }

  const profitUsd = exitValue - trade.investedUsd;
  const profitPercent = (profitUsd / trade.investedUsd) * 100;

  trade.currentPrice = price;
  trade.profitUsd = profitUsd;
  trade.profitPercent = profitPercent;
  trade.status =
    reason === "hard_stop" || reason === "trailing_stop" || reason === "stop"
      ? "stopped"
      : "closed";
  trade.closedAt = new Date().toISOString();
  trade.closeReason = reason;
  if (reason === "signal_degradation" || reason === "sell_signal") {
    store.banAfterSellSignal(trade.symbol, SELL_SIGNAL_REENTRY_COOLDOWN_MS);
  }

  if (store.settings.mode === "paper") {
    if (quoteAsset === "USDT") store.paperUsdtBalance += exitValue;
    else store.paperBalance += exitValue;
  }

  // Feed results into ML learning — keyed by strategy-combo + candle pattern
  const candles = store.ohlcCache[trade.pair]?.candles ?? [];
  if (candles.length >= 10) {
    const closes = candles.map((c) => c.close);
    const pattern = encodePattern(closes);
    const success = profitPercent > 0;
    // Use the strategies that voted buy when the trade was opened as the combo key
    const strategyCombo = [...trade.winningStrategies].sort().join("|");
    recordPatternOutcome(strategyCombo, pattern, success, profitPercent);
  }

  // Update strategy weights based on which strategies voted for this trade
  for (const stratId of trade.winningStrategies) {
    store.updateStrategyWeight(stratId, profitPercent > 0, profitPercent);
  }

  logger.info(
    {
      symbol: trade.symbol,
      profitPercent: profitPercent.toFixed(2),
      exitReason: reason,
      mode: store.settings.mode,
    },
    "Trade closed"
  );

  // Persist immediately so balance/ML data survive a crash between 5-min saves
  saveMlState();
}

// Cached prices older than this require an emergency direct fetch before any
// exit decision can be made — stale data must never be treated as current.
const PRICE_STALE_MS = 15_000; // fetch a position-specific price when the latest scan ticker is stale

async function updateActiveTrades(): Promise<void> {
  const open = store.getOpenTrades();
  for (const trade of open) {
    const quoteAsset = trade.quoteAsset ?? "USD";
    const priceCache = quoteAsset === "USDT" ? store.usdtMarketCache : store.marketCache;
    const cached = priceCache[trade.symbol];
    const coin = COINS.find((c) => c.symbol === trade.symbol);
    if (!coin) continue;

    let price: number;
    if (!cached || Date.now() - cached.lastUpdated > PRICE_STALE_MS) {
      // Missing/stale cache — fetch directly from Binance.US. Never make an
      // exit decision from an old value.
      try {
         price = await fetchSymbolPrice(trade.pair);
         priceCache[trade.symbol] = {
          ...(cached ?? { change24h: 0, volume24h: 0, high24h: price, low24h: price }),
          price,
          lastUpdated: Date.now(),
        };
        logger.info({ symbol: trade.symbol, price }, "Fresh price fetched for open position");
      } catch (err) {
        logger.warn({ err, symbol: trade.symbol }, "Fresh price fetch failed — exit decision deferred");
        continue;
      }
    } else {
      price = cached.price;
    }

    // price is now a verified fresh Binance.US price — evaluate all exits.
    trade.currentPrice = price;
    trade.profitPercent = ((price - trade.entryPrice) / trade.entryPrice) * 100;
    trade.profitUsd = trade.quantity * price - trade.investedUsd;

    // Hard stop loss
    const stopLossPrice = trade.entryPrice * (1 - store.settings.stopLossPercent / 100);
    const hardDropPct = ((trade.entryPrice - price) / trade.entryPrice) * 100;
    if (price <= stopLossPrice) {
      logger.info(
        { symbol: trade.symbol, hardDropPct: hardDropPct.toFixed(2), exitReason: "hard_stop" },
        "Hard stop loss triggered — banning for 1 hour",
      );
      store.banSymbol(trade.symbol, 3_600_000);
      // Paper mode models a stop at the configured threshold even when the
      // observed market price gaps below it. Live mode keeps the observed
      // price because the exchange determines the actual market fill.
      const paperStopPrice = trade.entryPrice * (1 - store.settings.stopLossPercent / 100);
      await closeTrade(
        trade,
        "hard_stop",
        store.settings.mode === "paper" ? paperStopPrice : undefined,
      );
      continue;
    }

    // Track highest price for trailing stop
    if (price > trade.highestPrice) trade.highestPrice = price;

    // Activate trailing stop once profit target is hit
    if (trade.profitPercent >= store.settings.profitTarget && !trade.trailingActive) {
      trade.trailingActive = true;
      logger.info({ symbol: trade.symbol, profit: trade.profitPercent }, "Trailing stop activated");
    }

    // Check trailing stop
    if (trade.trailingActive) {
      const trailingDropPct = ((trade.highestPrice - price) / trade.highestPrice) * 100;
      if (trailingDropPct >= store.settings.trailingStop) {
        await closeTrade(trade, "trailing_stop");
        continue;
      }
    }
  }
}

/** Recompute votes for all coins and stash result in store — never blocks HTTP handlers */
async function refreshVotesCache(): Promise<void> {
  try {
    const coins = COINS.filter((c) => store.marketCache[c.symbol]);
    if (coins.length === 0) return;
    const results = await analyzeCoins(coins);
    store.votesCache = results;
    store.votesCachedAt = new Date().toISOString();
  } catch (err) {
    logger.warn({ err }, "Votes cache refresh failed");
  }
}

async function scan(): Promise<void> {
  if (!store.running || scanInProgress) return;

  scanInProgress = true;
  try {
    // Refresh market data
    const pairs = COINS.flatMap((c) => [c.pair, getUsdtPair(c)]);
    let marketDataUpdated = false;
    try {
      await updateTickerCache(pairs);
      marketDataUpdated = true;
    } catch (err) {
      logger.warn({ err }, "Market refresh failed — checking open positions with fresh individual prices");
    }

    // Refresh both quote balances on every live scan. Each request is isolated
    // so a USD failure does not prevent the USDT balance from being attempted.
    if (store.settings.mode === "live") {
      try {
        store.liveBalance = await fetchUsdBalance();
      } catch (err) {
        logger.error({ err, asset: "USD" }, "Failed to fetch live Binance.US balance");
      }

      try {
        store.liveUsdtBalance = await fetchUsdtBalance();
      } catch (err) {
        logger.error({ err, asset: "USDT" }, "Failed to fetch live Binance.US balance");
      }
    }

    // Update open trade prices + check exits
    await updateActiveTrades();
    if (!marketDataUpdated) {
      // Do not make vote or entry decisions on stale market data, but never
      // skip stop-loss checks just because the broad ticker refresh failed.
      store.lastScanAt = new Date().toISOString();
      saveMlState();
      return;
    }

    // Analyze the full current market universe once. The Signals tab should
    // show every valid market pair, while the trading engine can still apply
    // its liquidity filter to entries.
    const cachedCoins = COINS.filter((c) => store.marketCache[c.symbol]);
    const allVoteResults = await analyzeCoins(cachedCoins);

    // Persist votes cache for the Signals tab
    store.votesCache = allVoteResults;
    store.votesCachedAt = new Date().toISOString();

    // Exit only after five consecutive valid scans fail the same weighted
    // decision/confidence test used to open a trade. Missing votes do not count.
    const votesBySymbol = new Map(allVoteResults.map((result) => [result.symbol, result]));
    for (const trade of store.getOpenTrades()) {
      const voteResult = votesBySymbol.get(trade.symbol);
      if (!voteResult) continue;

      const buyVotes = voteResult.votes.filter((vote) => vote.vote === "buy").length;
      if (!meetsEntryCriteria(voteResult, store.settings.voteThreshold)) {
        const lowVoteScans = (store.voteBelowThresholdScans[trade.id] ?? 0) + 1;
        store.voteBelowThresholdScans[trade.id] = lowVoteScans;
        logger.info(
          {
            symbol: trade.symbol,
            buyVotes,
            threshold: store.settings.voteThreshold,
            decision: voteResult.decision,
            confidence: voteResult.confidence,
            minimumConfidence: store.settings.voteThreshold / 14,
            lowVoteScans,
          },
          "Open trade no longer meets entry criteria"
        );
        if (lowVoteScans >= VOTE_EXIT_CONFIRMATION_SCANS) {
          logger.info(
            {
              symbol: trade.symbol,
              decision: voteResult.decision,
              confidence: voteResult.confidence.toFixed(3),
              minimumConfidence: (store.settings.voteThreshold / 14).toFixed(3),
              confirmationScans: lowVoteScans,
              exitReason: "signal_degradation",
            },
            "Closing trade after five consecutive scans below entry criteria"
          );
          await closeTrade(trade, "signal_degradation");
          delete store.voteBelowThresholdScans[trade.id];
        }
      } else {
        delete store.voteBelowThresholdScans[trade.id];
      }
    }

    // Find new trade opportunities using the results we just computed
    const openTrades = store.getOpenTrades();
    if (openTrades.length < store.settings.maxConcurrentTrades) {
      const activeSymbols = new Set(openTrades.map((t) => t.symbol));
      const buySignals = allVoteResults
        .filter((r) => !activeSymbols.has(r.symbol))
        .filter((r) => !store.isBanned(r.symbol)) // skip coins banned after a hard stop
        .filter((r) => !store.isSellSignalBanned(r.symbol))
        .filter((r) => meetsEntryCriteria(r, store.settings.voteThreshold))
        .sort((a, b) => b.confidence - a.confidence);

      for (const signal of buySignals) {
        if (store.getOpenTrades().length >= store.settings.maxConcurrentTrades) break;
        const winningStrategies = signal.votes
          .filter((v) => v.vote === "buy")
          .map((v) => v.strategyId);
        const selectedMarket = await selectMarket(signal.symbol);
        if (!selectedMarket) {
          logger.debug({ symbol: signal.symbol }, "BUY signal rejected — no market meets volume, spread, and top-of-book liquidity requirements");
          continue;
        }
        await openTrade(
          signal.symbol,
          selectedMarket.pair,
          selectedMarket.quoteAsset,
          signal.name,
          selectedMarket.price,
          winningStrategies,
          signal.confidence,
        );
      }
    }

    store.lastScanAt = new Date().toISOString();

    // Record balance snapshot for dashboard graph (cap at 432 points = 24h @ 20s)
    store.balanceHistory.push({
      ts: Date.now(),
      balance: store.getTotalPortfolioValue(),
      pnl: store.getTotalPnl(),
    });
    if (store.balanceHistory.length > 432) store.balanceHistory.shift();
    store.usdtBalanceHistory.push({
      ts: Date.now(),
      balance: store.getTotalPortfolioValue("USDT"),
      pnl: store.getTotalPnlIncludingOpen("USDT"),
    });
    if (store.usdtBalanceHistory.length > 432) store.usdtBalanceHistory.shift();

    // Preserve the 5% confidence swap strategy while requiring the same
    // opportunity to persist across three scans. A symbol closed by a swap is
    // also held out briefly so score oscillation cannot immediately reopen it.
    const currentOpen = store.getOpenTrades();
    if (currentOpen.length >= store.settings.maxConcurrentTrades) {
      const activeSymbols = new Set(currentOpen.map((t) => t.symbol));
      const swappableTrades = currentOpen.filter((t) => !t.trailingActive);

      if (swappableTrades.length > 0) {
        const swappableVotes = allVoteResults.filter((r) =>
          swappableTrades.some((t) => t.symbol === r.symbol)
        );
        const weakestVote = [...swappableVotes].sort((a, b) => a.confidence - b.confidence)[0];
        const weakestTrade = weakestVote
          ? swappableTrades.find((t) => t.symbol === weakestVote.symbol)
          : undefined;

        const swapCandidates = allVoteResults
          .filter((r) => !activeSymbols.has(r.symbol))
          .filter((r) =>
            !store.isBanned(r.symbol) &&
            !store.isSwapBanned(r.symbol) &&
            !store.isSellSignalBanned(r.symbol)
          )
          .filter((r) => meetsEntryCriteria(r, store.settings.voteThreshold))
          .sort((a, b) => b.confidence - a.confidence);
        let bestSwap: (typeof allVoteResults)[number] | undefined;
        let bestSwapMarket: SelectedMarket | null = null;
        for (const candidate of swapCandidates) {
          const candidateMarket = await selectMarket(candidate.symbol);
          if (candidateMarket) {
            bestSwap = candidate;
            bestSwapMarket = candidateMarket;
            break;
          }
        }

        if (
          weakestTrade &&
          weakestVote &&
          bestSwap &&
          bestSwap.confidence >= weakestVote.confidence + SWAP_MIN_ADVANTAGE
        ) {
          const previous = store.swapConfirmation;
          if (
            previous &&
            previous.closingSymbol === weakestTrade.symbol &&
            previous.openingSymbol === bestSwap.symbol
          ) {
            previous.scans++;
          } else {
            store.swapConfirmation = {
              closingSymbol: weakestTrade.symbol,
              openingSymbol: bestSwap.symbol,
              scans: 1,
            };
          }

          const confirmation = store.swapConfirmation;
          if (confirmation && confirmation.scans >= SWAP_CONFIRMATION_SCANS) {
            const selectedMarket = bestSwapMarket;
            if (selectedMarket) {
              logger.info(
                {
                  closing: weakestTrade.symbol,
                  closingConfidence: weakestVote.confidence.toFixed(3),
                  opening: bestSwap.symbol,
                  openingConfidence: bestSwap.confidence.toFixed(3),
                  confirmedScans: confirmation.scans,
                },
                "Swapping trade for sustained higher-confidence opportunity"
              );
              store.banAfterSwap(weakestTrade.symbol, SWAP_REENTRY_COOLDOWN_MS);
              await closeTrade(weakestTrade, "swapped");
              const swapStrategies = bestSwap.votes
                .filter((v) => v.vote === "buy")
                .map((v) => v.strategyId);
              await openTrade(
                bestSwap.symbol,
                selectedMarket.pair,
                selectedMarket.quoteAsset,
                bestSwap.name,
                selectedMarket.price,
                swapStrategies,
                bestSwap.confidence,
              );
            }
            store.swapConfirmation = null;
          }
        } else {
          store.swapConfirmation = null;
        }
      } else {
        store.swapConfirmation = null;
      }
    } else {
      store.swapConfirmation = null;
    }

    // Persist trades, learning state, balances, and vote counters after every
    // completed scan so restarts do not discard the latest state.
    saveMlState();
  } catch (err) {
    logger.error({ err }, "Scan error");
    saveMlState();
  } finally {
    scanInProgress = false;
  }
}

export async function startBot(): Promise<void> {
  if (store.running) return;
  store.running = true;

  // Scan loop handles all refreshes — stop the standalone background timers
  if (votesInterval) { clearInterval(votesInterval); votesInterval = null; }
  if (marketInterval) { clearInterval(marketInterval); marketInterval = null; }

  // Initial market data load
  try {
    await updateTickerCache(COINS.flatMap((c) => [c.pair, getUsdtPair(c)]));
  } catch {
    // ignore on startup
  }

  const hasValidMarketPrice = Object.values(store.marketCache).some(
    (market) => Number.isFinite(market.price) && market.price > 0,
  );
  if (!hasValidMarketPrice) {
    store.running = false;
    logger.warn("Bot start aborted — no valid market prices are available");
    if (!marketInterval) marketInterval = setInterval(refreshMarketCache, MARKET_REFRESH_MS);
    if (!votesInterval) votesInterval = setInterval(refreshVotesCache, VOTES_REFRESH_MS);
    return;
  }

  logger.info({ mode: store.settings.mode }, "Bot started");
  await scan();
  scanInterval = setInterval(scan, SCAN_INTERVAL_MS);
}

export async function stopBot(): Promise<void> {
  if (!store.running) return;
  store.running = false;
  if (scanInterval) { clearInterval(scanInterval); scanInterval = null; }
  logger.info("Bot stopped");

  // Keep market data and votes fresh while bot is off
  if (!marketInterval) marketInterval = setInterval(refreshMarketCache, MARKET_REFRESH_MS);
  if (!votesInterval)  votesInterval  = setInterval(refreshVotesCache,  VOTES_REFRESH_MS);
  saveMlState();
}

/**
 * Start background refresh timers before the bot is first started.
 * Called once at server startup so the Market and Signals tabs work immediately.
 */
export function startVotesCacheTimer(): void {
  if (store.running) return;
  if (!marketInterval) marketInterval = setInterval(refreshMarketCache, MARKET_REFRESH_MS);
  if (!votesInterval)  votesInterval  = setInterval(refreshVotesCache,  VOTES_REFRESH_MS);
}

export { SCAN_INTERVAL_MS, refreshVotesCache };
