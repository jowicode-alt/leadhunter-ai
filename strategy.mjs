const round = n => Number(n.toFixed(6));

function ema(values, period) {
  if (values.length < period) throw new Error("Not enough candles for EMA analysis.");
  const k = 2 / (period + 1);
  let value = values.slice(0, period).reduce((a,b)=>a+b,0) / period;
  const result = Array(period - 1).fill(null);
  result.push(value);
  for (let i=period;i<values.length;i++) {
    value = values[i] * k + value * (1-k);
    result.push(value);
  }
  return result;
}

function rsi(values, period=14) {
  if (values.length <= period) throw new Error("Not enough candles for RSI analysis.");
  let gains=0, losses=0;
  for(let i=1;i<=period;i++) {
    const change=values[i]-values[i-1];
    if(change>0) gains+=change; else losses-=change;
  }
  let avgGain=gains/period, avgLoss=losses/period;
  const out=Array(period).fill(null);
  out.push(avgLoss===0?100:100-(100/(1+avgGain/avgLoss)));
  for(let i=period+1;i<values.length;i++) {
    const change=values[i]-values[i-1];
    avgGain=(avgGain*(period-1)+Math.max(change,0))/period;
    avgLoss=(avgLoss*(period-1)+Math.max(-change,0))/period;
    out.push(avgLoss===0?100:100-(100/(1+avgGain/avgLoss)));
  }
  return out;
}

function atr(candles, period=14) {
  const ranges=[];
  for(let i=1;i<candles.length;i++) {
    const c=candles[i], prev=candles[i-1];
    ranges.push(Math.max(c.high-c.low,Math.abs(c.high-prev.close),Math.abs(c.low-prev.close)));
  }
  if(ranges.length<period) throw new Error("Not enough candles for ATR risk levels.");
  let value=ranges.slice(0,period).reduce((a,b)=>a+b,0)/period;
  for(let i=period;i<ranges.length;i++) value=(value*(period-1)+ranges[i])/period;
  return value;
}

export function analyzeCandles(rawCandles, timeframe) {
  if(!Array.isArray(rawCandles)) throw new Error("Exness returned an invalid candle list.");
  // Ignore the newest candle because it may still be forming.
  const candles=rawCandles.slice(0,-1).map(c=>({
    time:c.time ?? c.open_time ?? c.timestamp ?? null,
    open:Number(c.bid?.open ?? c.open),
    high:Number(c.bid?.high ?? c.high),
    low:Number(c.bid?.low ?? c.low),
    close:Number(c.bid?.close ?? c.close)
  }));
  if(candles.length<35 || candles.some(c=>![c.open,c.high,c.low,c.close].every(Number.isFinite))) {
    throw new Error("Not enough valid completed candles returned by Exness. Try again shortly.");
  }
  const closes=candles.map(c=>c.close);
  const fast=ema(closes,9), slow=ema(closes,21), momentum=rsi(closes,14);
  const last=candles.length-1, prior=last-1;
  const crossedUp=fast[prior]<=slow[prior] && fast[last]>slow[last];
  const crossedDown=fast[prior]>=slow[prior] && fast[last]<slow[last];
  const rsiNow=momentum[last], volatility=atr(candles,14), entry=closes[last];
  let signal="WAIT", reason="No confirmed EMA 9/21 crossover on the latest completed candle.";
  if(crossedUp && rsiNow>50) { signal="BUY"; reason="EMA 9 crossed above EMA 21 and RSI is above 50."; }
  else if(crossedDown && rsiNow<50) { signal="SELL"; reason="EMA 9 crossed below EMA 21 and RSI is below 50."; }
  else if(crossedUp || crossedDown) reason="EMA crossover detected, but RSI confirmation is missing.";
  const distance=volatility*1.5;
  const levels=signal==="BUY"
    ? {stopLoss:round(entry-distance),takeProfit:round(entry+distance*2)}
    : signal==="SELL"
      ? {stopLoss:round(entry+distance),takeProfit:round(entry-distance*2)}
      : {stopLoss:null,takeProfit:null};
  return {
    signal, reason, instrument:null, timeframe,
    candleTime:candles[last].time,
    entry:round(entry), rsi:round(rsiNow), ema9:round(fast[last]), ema21:round(slow[last]),
    atr:round(volatility), ...levels, completedCandles:candles.length,
    strategy:"EMA 9/21 crossover + RSI 14 confirmation; ATR 14 risk levels",
    execution:"disabled"
  };
}


function emaSeries(values, period) {
  const k = 2 / (period + 1);
  let current = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out = Array(period - 1).fill(null);
  out.push(current);
  for (let i = period; i < values.length; i++) {
    current = values[i] * k + current * (1 - k);
    out.push(current);
  }
  return out;
}

function rsiSeries(values, period = 14) {
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    gains += Math.max(0, d); losses += Math.max(0, -d);
  }
  let ag = gains / period, al = losses / period;
  const out = Array(period).fill(null);
  out.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    ag = (ag * (period - 1) + Math.max(0, d)) / period;
    al = (al * (period - 1) + Math.max(0, -d)) / period;
    out.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
  }
  return out;
}

