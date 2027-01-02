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


const PROFIT_USD = Object.freeze({
  EURUSD: 0.10, GBPUSD: 0.10, USDJPY: 0.10, USDCHF: 0.10,
  AUDUSD: 0.10, USDCAD: 0.10, NZDUSD: 0.10,
  XAUUSD: 1, BTCUSD: 0.20
});

export function configuredProfitUsd(instrument) {
  return PROFIT_USD[instrument] ?? null;
}

export function calculateTakeProfitPrice({ instrument, side, volume, accountCurrency, conditions, bid, ask }) {
  const targetUsd = configuredProfitUsd(instrument);
  if (targetUsd === null) throw new Error("No approved cash take-profit amount is configured for " + instrument + ".");
  if (!["buy", "sell"].includes(side)) throw new Error("A BUY or SELL direction is required for take-profit calculation.");
  if (String(accountCurrency || "").toUpperCase() !== "USD") {
    throw new Error("Automatic cash-profit targets currently require a USD-denominated Exness account. No order was submitted.");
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
    if (base !== "USD" || !["JPY", "CHF", "CAD"].includes(quote)) {
      throw new Error("A verified live quote-to-USD conversion is unavailable for " + instrument + ". No order was submitted.");
    }
    const mode = String(conditions.calc_mode || "").toLowerCase();
    // Forex conversion follows position side; a profitable CFD converts by selling quote currency.
    const conversionDirection = mode === "forex" || mode === "forex_no_leverage" ? side : "sell";
    profitRate = conversionDirection === "buy" ? 1 / bidPrice : 1 / askPrice;
  }

  const cashPerPriceUnit = lots * contractSize * profitRate;
  if (!Number.isFinite(cashPerPriceUnit) || cashPerPriceUnit <= 0) {
    throw new Error("Could not calculate the instrument's cash value. No order was submitted.");
  }
  const distance = targetUsd / cashPerPriceUnit;
  const rawTarget = side === "buy" ? askPrice + distance : bidPrice - distance;
  const scale = 10 ** digits;
  // Round toward entry so the broker target never claims more than the configured cash target.
  const units = side === "buy"
    ? Math.floor(rawTarget * scale + 1e-9)
    : Math.ceil(rawTarget * scale - 1e-9);
  const takeProfitPrice = (units / scale).toFixed(digits);
  const target = Number(takeProfitPrice);
  if (!Number.isFinite(target) || target <= 0 ||
      (side === "buy" && target <= askPrice) ||
      (side === "sell" && target >= bidPrice)) {
    throw new Error("The calculated take-profit is not beyond the current entry-side quote. No order was submitted.");
  }
  return {
    takeProfitPrice,
    targetUsd,
    accountCurrency: "USD",
    priceDistance: Number(distance.toFixed(digits + 4)),
    profitRate: Number(profitRate.toFixed(10))
  };
}


export function calculateTrailingStopPrice({ instrument, side, volume, accountCurrency, conditions, openPrice, bestPrice, bid, ask }) {
  const targetUsd = configuredProfitUsd(instrument);
  if (targetUsd === null) throw new Error("No approved trailing-stop target is configured for " + instrument + ".");
  if (!["buy", "sell"].includes(side)) throw new Error("A BUY or SELL direction is required for trailing-stop calculation.");
  if (String(accountCurrency || "").toUpperCase() !== "USD") throw new Error("Trailing stops require a USD-denominated Exness account.");
  const lots = positive(volume);
  const contractSize = positive(conditions?.contract_size);
  const digits = Number(conditions?.point_digits);
  const entry = positive(openPrice);
  const peak = positive(bestPrice);
  const bidPrice = positive(bid);
  const askPrice = positive(ask);
  if (!lots || !contractSize || !Number.isInteger(digits) || digits < 0 || digits > 10 ||
      !entry || !peak || !bidPrice || !askPrice || askPrice < bidPrice) {
    throw new Error("Exness did not provide valid trailing-stop prices or instrument conditions.");
  }
  const base = String(conditions.base_currency || "").toUpperCase();
  const quote = String(conditions.quote_currency || "").toUpperCase();
  let profitRate = 1;
  if (quote !== "USD") {
    if (base !== "USD" || !["JPY", "CHF", "CAD"].includes(quote)) {
      throw new Error("A verified quote-to-USD conversion is unavailable for " + instrument + ".");
    }
    const mode = String(conditions.calc_mode || "").toLowerCase();
    profitRate = mode === "forex" || mode === "forex_no_leverage"
      ? (side === "buy" ? 1 / bidPrice : 1 / askPrice)
      : (side === "buy" ? 1 / askPrice : 1 / bidPrice);
  }
  const cashPerPriceUnit = lots * contractSize * profitRate;
  if (!Number.isFinite(cashPerPriceUnit) || cashPerPriceUnit <= 0) throw new Error("Invalid cash value for trailing-stop calculation.");
  const favorableMove = side === "buy" ? peak - entry : entry - peak;
  const activationUsd = targetUsd * 0.5;
  const activationDistance = activationUsd / cashPerPriceUnit;
  if (favorableMove + 1e-12 < activationDistance) return { active: false, activationUsd, targetUsd };
  const trailDistance = (targetUsd * 0.25) / cashPerPriceUnit;
  const rawStop = side === "buy" ? peak - trailDistance : peak + trailDistance;
  const scale = 10 ** digits;
  const units = side === "buy" ? Math.floor(rawStop * scale + 1e-9) : Math.ceil(rawStop * scale - 1e-9);
  const stopLossPrice = (units / scale).toFixed(digits);
  const stop = Number(stopLossPrice);
  if (!Number.isFinite(stop) || stop <= 0 ||
      (side === "buy" && stop >= bidPrice) || (side === "sell" && stop <= askPrice)) {
    return { active: false, activationUsd, targetUsd, reason: "candidate-not-beyond-current-market" };
  }
  return { active: true, stopLossPrice, activationUsd, targetUsd, trailDistance };
}


