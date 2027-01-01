const RISK_USD = Object.freeze({
  EURUSD: 1, GBPUSD: 1, USDJPY: 1, USDCHF: 1,
  AUDUSD: 1, USDCAD: 1, NZDUSD: 1,
  XAUUSD: 3, BTCUSD: 2
});

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function roundPrice(value, digits, side) {
  const scale = 10 ** digits;
  const scaled = value * scale;
  // Round the stop toward the entry so rounding cannot increase the configured cash risk.
  const units = side === "buy" ? Math.ceil(scaled - 1e-9) : Math.floor(scaled + 1e-9);
  return (units / scale).toFixed(digits);
}

export function configuredLossUsd(instrument) {
  return RISK_USD[instrument] ?? null;
}

export function calculateStopLossPrice({ instrument, side, volume, accountCurrency, conditions, bid, ask }) {
  const riskUsd = configuredLossUsd(instrument);
  if (!riskUsd) throw new Error("No approved cash stop-loss amount is configured for " + instrument + ".");
  if (!["buy", "sell"].includes(side)) throw new Error("A BUY or SELL direction is required for stop-loss calculation.");
  if (String(accountCurrency || "").toUpperCase() !== "USD") {
    throw new Error("Automatic cash-risk stops currently require a USD-denominated Exness account. No order was submitted.");
  }

  const lots = positive(volume);
  const contractSize = positive(conditions?.contract_size);
  const digits = Number(conditions?.point_digits);
  const bidPrice = positive(bid);
  const askPrice = positive(ask);
  if (!lots || !contractSize || !Number.isInteger(digits) || digits < 0 || digits > 10 ||
      !bidPrice || !askPrice || askPrice < bidPrice) {
    throw new Error("Exness did not provide valid volume, contract size, price precision or current bid/ask data. No order was submitted.");
  }

  const base = String(conditions.base_currency || "").toUpperCase();
  const quote = String(conditions.quote_currency || "").toUpperCase();
  let profitRate = 1;

  if (quote !== "USD") {
    // Supported USD-account conversion instruments are USDJPY, USDCHF and USDCAD.
    if (base !== "USD" || !["JPY", "CHF", "CAD"].includes(quote)) {
      throw new Error("A verified live quote-to-USD conversion is unavailable for " + instrument + ". No order was submitted.");
    }
    const mode = String(conditions.calc_mode || "").toLowerCase();
    const conversionDirection = mode === "forex" || mode === "forex_no_leverage"
      ? side
      : "buy"; // At the stop level the position is losing; CFD conversion uses Buy.
    profitRate = conversionDirection === "buy" ? 1 / bidPrice : 1 / askPrice;
  }

  const cashPerPriceUnit = lots * contractSize * profitRate;
  if (!Number.isFinite(cashPerPriceUnit) || cashPerPriceUnit <= 0) {
    throw new Error("Could not calculate the instrument's cash value. No order was submitted.");
  }

  const distance = riskUsd / cashPerPriceUnit;
  const rawStop = side === "buy" ? askPrice - distance : bidPrice + distance;
  const stopLossPrice = roundPrice(rawStop, digits, side);
  const stop = Number(stopLossPrice);

  if (!Number.isFinite(stop) || stop <= 0 ||
      (side === "buy" && stop >= bidPrice) ||
      (side === "sell" && stop <= askPrice)) {
    throw new Error("The calculated stop-loss is inside the current spread or outside valid prices. No order was submitted.");
  }

  return {
    stopLossPrice,
    riskUsd,
    accountCurrency: "USD",
    priceDistance: Number(distance.toFixed(digits + 4)),
    profitRate: Number(profitRate.toFixed(10))
  };
}
