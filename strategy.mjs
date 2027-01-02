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
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))) {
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
  const entry = normalizedCompleted(entryCandles, 30);
  const trendCloses = trend.map(c => c.close);
  const setupCloses = setup.map(c => c.close);
  const trend50 = emaSeries(trendCloses, 50).at(-1);
  const trend200 = emaSeries(trendCloses, 200).at(-1);
  const setup20 = emaSeries(setupCloses, 20).at(-1);
  const setup50 = emaSeries(setupCloses, 50).at(-1);
  const atr = atrValue(setup, 14);
  const rsi = rsiSeries(entry.map(c => c.close), 14).at(-1);
  const last = entry.at(-1);
  const prior = entry.slice(-7, -1);
  const entryTime = normalizedCandleTime(last.time);
  const fresh = Number.isFinite(entryTime) && entryTime <= Date.now() + 5000 && Date.now() - entryTime <= 180000;
  const averageRange = prior.reduce((sum, c) => sum + c.high - c.low, 0) / Math.max(1, prior.length);
  const averageBody = prior.reduce((sum, c) => sum + Math.abs(c.close - c.open), 0) / Math.max(1, prior.length);
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  const bullish = last.close > last.open;
  const bearish = last.close < last.open;
  const closeNearHigh = range > 0 && (last.high - last.close) / range <= 0.2;
  const closeNearLow = range > 0 && (last.close - last.low) / range <= 0.2;
  const priorHigh = Math.max(...prior.map(c => c.high));
  const priorLow = Math.min(...prior.map(c => c.low));
  const rangeExpansion = averageRange > 0 && range >= averageRange * 1.35;
  const bodyExpansion = averageBody > 0 && body >= averageBody * 1.25;
  const breakoutUp = last.close > priorHigh;
  const breakoutDown = last.close < priorLow;
  const upTrend = trend50 > trend200 && setup20 > setup50;
  const downTrend = trend50 < trend200 && setup20 < setup50;
  let signal = "WAIT";
  let reason = "Waiting for a strong directional impulse and breakout on the selected pair.";
  if (!fresh) reason = "Latest completed M1 candle is stale; entries paused.";
  else if (range > atr * 3) reason = "Abnormal volatility expansion; entries paused.";
  else if (fresh && upTrend && rangeExpansion && bodyExpansion && bullish && closeNearHigh && breakoutUp && rsi >= 52 && rsi <= 82) {
    signal = "BUY";
    reason = "Bullish impulse: expanding M1 range and body, close near high, breakout, and M15/M5 trend alignment.";
  } else if (fresh && downTrend && rangeExpansion && bodyExpansion && bearish && closeNearLow && breakoutDown && rsi >= 18 && rsi <= 48) {
    signal = "SELL";
    reason = "Bearish impulse: expanding M1 range and body, close near low, breakdown, and M15/M5 trend alignment.";
  }
  return {
    signal, reason, timeframe: "M15/M5/M1", candleTime: last.time,
    trendEma50: round(trend50), trendEma200: round(trend200),
    setupEma20: round(setup20), setupEma50: round(setup50),
    adx: null, rsi: round(rsi), atr: round(atr),
    setupClose: round(setup.at(-1).close), entryClose: round(last.close),
    impulseRange: round(range), averageRange: round(averageRange),
    impulseBody: round(body), averageBody: round(averageBody),
    strategy: "IMPULSE_MOMENTUM"
  };
}