export function calculateAtrInitialStopLoss({ side, entryPrice, atr, conditions, multiplier = 1.5 }) {
  const entry=positive(entryPrice), volatility=positive(atr);
  const digits=Number(conditions?.point_digits);
  if(!["buy","sell"].includes(side) || !entry || !volatility ||
      !Number.isInteger(digits) || digits<0 || digits>10 || !positive(multiplier)) {
    throw new Error("Valid entry, M5 ATR, direction and Exness price precision are required for the initial stop.");
  }
  const distance=volatility*multiplier;
  const raw=side==="buy" ? entry-distance : entry+distance;
  const scale=10**digits;
  const units=side==="buy" ? Math.ceil(raw*scale-1e-9) : Math.floor(raw*scale+1e-9);
  const stopLossPrice=(units/scale).toFixed(digits);
  if(!positive(stopLossPrice)) throw new Error("Calculated ATR stop is invalid.");
  const pointSize = positive(conditions?.point_size) || 10 ** -digits;
  const stopsLevelPoints = Number(conditions?.stops_level);
  const explicitMinDistance = Number(conditions?.minimum_stop_distance);
  const minDistance = Number.isFinite(explicitMinDistance) && explicitMinDistance > 0
    ? explicitMinDistance
    : Number.isFinite(stopsLevelPoints) && stopsLevelPoints > 0 ? stopsLevelPoints * pointSize : 0;
  if (minDistance > 0 && distance + pointSize * 1e-6 < minDistance) {
    throw new Error("ATR stop is inside Exness minimum stop distance; order blocked.");
  }
  return { stopLossPrice, distance, atr:volatility, multiplier };
}


export function calculateRBasedTrailingStopPrice({ side, entryPrice, marketPrice, currentStop, initialRiskDistance, atr, costsUsd = 0, volume, conditions, accountCurrency }) {
  const entry=positive(entryPrice), market=positive(marketPrice), risk=positive(initialRiskDistance);
  const volatility=positive(atr), lots=positive(volume), contract=positive(conditions?.contract_size);
  const digits=Number(conditions?.point_digits);
  if(!["buy","sell"].includes(side) || !entry || !market || !risk || !volatility || !lots || !contract ||
      !Number.isInteger(digits) || digits<0 || digits>10 || String(accountCurrency).toUpperCase()!=="USD") {
    return { active:false, reason:"missing-risk-or-market-data" };
  }
  const favorable=side==="buy" ? market-entry : entry-market;
  const r=favorable/risk;
  if(r<0.7) return { active:false, r, reason:"waiting-for-break-even-threshold" };
  const cost=Math.max(0,Number(costsUsd)||0);
  const quote = String(conditions?.quote_currency || "").toUpperCase();
  const base = String(conditions?.base_currency || "").toUpperCase();
  let quoteToUsd = 1;
  if (quote !== "USD") {
    if (base !== "USD" || !["JPY","CHF","CAD"].includes(quote)) {
      return { active:false, r, reason:"verified-quote-to-USD-cost-conversion-unavailable" };
    }
    quoteToUsd = 1 / market;
  }
  const cashPerPrice=lots*contract*quoteToUsd;
  if (!Number.isFinite(cashPerPrice) || cashPerPrice <= 0) return { active:false, r, reason:"invalid-cash-conversion" };
  const costDistance=cost/cashPerPrice;
  const beRaw=side==="buy" ? entry+costDistance : entry-costDistance;
  let candidate=beRaw;
  let mode="break-even";
  if(r>=1.0) {
    candidate=side==="buy" ? market-volatility*1.2 : market+volatility*1.2;
    candidate=side==="buy" ? Math.max(candidate,beRaw) : Math.min(candidate,beRaw);
    mode="atr-trailing";
  }
  const scale=10**digits;
  const units=side==="buy" ? Math.floor(candidate*scale+1e-9) : Math.ceil(candidate*scale-1e-9);
  const stopLossPrice=(units/scale).toFixed(digits), next=Number(stopLossPrice);
  const old=Number(currentStop);
  const pointSize = positive(conditions?.point_size) || 10 ** -digits;
  const stopsLevelPoints = Number(conditions?.stops_level);
  const explicitMinDistance = Number(conditions?.minimum_stop_distance);
  const minDistance = Number.isFinite(explicitMinDistance) && explicitMinDistance > 0
    ? explicitMinDistance
    : Number.isFinite(stopsLevelPoints) && stopsLevelPoints > 0 ? stopsLevelPoints * pointSize : 0;
  const marketDistance = side === "buy" ? market - next : next - market;
  const brokerDistanceValid = marketDistance > 0 && marketDistance + pointSize * 1e-6 >= minDistance;
  const improves=Number.isFinite(next) && next>0 && brokerDistanceValid &&
    (side==="buy" ? (!Number.isFinite(old)||next>old) : (!Number.isFinite(old)||next<old));
  if(!improves) return { active:false, r, reason:"candidate-does-not-improve-or-is-too-close-to-market" };
  return { active:true, r, mode, stopLossPrice, breakEvenAtR:0.7, trailingAtR:1.0 };
}
