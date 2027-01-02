import {
  calculateStopLossPrice,
  calculateTakeProfitPrice
} from "./risk.mjs";

export const LIVE_INSTRUMENT_RULES = Object.freeze({
  EURUSD: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  GBPUSD: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  USDJPY: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  USDCHF: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  AUDUSD: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  USDCAD: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  NZDUSD: { timeframe: "M5", maxPositions: 5, volume: "0.01" },
  XAUUSD: { timeframe: "M1", maxPositions: 1, volume: "0.01" },
  BTCUSD: { timeframe: "M1", maxPositions: 2, volume: "0.01" }
});

function validPrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0;
}

function positionSide(position) {
  const value = String(position.direction || position.side || "").toLowerCase();
  if (["buy", "long", "0"].includes(value)) return "buy";
  if (["sell", "short", "1"].includes(value)) return "sell";
  return null;
}

export function chooseTrendDirection(analysis) {
  const fast = Number(analysis?.ema9);
  const slow = Number(analysis?.ema21);
  const momentum = Number(analysis?.rsi);
  if (![fast, slow, momentum].every(Number.isFinite)) return null;
  if (fast > slow && momentum > 50 && momentum < 75) return "buy";
  if (fast < slow && momentum < 50 && momentum > 25) return "sell";
  return null;
}

export function buildLiveEntryPlan({
  instrument,
  analysis,
  positions = [],
  accountCurrency,
  accountTradeMode,
  accountStatus,
  instrumentTradeMode,
  conditions,
  bid,
  ask,
  lossStreak = 0,
  entryLocked = false,
  pendingOperation = false,
  globalMaxPositions = 10
}) {
  const symbol = String(instrument || "").toUpperCase();
  const rule = LIVE_INSTRUMENT_RULES[symbol];
  if (!rule) return { allowed: false, reason: "Instrument is not approved for automated execution.", orders: [] };
  if (entryLocked || Number(lossStreak) >= 3) return { allowed: false, reason: "New entries are locked after three consecutive losing closed positions.", orders: [] };
  if (pendingOperation) return { allowed: false, reason: "A previous Exness operation is still awaiting confirmation.", orders: [] };
  if (String(accountCurrency || "").toUpperCase() !== "USD") return { allowed: false, reason: "Automated cash-risk execution requires a USD account.", orders: [] };
  if (accountTradeMode === "trading_disabled" || accountStatus === "close_only") return { allowed: false, reason: "The Exness account cannot open new positions.", orders: [] };
  if (instrumentTradeMode === "trading_disabled") return { allowed: false, reason: symbol + " is disabled for trading.", orders: [] };
  if (Array.isArray(conditions?.order_types) && conditions.order_types.length && !conditions.order_types.includes("market")) {
    return { allowed: false, reason: "Exness does not allow market execution for " + symbol + ".", orders: [] };
  }
  const minimum = Number(conditions?.volume_min), maximum = Number(conditions?.volume_max), step = Number(conditions?.volume_step);
  const requested = Number(rule.volume);
  if (![minimum, maximum, step].every(Number.isFinite) || step <= 0 ||
      requested < minimum || requested > maximum ||
      Math.abs((requested - minimum) / step - Math.round((requested - minimum) / step)) > 1e-8) {
    return { allowed: false, reason: "The required 0.01 lot size does not satisfy Exness volume limits for " + symbol + ".", orders: [] };
  }
  if (!validPrice(bid) || !validPrice(ask) || Number(ask) < Number(bid)) return { allowed: false, reason: "A valid live bid/ask quote is required.", orders: [] };

  const side = chooseTrendDirection(analysis);
  if (!side) return { allowed: false, reason: "No confirmed EMA 9/21 and RSI trend direction.", orders: [] };

  const sameSymbol = positions.filter(p => String(p.instrument || p.symbol || "").toUpperCase() === symbol);
  const sides = new Set(sameSymbol.map(positionSide).filter(Boolean));
  if (sides.size > 1 || (sides.size === 1 && !sides.has(side))) {
    return { allowed: false, reason: "Existing positions are not aligned with the current trend; no additional exposure will be opened.", orders: [] };
  }
  const totalOpen = positions.length;
  const globalRemaining = Math.max(0, Math.floor(Number(globalMaxPositions)) - totalOpen);
  if (sameSymbol.length >= rule.maxPositions) return { allowed: false, reason: "The maximum simultaneous position limit has been reached.", orders: [] };
  if (globalRemaining <= 0) return { allowed: false, reason: "The account-wide limit of 10 open positions has been reached.", orders: [] };

  const stop = calculateStopLossPrice({
    instrument: symbol, side, volume: rule.volume, accountCurrency,
    conditions, bid: Number(bid), ask: Number(ask)
  });
  const target = calculateTakeProfitPrice({
    instrument: symbol, side, volume: rule.volume, accountCurrency,
    conditions, bid: Number(bid), ask: Number(ask)
  });

  const count = Math.min(rule.maxPositions - sameSymbol.length, globalRemaining);
  const orders = Array.from({ length: count }, () => ({
    instrument: symbol,
    side,
    volume: rule.volume,
    stop_loss_price: stop.stopLossPrice,
    take_profit_price: target.takeProfitPrice,
    configuredMaxLossUsd: stop.riskUsd,
    configuredProfitTargetUsd: target.targetUsd
  }));
  return {
    allowed: orders.length > 0,
    reason: orders.length ? "Trend and protective price levels validated." : "No additional positions are required.",
    timeframe: rule.timeframe,
    maxPositions: rule.maxPositions,
    globalMaxPositions: Math.floor(Number(globalMaxPositions)),
    totalOpenPositions: totalOpen,
    existingPositions: sameSymbol.length,
    direction: side,
    orders
  };
}
