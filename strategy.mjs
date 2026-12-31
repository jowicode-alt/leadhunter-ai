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
