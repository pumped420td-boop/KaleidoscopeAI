import React from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Platform,
  RefreshControl,
} from "react-native";
import Svg, { Path, Defs, LinearGradient, Stop } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Feather } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetPortfolio,
  useGetBotStatus,
  useGetSettings,
  getGetPortfolioQueryKey,
  getGetBotStatusQueryKey,
  getGetTradesQueryKey,
} from "@workspace/api-client-react";
import { useColors } from "@/hooks/useColors";
import { useBot } from "@/contexts/BotContext";
import { TradeCard } from "@/components/TradeCard";

type BalancePoint = { ts: number; balance: number; pnl: number };

function BalanceSparkline({ data, color, gradientId = "balGrad" }: { data: BalancePoint[]; color: string; gradientId?: string }) {
  if (!data || data.length < 2) return null;
  const W = 300;
  const H = 72;
  const balances = data.map((d) => d.balance);
  const minB = Math.min(...balances);
  const maxB = Math.max(...balances);
  const range = maxB - minB || 0.01;
  const pts = data.map((d, i) => ({
    x: (i / (data.length - 1)) * W,
    y: H - 4 - ((d.balance - minB) / range) * (H - 8),
  }));
  const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const fillPath = `${linePath} L${W},${H} L0,${H} Z`;
  return (
    <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`}>
      <Defs>
        <LinearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0%" stopColor={color} stopOpacity={0.28} />
          <Stop offset="100%" stopColor={color} stopOpacity={0.02} />
        </LinearGradient>
      </Defs>
       <Path d={fillPath} fill={`url(#${gradientId})`} />
      <Path d={linePath} stroke={color} strokeWidth={1.8} fill="none" strokeLinejoin="round" strokeLinecap="round" />
    </Svg>
  );
}

export default function DashboardScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const bot = useBot();
  const queryClient = useQueryClient();

  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const bottomPad = Platform.OS === "web" ? 34 : 0;

  const { data: portfolio, isLoading: portfolioLoading, refetch: refetchPortfolio } = useGetPortfolio({
    query: {
      refetchInterval: 10000,
      refetchIntervalInBackground: false,
      queryKey: getGetPortfolioQueryKey(),
      placeholderData: (prev: any) => prev,
      retry: 1,
    },
  });
  const { data: botStatus, refetch: refetchBot } = useGetBotStatus({
    query: {
      refetchInterval: 10000,
      refetchIntervalInBackground: false,
      queryKey: getGetBotStatusQueryKey(),
      placeholderData: (prev: any) => prev,
      retry: 1,
    },
  });
  const { data: settings, isLoading: settingsLoading } = useGetSettings({});
  const [refreshing, setRefreshing] = React.useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refetchPortfolio(), refetchBot()]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleBotToggle = async () => {
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (bot.isRunning) {
      bot.stopBot();
    } else {
      bot.startBot();
    }
  };

  const pnlPositive = (portfolio?.totalPnl ?? 0) >= 0;
  const dailyPnl = portfolio?.dailyPnl ?? 0;
  const dailyPnlPositive = dailyPnl >= 0;
  const activeTrades = botStatus?.activeTrades ?? [];
  const isPaper = settings?.mode === "paper";
  const isLive = settings?.mode === "live";
  const isModeKnown = isPaper || isLive;
  const modeColor = isPaper ? colors.warning : isLive ? colors.success : colors.mutedForeground;

  // Show a banner when prices are stale: either the backend says priceFeedFresh
  // is false, or the last scan was more than 45 seconds ago.
  const lastScanAgeMs = botStatus?.lastScanAt
    ? Date.now() - new Date(botStatus.lastScanAt).getTime()
    : null;
  const pricesStale =
    (botStatus as any)?.priceFeedFresh === false ||
    (lastScanAgeMs !== null && lastScanAgeMs > 45_000);
  const balanceHistory: BalancePoint[] = (portfolio as any)?.balanceHistory ?? [];
  const liveAssetBalances = Object.entries(portfolio?.liveAssetBalances ?? {})
    .filter(([, balance]) => balance.total > 0 || balance.free > 0 || balance.locked > 0)
    .sort(([assetA], [assetB]) => {
      const priority = (asset: string) => asset === "USD" ? 0 : asset === "USDT" ? 1 : 2;
      return priority(assetA) - priority(assetB) || assetA.localeCompare(assetB);
    });
  const commissionTotals = Object.entries(portfolio?.commissionTotalsByAsset ?? {})
    .filter(([, amount]) => amount > 0)
    .sort(([assetA], [assetB]) => assetA.localeCompare(assetB));
  const reconciliationIssues = portfolio?.reconciliationIssues ?? [];
  const chartUp = balanceHistory.length > 1
    ? balanceHistory[balanceHistory.length - 1].balance >= balanceHistory[0].balance
    : pnlPositive;
  const chartColor = chartUp ? colors.success : colors.destructive;

  return (
    <ScrollView
      style={[styles.container, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 16, paddingBottom: bottomPad + 80 }]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={colors.primary} />}
    >
      {/* Stale price feed warning */}
      {pricesStale && (
        <View style={[styles.staleBanner, { backgroundColor: `${colors.warning}22`, borderColor: `${colors.warning}44` }]}>
          <Feather name="wifi-off" size={13} color={colors.warning} />
          <Text style={[styles.staleBannerText, { color: colors.warning }]}>
            Prices delayed — reconnecting to Binance.US
          </Text>
        </View>
      )}
      {!isModeKnown && !settingsLoading && (
        <View style={[styles.staleBanner, { backgroundColor: `${colors.warning}22`, borderColor: `${colors.warning}44` }]}>
          <Feather name="alert-triangle" size={13} color={colors.warning} />
          <Text style={[styles.staleBannerText, { color: colors.warning }]}>
            Account mode unavailable — balances are not displayed
          </Text>
        </View>
      )}

      {/* Header */}
      <View style={styles.header}>
        <View>
          <Text style={[styles.greeting, { color: colors.mutedForeground }]}>KaleidoscopeAi</Text>
          <Text style={[styles.title, { color: colors.foreground }]}>Dashboard</Text>
        </View>
        <View style={[styles.modePill, { backgroundColor: `${modeColor}22` }]}>
          <View style={[styles.modeDot, { backgroundColor: modeColor }]} />
          <Text style={[styles.modeLabel, { color: modeColor }]}>
            {isPaper ? "PAPER" : isLive ? "LIVE" : settingsLoading ? "CONNECTING" : "UNAVAILABLE"}
          </Text>
        </View>
      </View>

      {/* Portfolio Card */}
      <View style={[styles.portfolioCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <Text style={[styles.balanceLabel, { color: colors.mutedForeground }]}>
          {isPaper ? "Paper Balance" : isLive ? "USD Available Balance" : "Account mode unavailable"}
        </Text>
        {portfolioLoading ? (
          <ActivityIndicator color={colors.primary} style={{ marginVertical: 10 }} />
        ) : (
          <Text style={[styles.balanceAmount, { color: colors.foreground }]}>
            {isModeKnown
              ? `$${(portfolio?.totalBalance ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : "—"}
          </Text>
        )}

        {/* Balance history sparkline */}
        {balanceHistory.length >= 2 ? (
          <View style={styles.chartWrapper}>
            <BalanceSparkline data={balanceHistory} color={chartColor} />
            <View style={styles.chartLabels}>
              <Text style={[styles.chartLabel, { color: colors.mutedForeground }]}>
                {new Date(balanceHistory[0].ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </Text>
              <Text style={[styles.chartLabel, { color: chartColor, fontFamily: "Inter_600SemiBold" }]}>
                {pnlPositive ? "+" : ""}${(portfolio?.totalPnl ?? 0).toFixed(2)} P&L
              </Text>
              <Text style={[styles.chartLabel, { color: colors.mutedForeground }]}>
                {new Date(balanceHistory[balanceHistory.length - 1].ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </Text>
            </View>
          </View>
        ) : (
          <View style={styles.chartPlaceholder}>
            <Text style={[styles.chartPlaceholderText, { color: colors.mutedForeground }]}>
              Balance graph appears after first scan
            </Text>
          </View>
        )}

        <View style={styles.statsRow}>
          <View style={styles.statItem}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Total P&L</Text>
            <Text style={[styles.statValue, { color: pnlPositive ? colors.success : colors.destructive }]}>
              {pnlPositive ? "+" : ""}${(portfolio?.totalPnl ?? 0).toFixed(2)}
            </Text>
          </View>
          <View style={[styles.statDivider, { backgroundColor: colors.border }]} />
          <View style={styles.statItem}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Today's P&L</Text>
            <Text style={[styles.statValue, { color: dailyPnlPositive ? colors.success : colors.destructive }]}>
              {dailyPnlPositive ? "+" : ""}${dailyPnl.toFixed(2)}
            </Text>
          </View>
          <View style={[styles.statDivider, { backgroundColor: colors.border }]} />
          <View style={styles.statItem}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Win Rate</Text>
            <Text style={[styles.statValue, { color: colors.foreground }]}>
              {(portfolio?.winRate ?? 0).toFixed(1)}%
            </Text>
          </View>
          <View style={[styles.statDivider, { backgroundColor: colors.border }]} />
          <View style={styles.statItem}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Trades</Text>
            <Text style={[styles.statValue, { color: colors.foreground }]}>
              {portfolio?.totalTrades ?? 0}
            </Text>
          </View>
        </View>
        {/* Allocation bar */}
        <View style={styles.allocationRow}>
          <Text style={[styles.allocationLabel, { color: colors.mutedForeground }]}>
            In trades: ${(portfolio?.allocatedInTrades ?? 0).toFixed(0)}
          </Text>
          <Text style={[styles.allocationLabel, { color: colors.mutedForeground }]}>
            Allocated: {settings?.allocation ?? 50}%
          </Text>
        </View>
      </View>

      {/* Separate USDT portfolio */}
      <View style={[styles.usdtCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <View style={styles.usdtHeader}>
          <View>
            <Text style={[styles.usdtTitle, { color: colors.foreground }]}>
              {isPaper ? "USDT Paper Portfolio" : isLive ? "USDT Balance" : "USDT Portfolio"}
            </Text>
            <Text style={[styles.usdtSubtitle, { color: colors.mutedForeground }]}>
              {isPaper ? "Separate from USD trading" : isLive ? "Binance.US available balance" : "Account mode unavailable"}
            </Text>
          </View>
          {isPaper && (
            <Text style={[styles.usdtStarting, { color: colors.mutedForeground }]}>
              Starting ${(portfolio?.usdtStartingBalance ?? 100).toFixed(2)}
            </Text>
          )}
        </View>

        <Text style={[styles.usdtBalanceLabel, { color: colors.mutedForeground }]}>Current USDT balance</Text>
        <Text style={[styles.usdtBalanceAmount, { color: colors.foreground }]}>
          {isModeKnown
            ? `$${(portfolio?.usdtCurrentBalance ?? (isPaper ? 100 : 0)).toFixed(2)}`
            : "—"}
        </Text>

        {(portfolio?.usdtBalanceHistory?.length ?? 0) >= 2 ? (
          <View style={styles.chartWrapper}>
            <BalanceSparkline
              data={portfolio?.usdtBalanceHistory ?? []}
              color={(portfolio?.usdtTotalPnl ?? 0) >= 0 ? colors.success : colors.destructive}
              gradientId="usdtGrad"
            />
            <View style={styles.chartLabels}>
              <Text style={[styles.chartLabel, { color: colors.mutedForeground }]}>
                {new Date(portfolio!.usdtBalanceHistory[0].ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </Text>
              <Text style={[styles.chartLabel, { color: (portfolio?.usdtTotalPnl ?? 0) >= 0 ? colors.success : colors.destructive, fontFamily: "Inter_600SemiBold" }]}>
                {(portfolio?.usdtTotalPnl ?? 0) >= 0 ? "+" : ""}${(portfolio?.usdtTotalPnl ?? 0).toFixed(2)} P&L
              </Text>
              <Text style={[styles.chartLabel, { color: colors.mutedForeground }]}>
                {new Date(portfolio!.usdtBalanceHistory[portfolio!.usdtBalanceHistory.length - 1].ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </Text>
            </View>
          </View>
        ) : (
          <View style={styles.chartPlaceholder}>
            <Text style={[styles.chartPlaceholderText, { color: colors.mutedForeground }]}>
              USDT graph appears after first scan
            </Text>
          </View>
        )}

        <View style={styles.usdtStatsGrid}>
          <View style={styles.usdtStat}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Invested</Text>
            <Text style={[styles.statValue, { color: colors.foreground }]}>${(portfolio?.usdtAmountInvested ?? 0).toFixed(2)}</Text>
          </View>
          <View style={styles.usdtStat}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Available</Text>
            <Text style={[styles.statValue, { color: colors.foreground }]}>${(portfolio?.usdtAvailableBalance ?? (isPaper ? 100 : 0)).toFixed(2)}</Text>
          </View>
          <View style={styles.usdtStat}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Realized P&L</Text>
            <Text style={[styles.statValue, { color: (portfolio?.usdtRealizedPnl ?? 0) >= 0 ? colors.success : colors.destructive }]}>
              {(portfolio?.usdtRealizedPnl ?? 0) >= 0 ? "+" : ""}${(portfolio?.usdtRealizedPnl ?? 0).toFixed(2)}
            </Text>
          </View>
          <View style={styles.usdtStat}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Unrealized P&L</Text>
            <Text style={[styles.statValue, { color: (portfolio?.usdtUnrealizedPnl ?? 0) >= 0 ? colors.success : colors.destructive }]}>
              {(portfolio?.usdtUnrealizedPnl ?? 0) >= 0 ? "+" : ""}${(portfolio?.usdtUnrealizedPnl ?? 0).toFixed(2)}
            </Text>
          </View>
          <View style={styles.usdtStat}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>Total P&L</Text>
            <Text style={[styles.statValue, { color: (portfolio?.usdtTotalPnl ?? 0) >= 0 ? colors.success : colors.destructive }]}>
              {(portfolio?.usdtTotalPnl ?? 0) >= 0 ? "+" : ""}${(portfolio?.usdtTotalPnl ?? 0).toFixed(2)}
            </Text>
          </View>
          <View style={styles.usdtStat}>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>USDT trades</Text>
            <Text style={[styles.statValue, { color: colors.foreground }]}>{portfolio?.usdtTradeCount ?? 0}</Text>
          </View>
        </View>
      </View>

      {!isPaper && (
        <>
          <View style={[styles.accountCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.accountHeader}>
              <View>
                <Text style={[styles.accountTitle, { color: colors.foreground }]}>Binance.US account</Text>
                <Text style={[styles.accountSubtitle, { color: colors.mutedForeground }]}>
                  {portfolio?.liveBalancesSyncedAt
                    ? `Synced ${new Date(portfolio.liveBalancesSyncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
                    : "Waiting for first balance sync"}
                </Text>
              </View>
              <Feather name="refresh-cw" size={16} color={colors.primary} />
            </View>

            {portfolio?.liveBalanceSyncError ? (
              <View style={[styles.accountWarning, { backgroundColor: `${colors.warning}18` }]}>
                <Feather name="alert-triangle" size={15} color={colors.warning} />
                <Text style={[styles.accountWarningText, { color: colors.warning }]}>
                  {portfolio.liveBalanceSyncError}
                </Text>
              </View>
            ) : null}

            {liveAssetBalances.length > 0 ? liveAssetBalances.map(([asset, balance]) => (
              <View key={asset} style={[styles.assetRow, { borderTopColor: colors.border }]}>
                <View style={styles.assetHeading}>
                  <Text style={[styles.assetName, { color: colors.foreground }]}>{asset}</Text>
                  <Text style={[styles.assetTotal, { color: colors.foreground }]}>
                    Total {balance.total.toLocaleString("en-US", { maximumFractionDigits: 8 })}
                  </Text>
                </View>
                <View style={styles.assetAmounts}>
                  <Text style={[styles.assetAmount, { color: colors.mutedForeground }]}>
                    Free {balance.free.toLocaleString("en-US", { maximumFractionDigits: 8 })}
                  </Text>
                  <Text style={[styles.assetAmount, { color: colors.mutedForeground }]}>
                    Locked {balance.locked.toLocaleString("en-US", { maximumFractionDigits: 8 })}
                  </Text>
                </View>
              </View>
            )) : (
              <Text style={[styles.accountEmpty, { color: colors.mutedForeground }]}>
                {portfolio?.liveBalanceSyncError ? "Account balances are unavailable." : "No nonzero assets returned."}
              </Text>
            )}

            <View style={[styles.commissionSection, { borderTopColor: colors.border }]}>
              <Text style={[styles.accountSectionTitle, { color: colors.foreground }]}>Recorded commissions</Text>
              {commissionTotals.length > 0 ? (
                commissionTotals.map(([asset, amount]) => (
                  <View key={asset} style={styles.commissionRow}>
                    <Text style={[styles.commissionAsset, { color: colors.mutedForeground }]}>{asset}</Text>
                    <Text style={[styles.commissionAmount, { color: colors.foreground }]}>
                      {amount.toLocaleString("en-US", { maximumFractionDigits: 8 })}
                    </Text>
                  </View>
                ))
              ) : (
                <Text style={[styles.accountEmpty, { color: colors.mutedForeground }]}>No live fills recorded yet.</Text>
              )}
            </View>
          </View>

          {reconciliationIssues.length > 0 && (
            <View style={[styles.reconciliationCard, { backgroundColor: `${colors.destructive}12`, borderColor: `${colors.destructive}55` }]}>
              <View style={styles.accountHeader}>
                <Text style={[styles.accountTitle, { color: colors.destructive }]}>Trading paused for reconciliation</Text>
                <Feather name="alert-octagon" size={17} color={colors.destructive} />
              </View>
              {reconciliationIssues.map((issue) => (
                <View key={`${issue.symbol}-${issue.createdAt}`} style={styles.issueRow}>
                  <Text style={[styles.issueTitle, { color: colors.foreground }]}>
                    {issue.symbol} · {issue.side} · {issue.pair}
                  </Text>
                  <Text style={[styles.issueReason, { color: colors.mutedForeground }]}>{issue.reason}</Text>
                  <Text style={[styles.issueTime, { color: colors.mutedForeground }]}>
                    {new Date(issue.createdAt).toLocaleString()}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </>
      )}

      {/* Bot Toggle */}
      <TouchableOpacity
        onPress={handleBotToggle}
        disabled={bot.isStarting || bot.isStopping}
        style={[
          styles.botButton,
          {
            backgroundColor: bot.isRunning
              ? `${colors.destructive}22`
              : `${colors.primary}22`,
            borderColor: bot.isRunning ? colors.destructive : colors.primary,
          },
        ]}
      >
        <View style={styles.botButtonInner}>
          {bot.isStarting || bot.isStopping ? (
            <ActivityIndicator color={bot.isRunning ? colors.destructive : colors.primary} />
          ) : (
            <Feather
              name={bot.isRunning ? "pause-circle" : "play-circle"}
              size={28}
              color={bot.isRunning ? colors.destructive : colors.primary}
            />
          )}
          <View style={styles.botButtonText}>
            <Text style={[styles.botButtonTitle, { color: bot.isRunning ? colors.destructive : colors.primary }]}>
              {bot.isRunning ? "Stop Bot" : "Start Bot"}
            </Text>
            <Text style={[styles.botButtonSub, { color: colors.mutedForeground }]}>
              {bot.isRunning
                ? `${activeTrades.length} active trade${activeTrades.length !== 1 ? "s" : ""} · scanning every 20s`
                : "Ready to scan 38 coins"}
            </Text>
          </View>
          <View style={[styles.runningDot, { backgroundColor: bot.isRunning ? colors.success : colors.mutedForeground }]} />
        </View>
      </TouchableOpacity>

      {/* Active Trades */}
      {activeTrades.length > 0 && (
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Active Trades</Text>
          {activeTrades.map((trade) => (
            <TradeCard key={trade.id} trade={trade} />
          ))}
        </View>
      )}

      {/* Empty state */}
      {bot.isRunning && activeTrades.length === 0 && (
        <View style={[styles.emptyCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Feather name="search" size={24} color={colors.mutedForeground} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Scanning Markets</Text>
          <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
            All 7 strategies are voting. Waiting for {settings?.voteThreshold ?? 4}+ buy votes.
          </Text>
        </View>
      )}

      {!bot.isRunning && activeTrades.length === 0 && (
        <View style={[styles.emptyCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Feather name="power" size={24} color={colors.mutedForeground} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Bot Offline</Text>
          <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
            Start the bot to begin scanning 38 coins with the voting engine.
          </Text>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { paddingHorizontal: 16 },
  header: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20 },
  greeting: { fontSize: 12, fontFamily: "Inter_500Medium", letterSpacing: 0.5, textTransform: "uppercase" },
  title: { fontSize: 28, fontFamily: "Inter_700Bold", marginTop: 2 },
  modePill: { flexDirection: "row", alignItems: "center", paddingHorizontal: 10, paddingVertical: 5, borderRadius: 20, gap: 5 },
  modeDot: { width: 6, height: 6, borderRadius: 3 },
  modeLabel: { fontSize: 11, fontFamily: "Inter_700Bold", letterSpacing: 0.5 },
  portfolioCard: { borderRadius: 20, borderWidth: 1, padding: 20, marginBottom: 16 },
  balanceLabel: { fontSize: 13, fontFamily: "Inter_400Regular", marginBottom: 6 },
  balanceAmount: { fontSize: 36, fontFamily: "Inter_700Bold", letterSpacing: -1, marginBottom: 4 },
  chartWrapper: { marginHorizontal: -4, marginBottom: 14 },
  chartLabels: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 4, marginTop: 4 },
  chartLabel: { fontSize: 10, fontFamily: "Inter_400Regular" },
  chartPlaceholder: { height: 40, justifyContent: "center", alignItems: "center", marginBottom: 14 },
  chartPlaceholderText: { fontSize: 11, fontFamily: "Inter_400Regular" },
  statsRow: { flexDirection: "row", marginBottom: 14 },
  statItem: { flex: 1, alignItems: "center" },
  statLabel: { fontSize: 11, fontFamily: "Inter_400Regular", marginBottom: 4 },
  statValue: { fontSize: 15, fontFamily: "Inter_600SemiBold" },
  statDivider: { width: 1, marginHorizontal: 8 },
  allocationRow: { flexDirection: "row", justifyContent: "space-between", paddingTop: 12, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.05)" },
  allocationLabel: { fontSize: 12, fontFamily: "Inter_400Regular" },
  usdtCard: { borderRadius: 20, borderWidth: 1, padding: 20, marginBottom: 16 },
  usdtHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 16 },
  usdtTitle: { fontSize: 17, fontFamily: "Inter_600SemiBold" },
  usdtSubtitle: { fontSize: 11, fontFamily: "Inter_400Regular", marginTop: 3 },
  usdtStarting: { fontSize: 11, fontFamily: "Inter_500Medium" },
  usdtBalanceLabel: { fontSize: 12, fontFamily: "Inter_400Regular", marginBottom: 5 },
  usdtBalanceAmount: { fontSize: 30, fontFamily: "Inter_700Bold", letterSpacing: -0.5, marginBottom: 4 },
  usdtStatsGrid: { flexDirection: "row", flexWrap: "wrap", marginHorizontal: -4, marginTop: 4 },
  usdtStat: { width: "33.333%", paddingHorizontal: 4, marginTop: 12 },
  accountCard: { borderRadius: 20, borderWidth: 1, padding: 20, marginBottom: 16 },
  accountHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 12 },
  accountTitle: { fontSize: 17, fontFamily: "Inter_600SemiBold" },
  accountSubtitle: { fontSize: 11, fontFamily: "Inter_400Regular", marginTop: 3 },
  accountWarning: { flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 10, padding: 10, marginBottom: 8 },
  accountWarningText: { flex: 1, fontSize: 12, fontFamily: "Inter_500Medium", lineHeight: 17 },
  accountEmpty: { fontSize: 12, fontFamily: "Inter_400Regular", paddingVertical: 8 },
  assetRow: { borderTopWidth: 1, paddingVertical: 11 },
  assetHeading: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  assetName: { fontSize: 14, fontFamily: "Inter_600SemiBold" },
  assetTotal: { fontSize: 12, fontFamily: "Inter_500Medium" },
  assetAmounts: { flexDirection: "row", justifyContent: "space-between", marginTop: 5 },
  assetAmount: { fontSize: 11, fontFamily: "Inter_400Regular" },
  commissionSection: { borderTopWidth: 1, marginTop: 4, paddingTop: 14 },
  accountSectionTitle: { fontSize: 13, fontFamily: "Inter_600SemiBold", marginBottom: 6 },
  commissionRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 4 },
  commissionAsset: { fontSize: 12, fontFamily: "Inter_400Regular" },
  commissionAmount: { fontSize: 12, fontFamily: "Inter_500Medium" },
  reconciliationCard: { borderRadius: 16, borderWidth: 1, padding: 16, marginBottom: 16 },
  issueRow: { borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.08)", paddingTop: 10, marginTop: 10 },
  issueTitle: { fontSize: 13, fontFamily: "Inter_600SemiBold" },
  issueReason: { fontSize: 12, fontFamily: "Inter_400Regular", lineHeight: 17, marginTop: 4 },
  issueTime: { fontSize: 10, fontFamily: "Inter_400Regular", marginTop: 5 },
  botButton: { borderRadius: 16, borderWidth: 1, padding: 16, marginBottom: 20 },
  botButtonInner: { flexDirection: "row", alignItems: "center", gap: 14 },
  botButtonText: { flex: 1 },
  botButtonTitle: { fontSize: 17, fontFamily: "Inter_600SemiBold" },
  botButtonSub: { fontSize: 12, fontFamily: "Inter_400Regular", marginTop: 2 },
  runningDot: { width: 8, height: 8, borderRadius: 4 },
  section: { marginBottom: 16 },
  sectionTitle: { fontSize: 17, fontFamily: "Inter_600SemiBold", marginBottom: 12 },
  emptyCard: { borderRadius: 20, borderWidth: 1, padding: 32, alignItems: "center", gap: 10 },
  emptyTitle: { fontSize: 16, fontFamily: "Inter_600SemiBold" },
  emptyText: { fontSize: 13, fontFamily: "Inter_400Regular", textAlign: "center", lineHeight: 20 },
  staleBanner: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7, marginBottom: 14 },
  staleBannerText: { fontSize: 12, fontFamily: "Inter_500Medium", flex: 1 },
});