function normalizedCandleTime(value) {
  if (typeof value === "number" || (typeof value === "string" && /^\\d+(?:\\.\\d+)?$/.test(value))) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedCompleted(raw, minimum = 35) {
  if (!Array.isArray(raw)) throw new Error("Exness returned an invalid multi-timeframe candle list.");
  const rows = raw.slice(0, -1).map(c => ({
    time: c.time ?? c.open_time ?? c.timestamp ?? null,
    open: Number(c.bid?.open ?? c.open),
    high: Number(c.bid?.high ?? c.high),
    low: Number(c.bid?.low ?? c.low),
    close: Number(c.bid?.close ?? c.close)
  }));
  if (rows.length < minimum || rows.some(c => ![c.open,c.high,c.low,c.close].every(Number.isFinite))) {
    throw new Error("Insufficient valid completed candles for the M15/M5/M1 strategy.");
  }
  return rows;
}

function adxValue(candles, period = 14) {
  const tr = [], plus = [], minus = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    tr.push(Math.max(c.high-c.low, Math.abs(c.high-p.close), Math.abs(c.low-p.close)));
    const up = c.high-p.high, down = p.low-c.low;
    plus.push(up > down && up > 0 ? up : 0);
    minus.push(down > up && down > 0 ? down : 0);
  }
  let atr = tr.slice(0,period).reduce((a,b)=>a+b,0)/period;
  let p = plus.slice(0,period).reduce((a,b)=>a+b,0)/period;
  let m = minus.slice(0,period).reduce((a,b)=>a+b,0)/period;
  const dx = [];
  const first = 100 * Math.abs((100*p/atr)-(100*m/atr)) / Math.max(1e-12, (100*p/atr)+(100*m/atr));
  dx.push(first);
  for(let i=period;i<tr.length;i++) {
    atr=(atr*(period-1)+tr[i])/period;
    p=(p*(period-1)+plus[i])/period;
    m=(m*(period-1)+minus[i])/period;
    const pd=100*p/atr, md=100*m/atr;
    dx.push(100*Math.abs(pd-md)/Math.max(1e-12,pd+md));
  }
  if(dx.length<period) throw new Error("Insufficient candles for ADX.");
  let value=dx.slice(0,period).reduce((a,b)=>a+b,0)/period;
  for(let i=period;i<dx.length;i++) value=(value*(period-1)+dx[i])/period;
  return value;
}

function atrValue(candles, period = 14) {
  const ranges=[];
  for(let i=1;i<candles.length;i++) {
    const c=candles[i], p=candles[i-1];
    ranges.push(Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close)));
  }
  let value=ranges.slice(0,period).reduce((a,b)=>a+b,0)/period;
  for(let i=period;i<ranges.length;i++) value=(value*(period-1)+ranges[i])/period;
  return value;
}

export function analyzeMultiTimeframe({ trendCandles, setupCandles, entryCandles }) {
  const trend = normalizedCompleted(trendCandles, 200);
  const setup = normalizedCompleted(setupCandles, 50);
  const entry = normalizedCompleted(entryCandles, 15);
  const tc = trend.map(c=>c.close), sc = setup.map(c=>c.close);
  const t50 = emaSeries(tc,50).at(-1), t200 = emaSeries(tc,200).at(-1);
  const s20 = emaSeries(sc,20).at(-1), s50 = emaSeries(sc,50).at(-1);
  const adx = adxValue(setup,14), atr = atrValue(setup,14);
  const rsi = rsiSeries(entry.map(c=>c.close),14).at(-1);
  const last = entry.at(-1), prior = entry.at(-2);
  const pullbackDistance = Math.min(Math.abs(last.close-s20),Math.abs(last.close-s50));
  const pulledBack = pullbackDistance <= atr*0.35;
  const bullish = last.close > last.open && last.close > prior.high;
  const bearish = last.close < last.open && last.close < prior.low;
  const latestSetupRange = setup.at(-1).high - setup.at(-1).low;
  const entryTime = normalizedCandleTime(last.time);
  const entryDataFresh = Number.isFinite(entryTime) && entryTime <= Date.now() + 5000 && Date.now() - entryTime <= 180000;
  const volatilityNormal = latestSetupRange <= atr * 3;
  let signal = "WAIT", reason = "Multi-timeframe conditions are not all satisfied.";
  if (!entryDataFresh) reason = "Latest completed M1 candle is stale or has no valid timestamp.";
  else if (!volatilityNormal) reason = "Abnormal M5 candle range; new entries are paused.";
  if(entryDataFresh && volatilityNormal && t50>t200 && s20>s50 && adx>=20 && pulledBack && bullish && rsi>50 && rsi<75) {
    signal="BUY"; reason="M15 uptrend, M5 pullback and ADX confirmation, M1 bullish close and RSI confirmation.";
  } else if(entryDataFresh && volatilityNormal && t50<t200 && s20<s50 && adx>=20 && pulledBack && bearish && rsi<50 && rsi>25) {
    signal="SELL"; reason="M15 downtrend, M5 pullback and ADX confirmation, M1 bearish close and RSI confirmation.";
  }
  return {
    signal, reason, timeframe:"M15/M5/M1", candleTime:last.time,
    trendEma50:round(t50), trendEma200:round(t200),
    setupEma20:round(s20), setupEma50:round(s50),
    adx:round(adx), rsi:round(rsi), atr:round(atr),
    setupClose:round(setup.at(-1).close), entryClose:round(last.close),
    pullbackDistance:round(pullbackDistance),
    strategy:"TREND_PULLBACK_MOMENTUM"
  };
}
