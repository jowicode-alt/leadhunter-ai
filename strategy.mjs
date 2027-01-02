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


function candleShape(c) {
  const range=Math.max(1e-12,c.high-c.low), body=Math.abs(c.close-c.open);
  return {range,body,upper:c.high-Math.max(c.open,c.close),lower:Math.min(c.open,c.close)-c.low,
    bullish:c.close>c.open,bearish:c.close<c.open};
}
function detectCandlePatterns(rows) {
  const n=rows.length,a=rows[n-1],b=rows[n-2],c=rows[n-3],A=candleShape(a),B=candleShape(b),C=candleShape(c),p=[];
  if(A.bullish&&B.bearish&&a.open<=b.close&&a.close>=b.open&&A.body>B.body*.8)p.push("BULLISH_ENGULFING");
  if(A.bearish&&B.bullish&&a.open>=b.close&&a.close<=b.open&&A.body>B.body*.8)p.push("BEARISH_ENGULFING");
  if(A.bullish&&A.lower>=Math.max(A.body*2,A.range*.5)&&A.upper<=A.range*.2)p.push("HAMMER");
  if(A.bearish&&A.upper>=Math.max(A.body*2,A.range*.5)&&A.lower<=A.range*.2)p.push("SHOOTING_STAR");
  if(A.bullish&&A.body>=A.range*.82&&A.upper<=A.range*.1&&A.lower<=A.range*.1)p.push("BULLISH_MARUBOZU");
  if(A.bearish&&A.body>=A.range*.82&&A.upper<=A.range*.1&&A.lower<=A.range*.1)p.push("BEARISH_MARUBOZU");
  if(A.body<=A.range*.1)p.push("DOJI_INDECISION");
  if(b.high<c.high&&b.low>c.low&&a.close>c.high&&A.bullish)p.push("INSIDE_BAR_BULLISH_BREAKOUT");
  if(b.high<c.high&&b.low>c.low&&a.close<c.low&&A.bearish)p.push("INSIDE_BAR_BEARISH_BREAKDOWN");
  const small=B.body<=C.body*.55&&B.body<=A.body*.55;
  if(C.bearish&&small&&A.bullish&&a.close>(c.open+c.close)/2)p.push("MORNING_STAR");
  if(C.bullish&&small&&A.bearish&&a.close<(c.open+c.close)/2)p.push("EVENING_STAR");
  if(rows.slice(-3).every(x=>x.close>x.open))p.push("THREE_WHITE_SOLDIERS_CANDIDATE");
  if(rows.slice(-3).every(x=>x.close<x.open))p.push("THREE_BLACK_CROWS_CANDIDATE");
  return p;
}
function swingPoints(rows,side) {
  const points=[],r=rows.slice(-36);
  for(let i=1;i<r.length-1;i++){
    const v=side==="high"?r[i].high:r[i].low,l=side==="high"?r[i-1].high:r[i-1].low,
      q=side==="high"?r[i+1].high:r[i+1].low;
    if(side==="high"?v>l&&v>=q:v<l&&v<=q)points.push(v);
  }
  return points;
}
function detectStructureAndChartPatterns(rows,atr) {
  const h=swingPoints(rows,"high").slice(-3),l=swingPoints(rows,"low").slice(-3);
  const hh=h.length>=2&&h.at(-1)>h.at(-2),hl=l.length>=2&&l.at(-1)>l.at(-2),
    lh=h.length>=2&&h.at(-1)<h.at(-2),ll=l.length>=2&&l.at(-1)<l.at(-2);
  const structure=hh&&hl?"BULLISH_HH_HL":lh&&ll?"BEARISH_LH_LL":"MIXED_OR_RANGE";
  const recent=rows.slice(-12),prior=rows.slice(-24,-12);
  const rh=Math.max(...recent.map(x=>x.high)),rl=Math.min(...recent.map(x=>x.low));
  const ph=prior.length?Math.max(...prior.map(x=>x.high)):rh,pl=prior.length?Math.min(...prior.map(x=>x.low)):rl;
  const rw=rh-rl,pw=ph-pl,patterns=[];
  if(prior.length===12&&rw<pw*.78)patterns.push("RANGE_COMPRESSION_TRIANGLE_CANDIDATE");
  if(rw>0&&rw<=atr*2.2)patterns.push("TIGHT_RANGE");
  if(prior.length===12&&pw>atr*2&&rw<pw*.65)patterns.push("FLAG_OR_PENNANT_CANDIDATE");
  const tol=Math.max(atr*.28,1e-10);
  if(h.length>=2&&Math.abs(h.at(-1)-h.at(-2))<=tol)patterns.push("DOUBLE_TOP_CANDIDATE");
  if(l.length>=2&&Math.abs(l.at(-1)-l.at(-2))<=tol)patterns.push("DOUBLE_BOTTOM_CANDIDATE");
  if(h.length>=3&&h[1]>h[0]&&h[1]>h[2]&&Math.abs(h[0]-h[2])<=tol*2)patterns.push("HEAD_AND_SHOULDERS_CANDIDATE");
  if(l.length>=3&&l[1]<l[0]&&l[1]<l[2]&&Math.abs(l[0]-l[2])<=tol*2)patterns.push("INVERSE_HEAD_AND_SHOULDERS_CANDIDATE");
  if(h.length>=3&&l.length>=3){
    const risingHighs=h[2]>h[0], risingLows=l[2]>l[0], fallingHighs=h[2]<h[0], fallingLows=l[2]<l[0];
    const highMove=Math.abs(h[2]-h[0]), lowMove=Math.abs(l[2]-l[0]);
    if(risingHighs&&risingLows&&lowMove<highMove*.85)patterns.push("RISING_WEDGE_CANDIDATE");
    if(fallingHighs&&fallingLows&&highMove<lowMove*.85)patterns.push("FALLING_WEDGE_CANDIDATE");
  }
  return {structure,chartPatterns:patterns};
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
  const candlePatterns = detectCandlePatterns(entry);
  const { structure, chartPatterns } = detectStructureAndChartPatterns(entry, atr);
  const entryRsi = rsiSeries(entry.map(c=>c.close),14);
  const highs = swingPoints(entry,"high"), lows = swingPoints(entry,"low");
  const bullishDivergence = lows.length>=2 && lows.at(-1)<lows.at(-2) &&
    entryRsi.at(-1)>entryRsi[Math.max(0,entry.length-4)];
  const bearishDivergence = highs.length>=2 && highs.at(-1)>highs.at(-2) &&
    entryRsi.at(-1)<entryRsi[Math.max(0,entry.length-4)];
  const reversalPatterns = [
    ...(bullishDivergence?["BULLISH_RSI_DIVERGENCE"]:[]),
    ...(bearishDivergence?["BEARISH_RSI_DIVERGENCE"]:[])
  ];
  const adx = adxValue(setup,14);
  const sweptHigh = last.high > priorHigh && last.close <= priorHigh;
  const sweptLow = last.low < priorLow && last.close >= priorLow;
  const fakeout = sweptHigh ? "BEAR_TRAP_OR_UPSIDE_FAKEOUT" : sweptLow ? "BULL_TRAP_OR_DOWNSIDE_FAKEOUT" : null;
  const breakoutUp = last.close > priorHigh;
  const breakoutDown = last.close < priorLow;
  const entryFast = emaSeries(entry.map(c => c.close), 9).at(-1);
  const entrySlow = emaSeries(entry.map(c => c.close), 21).at(-1);
  const upTrend = trend50 > trend200 && setup20 > setup50;
  const downTrend = trend50 < trend200 && setup20 < setup50;
  const setupBullish = setup20 > setup50;
  const setupBearish = setup20 < setup50;
  const bullishPattern = candlePatterns.some(p => ["BULLISH_ENGULFING","HAMMER","BULLISH_MARUBOZU","INSIDE_BAR_BULLISH_BREAKOUT","MORNING_STAR","THREE_WHITE_SOLDIERS_CANDIDATE"].includes(p));
  const bearishPattern = candlePatterns.some(p => ["BEARISH_ENGULFING","SHOOTING_STAR","BEARISH_MARUBOZU","INSIDE_BAR_BEARISH_BREAKDOWN","EVENING_STAR","THREE_BLACK_CROWS_CANDIDATE"].includes(p));
  const bullishStructure = structure === "BULLISH_HH_HL";
  const bearishStructure = structure === "BEARISH_LH_LL";
  // Scalping bias: accept either aligned higher-timeframe trend or M5 setup trend,
  // but never trade directly against both. M1 momentum triggers entries without
  // waiting for a fresh EMA crossover or an unusually large breakout candle.
  const bullishBias = (upTrend || setupBullish) && !(trend50 < trend200 && setupBearish);
  const bearishBias = (downTrend || setupBearish) && !(trend50 > trend200 && setupBullish);
  const bullishMomentum = entryFast > entrySlow && rsi >= 50 && last.close >= entryFast &&
    (bullish || bullishPattern || bullishStructure);
  const bearishMomentum = entryFast < entrySlow && rsi <= 50 && last.close <= entryFast &&
    (bearish || bearishPattern || bearishStructure);
  let signal = "WAIT";
  let reason = "Waiting for M1 momentum to align with the higher-timeframe direction.";
  if (!fresh) reason = "Latest completed M1 candle is stale; entries paused.";
  else if (range > atr * 3) reason = "Abnormal volatility expansion; entries paused.";
  else if (fakeout) reason = "Fakeout detected (" + fakeout + "); waiting for the next confirmed momentum move.";
  else if (bullishBias && bullishMomentum) {
    signal = "BUY";
    reason = "M1 bullish momentum aligned with the M15/M5 trend.";
  } else if (bearishBias && bearishMomentum) {
    signal = "SELL";
    reason = "M1 bearish momentum aligned with the M15/M5 trend.";
  } else if (breakoutUp || breakoutDown) {
    reason = "Breakout detected; waiting for M1 momentum and higher-timeframe alignment.";
  }
  return {
    signal, reason, timeframe: "M15/M5/M1", candleTime: last.time,
    candlePatterns, chartPatterns, reversalPatterns, marketStructure: structure, fakeout,
    trendEma50: round(trend50), trendEma200: round(trend200),
    setupEma20: round(setup20), setupEma50: round(setup50),
    adx: round(adx), rsi: round(rsi), atr: round(atr), entryEma9: round(entryFast), entryEma21: round(entrySlow),
    setupClose: round(setup.at(-1).close), entryClose: round(last.close),
    impulseRange: round(range), averageRange: round(averageRange),
    impulseBody: round(body), averageBody: round(averageBody),
    strategy: "IMPULSE_MOMENTUM"
  };
}
