import { importExnessPrivateKey, signExnessGet, signExnessRequest, trustedExnessHost } from "./exness-api.js";
import { buildLiveEntryPlan } from "./live-engine.mjs";
import { analyzeCandles, analyzeMultiTimeframe } from "./strategy.mjs";
import { reconcileClosedPositions } from "./deal-history.mjs";
import { calculateRBasedTrailingStopPrice } from "./risk.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MONITOR_INTERVAL_MS = 60_000;
const EXECUTION_INTERVAL_MS = 5_000;

function decodeHex(value) {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("PRIMEBOT_ENCRYPTION_KEY must be a 64-character hexadecimal key.");
  }
  return Uint8Array.from(value.match(/.{2}/g), byte => parseInt(byte, 16));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

async function encryptionKey(secret) {
  return crypto.subtle.importKey("raw", decodeHex(secret), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptCredentials(credentials, secret, associatedData) {
  const key = await encryptionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(credentials));
  const ciphertext = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode(associatedData)
  }, key, plaintext);
  return { version: 1, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) };
}

export async function decryptCredentials(envelope, secret, associatedData) {
  if (!envelope || envelope.version !== 1 || typeof envelope.iv !== "string" || typeof envelope.ciphertext !== "string") {
    throw new Error("Stored PrimeBot credentials have an unsupported encrypted format.");
  }
  const key = await encryptionKey(secret);
  const plaintext = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: fromBase64(envelope.iv),
    additionalData: encoder.encode(associatedData)
  }, key, fromBase64(envelope.ciphertext));
  return JSON.parse(decoder.decode(plaintext));
}

async function readExness(host, path, apiKey, privateKey) {
  const headers = await signExnessGet(path, apiKey, privateKey);
  const response = await fetch(host + path, {
    method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(12000)
  });
  if (response.status >= 300 && response.status < 400) throw new Error("Exness redirected a background monitoring request.");
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(data.error_code || data.code || data.error || "");
    const message = data.error_message || data.message || ("Exness background read failed (HTTP " + response.status + ").");
    throw Object.assign(new Error(message), {
      status: response.status,
      code,
      rateLimited: response.status === 429 || /AUTH_RATE_LIMIT|RATE_LIMIT/i.test(code + " " + message)
    });
  }
  return data;
}

async function mutateExness(host, method, path, apiKey, privateKey, body, idempotencyKey) {
  const headers = await signExnessRequest(method, path, apiKey, privateKey, body, idempotencyKey);
  const response = await fetch(host + path, {
    method, headers,
    ...(body === null ? {} : { body: JSON.stringify(body) }),
    redirect: "manual", signal: AbortSignal.timeout(12000)
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error("Exness redirected a live trading request; no retry was made.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data.error_message || data.message || ("Exness trading request failed (HTTP " + response.status + ").")), {
      status: response.status, code: data.error_code || data.code || null, exness: data
    });
  }
  return data;
}

function currentCandleQuote(data) {
  const rows = Array.isArray(data?.candles) ? data.candles : data?.payload?.candles;
  const candle = Array.isArray(rows) ? rows[rows.length - 1] : null;
  const bid = Number(candle?.bid?.close ?? candle?.bid_close);
  const ask = Number(candle?.ask?.close ?? candle?.ask_close);
  const rawTime = candle?.time;
  const time = typeof rawTime === "number" || (typeof rawTime === "string" && /^\d+(?:\.\d+)?$/.test(rawTime))
    ? (Number(rawTime) < 1e12 ? Number(rawTime) * 1000 : Number(rawTime))
    : Date.parse(rawTime || "");
  if (!candle || !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid ||
      !Number.isFinite(time) || time > Date.now() + 5000 || Date.now() - time > 180000) {
    throw new Error("Exness did not return a fresh, valid bid/ask quote. No order was submitted.");
  }
  return { bid, ask, candleTime: candle.time };
}

export function normalizeBrokerSnapshot(snapshot) {
  const source = snapshot?.snapshot || snapshot?.payload || snapshot || {};
  const state = source.account_state || source.accountState || {};
  const positions = Array.isArray(source.positions) ? source.positions :
    Array.isArray(source.open_positions) ? source.open_positions : [];
  const orders = Array.isArray(source.orders) ? source.orders : [];
  return {
    accountState: {
      ...(state.balance !== undefined ? { balance: state.balance } : {}),
      ...(state.equity !== undefined ? { equity: state.equity } : {}),
      ...(state.used_margin !== undefined ? { usedMargin: state.used_margin } : {})
    },
    openPositions: positions.map(position => ({
      ...(position.position_id !== undefined || position.positionId !== undefined || position.id !== undefined
        ? { positionId: String(position.position_id ?? position.positionId ?? position.id) } : {}),
      ...(position.instrument !== undefined || position.symbol !== undefined
        ? { instrument: String(position.instrument ?? position.symbol).toUpperCase() } : {}),
      ...(position.direction !== undefined || position.side !== undefined
        ? { direction: String(position.direction ?? position.side).toLowerCase() } : {}),
      ...(position.volume !== undefined ? { volume: String(position.volume) } : {}),
      ...(position.open_price !== undefined || position.openPrice !== undefined
        ? { openPrice: position.open_price ?? position.openPrice } : {}),
      ...(position.current_price !== undefined || position.currentPrice !== undefined
        ? { currentPrice: position.current_price ?? position.currentPrice } : {}),
      ...(position.profit !== undefined || position.floating_profit !== undefined || position.unrealized_pnl !== undefined
        ? { profit: position.profit ?? position.floating_profit ?? position.unrealized_pnl } : {}),
      ...(position.commission !== undefined ? { commission: position.commission } : {}),
      ...(position.swap !== undefined ? { swap: position.swap } : {}),
      ...(position.state !== undefined ? { state: position.state } : {}),
      ...(position.stop_loss_price !== undefined || position.stopLossPrice !== undefined
        ? { stopLossPrice: position.stop_loss_price ?? position.stopLossPrice } : {}),
      ...(position.take_profit_price !== undefined || position.takeProfitPrice !== undefined
        ? { takeProfitPrice: position.take_profit_price ?? position.takeProfitPrice } : {})
    })),
    orders: orders.map(order => ({
      ...(order.order_id !== undefined || order.orderId !== undefined || order.id !== undefined
        ? { orderId: String(order.order_id ?? order.orderId ?? order.id) } : {}),
      ...(order.position_id !== undefined || order.positionId !== undefined
        ? { positionId: String(order.position_id ?? order.positionId) } : {}),
      ...(order.order_type !== undefined || order.type !== undefined
        ? { orderType: String(order.order_type ?? order.type).toLowerCase() } : {}),
      ...(order.state !== undefined ? { state: String(order.state).toLowerCase() } : {}),
      ...(order.instrument !== undefined ? { instrument: order.instrument } : {}),
      ...(order.stop_loss_price !== undefined || order.stopLossPrice !== undefined
        ? { stopLossPrice: order.stop_loss_price ?? order.stopLossPrice } : {}),
      ...(order.take_profit_price !== undefined || order.takeProfitPrice !== undefined
        ? { takeProfitPrice: order.take_profit_price ?? order.takeProfitPrice } : {})
    }))
  };
}

const NEWS_FEED_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
const NEWS_CACHE_MS = 60 * 60 * 1000;
const NEWS_BEFORE_MS = 30 * 60 * 1000;
const NEWS_AFTER_MS = 15 * 60 * 1000;

async function economicCalendar(storage) {
  const cached = await storage.get("engine-news-calendar");
  if (cached?.events?.length && cached.fetchedAt + NEWS_CACHE_MS > Date.now()) {
    return { events: cached.events, fetchedAt: cached.fetchedAt, cached: true };
  }
  const response = await fetch(NEWS_FEED_URL, {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("Economic calendar unavailable (HTTP " + response.status + "). New entries remain blocked.");
  const data = await response.json();
  if (!Array.isArray(data) || !data.length) throw new Error("Economic calendar returned no events. New entries remain blocked.");
  const events = data.map(event => ({
    title: String(event.title || ""),
    currency: String(event.country || event.currency || "").toUpperCase(),
    impact: String(event.impact || "").toLowerCase(),
    at: Date.parse(event.date || event.datetime || "")
  })).filter(event => event.title && /^[A-Z]{3}$/.test(event.currency) &&
    ["high","medium","low","holiday"].includes(event.impact) && Number.isFinite(event.at));
  if (!events.length) throw new Error("Economic calendar data could not be validated. New entries remain blocked.");
  const fetchedAt = Date.now();
  await storage.put("engine-news-calendar", { events, fetchedAt });
  return { events, fetchedAt, cached: false };
}

function economicNewsStatus(instrument, events, now = Date.now()) {
  const symbol = String(instrument || "").toUpperCase();
  const currencies = symbol.length === 6
    ? [symbol.slice(0,3), symbol.slice(3,6)]
    : ["USD"];
  const blocked = events.filter(event => currencies.includes(event.currency) &&
    (event.impact === "high" || event.impact === "medium") &&
    now >= event.at - NEWS_BEFORE_MS && now <= event.at + NEWS_AFTER_MS);
  return {
    clear: blocked.length === 0,
    blockedEvents: blocked.map(event => ({ title: event.title, currency: event.currency, impact: event.impact, at: new Date(event.at).toISOString() }))
  };
}

async function calculatePortfolioOpenRisk({ positions, accountCurrency, equity, currentInstrument, currentConditions, host, accountId, apiKey, privateKey, storage }) {
  if (String(accountCurrency).toUpperCase() !== "USD" || !Number.isFinite(equity) || equity <= 0) return null;
  let totalRiskUsd = 0;
  const cache = await storage.get("engine-risk-conditions-cache") || {};
  for (const position of positions) {
    const side = String(position.direction || "").toLowerCase();
    const entry = Number(position.openPrice);
    const stop = Number(position.stopLossPrice);
    const lots = Number(position.volume);
    if (!["buy","sell"].includes(side) || !Number.isFinite(entry) || entry <= 0 ||
        !Number.isFinite(stop) || stop <= 0 || !Number.isFinite(lots) || lots <= 0) return null;
    const symbol = String(position.instrument || "").toUpperCase();
    let conditions = symbol === currentInstrument ? currentConditions : cache[symbol]?.value;
    if (!conditions) {
      const path = "/v1/configuration/accounts/" + encodeURIComponent(accountId) +
        "/instruments/" + encodeURIComponent(symbol) + "/conditions";
      conditions = await readExness(host, path, apiKey, privateKey);
      cache[symbol] = { value: conditions, fetchedAt: Date.now() };
    }
    const contract = Number(conditions.contract_size);
    const quote = String(conditions.quote_currency || "").toUpperCase();
    const base = String(conditions.base_currency || "").toUpperCase();
    let quoteToUsd = 1;
    if (quote !== "USD") {
      if (base !== "USD" || !["JPY","CHF","CAD"].includes(quote)) return null;
      const conversionPrice = Number(position.currentPrice || entry);
      if (!Number.isFinite(conversionPrice) || conversionPrice <= 0) return null;
      quoteToUsd = 1 / conversionPrice;
    }
    if (!Number.isFinite(contract) || contract <= 0) return null;
    totalRiskUsd += Math.abs(entry - stop) * lots * contract * quoteToUsd;
    totalRiskUsd += Math.abs(Number(position.commission || 0)) + Math.abs(Number(position.swap || 0));
  }
  await storage.put("engine-risk-conditions-cache", cache);
  return totalRiskUsd / equity * 100;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

export class PrimeBotVault {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async readAccountSnapshot(credentials) {
    const privateKey = await importExnessPrivateKey(credentials.privateKey);
    let accessHost = await this.ctx.storage.get("exness-access-host");
    if (typeof accessHost !== "string" || !accessHost) {
      const discoveryHost = trustedExnessHost(credentials.discoveryHost);
      const discoveryPath = "/v1/trading/access-point?account_id=" + encodeURIComponent(credentials.accountId);
      const discovery = await readExness(discoveryHost, discoveryPath, credentials.apiKey, privateKey);
      if (String(discovery.account_id) !== credentials.accountId || typeof discovery.access_point !== "string") {
        throw new Error("Exness discovery did not return the stored trading account.");
      }
      accessHost = trustedExnessHost(discovery.access_point);
      await this.ctx.storage.put("exness-access-host", accessHost);
    } else {
      accessHost = trustedExnessHost(accessHost);
    }
    const snapshotPath = "/v1/trading/accounts/" + encodeURIComponent(credentials.accountId) + "/snapshot";
    return normalizeBrokerSnapshot(await readExness(accessHost, snapshotPath, credentials.apiKey, privateKey));
  }

  async saveMonitorSnapshot(credentials) {
    const snapshot = await this.readAccountSnapshot(credentials);
    const monitoredAt = Date.now();
    await this.ctx.storage.put("monitor-snapshot", { ...snapshot, monitoredAt });
    await this.ctx.storage.put("monitor-last-error", null);
    return { ...snapshot, monitoredAt };
  }

  async readDealsHistory(credentials, options) {
    const { from, to, cursor, limit = 100 } = options;
    const validDate = value => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
      /^\d{4}-\d{2}-\d{2}T/.test(value);
    if ((!cursor && !validDate(from)) || (to && !validDate(to)) ||
        (from && to && Date.parse(to) <= Date.parse(from)) ||
        !Number.isInteger(limit) || limit < 1 || limit > 200 ||
        (cursor && (typeof cursor !== "string" || cursor.length > 2048))) {
      throw new Error("Provide a valid UTC from/to range or a valid Exness pagination cursor; limit must be 1–200.");
    }
    const privateKey = await importExnessPrivateKey(credentials.privateKey);
    const discoveryHost = trustedExnessHost(credentials.discoveryHost);
    const discoveryPath = "/v1/trading/access-point?account_id=" + encodeURIComponent(credentials.accountId);
    const discovery = await readExness(discoveryHost, discoveryPath, credentials.apiKey, privateKey);
    if (String(discovery.account_id) !== credentials.accountId || typeof discovery.access_point !== "string") {
      throw new Error("Exness discovery did not return the stored trading account.");
    }
    const accessHost = trustedExnessHost(discovery.access_point);
    const query = new URLSearchParams();
    if (cursor) query.set("cursor", cursor);
    else {
      query.set("from", from);
      if (to) query.set("to", to);
    }
    query.set("limit", String(limit));
    const path = "/v1/history/accounts/" + encodeURIComponent(credentials.accountId) + "/deals?" + query.toString();
    const result = await readExness(accessHost, path, credentials.apiKey, privateKey);
    if (!Array.isArray(result.items)) throw new Error("Exness deal history returned an unexpected response.");
    return {
      items: result.items,
      ...(result.next_cursor ? { nextCursor: result.next_cursor } : {}),
      ...(result.has_more !== undefined ? { hasMore: result.has_more } : {}),
      ...(result.range ? { range: result.range } : {})
    };
  }

  async runLiveExecutionCycle(credentials, requestedInstrument = null) {
    const instrument = String(requestedInstrument || await this.ctx.storage.get("engine-instrument") || "").toUpperCase();
    if (!instrument) throw new Error("No instrument is selected for automated trading.");
    const accountId = credentials.accountId;
    const privateKey = await importExnessPrivateKey(credentials.privateKey);
    let host = await this.ctx.storage.get("exness-access-host");
    if (!host) {
      await this.readAccountSnapshot(credentials);
      host = await this.ctx.storage.get("exness-access-host");
    }
    host = trustedExnessHost(host);
    const basePath = "/v1/trading/accounts/" + encodeURIComponent(accountId);
    const accountPath = "/v1/configuration/accounts/" + encodeURIComponent(accountId) + "/account";
    const accountCache = await this.ctx.storage.get("engine-account-cache");
    let account = accountCache?.expiresAt > Date.now() ? accountCache.value : null;
    if (!account) {
      account = await readExness(host, accountPath, credentials.apiKey, privateKey);
      await this.ctx.storage.put("engine-account-cache", { value: account, expiresAt: Date.now() + 60_000 });
    }
    const accountCurrency = String(account.settings?.currency ?? account.currency ?? "").toUpperCase();
    if (accountCurrency !== "USD") throw new Error("Automated cash-risk execution requires a USD-denominated Exness account.");
    const snapshotRaw = await readExness(host, basePath + "/snapshot", credentials.apiKey, privateKey);
    let snapshot = normalizeBrokerSnapshot(snapshotRaw);
    const currentPositions = snapshot.openPositions;
    let managedIds = await this.ctx.storage.get("engine-position-ids") || [];
    const equity = Number(snapshot.accountState?.equity);
    const utcDay = new Date().toISOString().slice(0,10);
    let dailyBaseline = await this.ctx.storage.get("engine-daily-equity-baseline");
    if (!dailyBaseline || dailyBaseline.day !== utcDay) {
      if (!Number.isFinite(equity) || equity <= 0) throw new Error("Verified account equity is unavailable; daily loss protection blocks new entries.");
      dailyBaseline = { day: utcDay, equity, recordedAt: new Date().toISOString() };
      await this.ctx.storage.put("engine-daily-equity-baseline", dailyBaseline);
    }
    const dailyLossPercent = Number.isFinite(equity) && dailyBaseline.equity > 0
      ? Math.max(0, (dailyBaseline.equity - equity) / dailyBaseline.equity * 100) : null;
    const pending = await this.ctx.storage.get("engine-pending-operation");

    if (pending) {
      if (!pending.operationId) {
        throw new Error("An Exness order request has an unknown outcome and no operation ID. PrimeBot has blocked duplicate entries for manual broker reconciliation; it will not guess whether the order opened.");
      } else {
        const operationPath = basePath + "/operations/" + encodeURIComponent(pending.operationId);
        const operation = await readExness(host, operationPath, credentials.apiKey, privateKey);
        const status = String(operation.status ?? operation.operation?.status ?? "").toLowerCase();
        if (status === "pending") throw new Error("Exness is still processing the previous order; duplicate entries are blocked.");
        if (status === "rejected" || status === "failed") {
          await this.ctx.storage.delete("engine-pending-operation");
          await this.ctx.storage.put("engine-entry-retry-at", Date.now() + 60_000);
          await this.ctx.storage.put("engine-last-error", "Exness " + status + " the previous order: " + String(operation.error_message || operation.error_code || "no reason supplied"));
          throw new Error("Exness " + status + " the previous order. No duplicate was submitted.");
        }
        if (status !== "confirmed") throw new Error("Exness returned an unknown operation status. New entries are blocked.");
        const refreshed = normalizeBrokerSnapshot(await readExness(host, basePath + "/snapshot", credentials.apiKey, privateKey));
        const baseline = new Set(pending.baselinePositionIds || []);
        const pendingInstrument = String(pending.instrument || instrument).toUpperCase();
        const found = refreshed.openPositions.filter(p => !baseline.has(p.positionId) &&
          p.instrument === pendingInstrument && p.direction === pending.side && p.volume === "0.01");
        if (!found.length) throw new Error("Exness confirmed the operation but the new position is not yet visible in the account snapshot. New entries are blocked pending reconciliation.");
        if (found.some(p => !Number.isFinite(Number(p.stopLossPrice)) || Number(p.stopLossPrice) <= 0)) {
          await this.ctx.storage.put("entry-lock", true);
          await this.ctx.storage.put("entry-lock-reason", "Exness did not confirm a broker-side initial stop-loss for a newly opened position.");
          throw new Error("A newly opened position has no confirmed broker-side stop-loss. New entries are locked; inspect the position in Exness immediately.");
        }
        managedIds = [...new Set([...managedIds, ...found.map(p => p.positionId)])];
        await this.ctx.storage.put("engine-position-ids", managedIds);
        const positionRisk = await this.ctx.storage.get("engine-position-risk") || {};
        const peaksAtEntry = await this.ctx.storage.get("engine-trailing-peaks") || {};
        for (const opened of found) {
          const entryPrice = Number(opened.openPrice);
          const initialStop = Number(opened.stopLossPrice);
          if (Number.isFinite(entryPrice) && entryPrice > 0 && Number.isFinite(initialStop) && initialStop > 0) {
            positionRisk[opened.positionId] = Math.abs(entryPrice - initialStop);
            peaksAtEntry[opened.positionId] = entryPrice;
          }
        }
        await this.ctx.storage.put("engine-position-risk", positionRisk);
        await this.ctx.storage.put("engine-trailing-peaks", peaksAtEntry);
        if (pending.signalKey) await this.ctx.storage.put("engine-last-signal:" + pendingInstrument, pending.signalKey);
        await this.ctx.storage.delete("engine-pending-operation");
        snapshot = refreshed;
      }
    }

    const currentIds = new Set(snapshot.openPositions.map(p => p.positionId));
    const closedIds = managedIds.filter(id => !currentIds.has(id));
    if (closedIds.length) {
      const startedAt = await this.ctx.storage.get("engine-started-at");
      if (!startedAt) throw new Error("Bot trade history start time is missing; new entries are blocked.");
      const allDeals = [];
      let cursor = null;
      let pages = 0;
      let hasMore = true;
      while (hasMore) {
        if (++pages > 50) throw new Error("Bot trade reconciliation exceeded 50 history pages; new entries are blocked.");
        const query = new URLSearchParams(cursor
          ? { cursor, limit: "200" }
          : { from: startedAt, to: new Date().toISOString(), limit: "200" });
        const path = "/v1/history/accounts/" + encodeURIComponent(accountId) + "/deals?" + query.toString();
        const page = await readExness(host, path, credentials.apiKey, privateKey);
        if (!Array.isArray(page.items)) throw new Error("Exness returned invalid deal history for closed bot positions.");
        allDeals.push(...page.items);
        hasMore = page.has_more === true;
        cursor = page.next_cursor || null;
        if (hasMore && !cursor) throw new Error("Exness deal history omitted its next cursor; new entries are blocked.");
      }
      const closedDeals = allDeals.filter(item => closedIds.includes(String((item?.deal || item)?.position_id || "")));
      const reconciled = reconcileClosedPositions(closedDeals, { accountCurrency, historyComplete: true });
      if (!reconciled.complete || reconciled.positions.length !== closedIds.length) {
        await this.ctx.storage.put("entry-lock", true);
        await this.ctx.storage.put("entry-lock-reason", "A bot position closed but Exness deal history could not fully reconcile it. New entries are blocked.");
        throw new Error("Closed bot positions could not be fully reconciled from Exness deal history. New entries are locked.");
      }
      let streak = Number(await this.ctx.storage.get("loss-streak") || 0);
      for (const position of [...reconciled.positions].sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt))) {
        if (Number(position.netProfit) < 0) streak += 1;
        else streak = 0;
      }
      await this.ctx.storage.put("loss-streak", streak);
      if (streak >= 3) {
        await this.ctx.storage.put("entry-lock", true);
        await this.ctx.storage.put("entry-lock-reason", "Three consecutive losing bot positions were confirmed by Exness deal history.");
        await this.ctx.storage.put("entry-lock-at", new Date().toISOString());
      }
      managedIds = managedIds.filter(id => !closedIds.includes(id));
      await this.ctx.storage.put("engine-position-ids", managedIds);
    }

    const locked = (await this.ctx.storage.get("entry-lock")) === true;
    const retryAt = Number(await this.ctx.storage.get("engine-entry-retry-at") || 0);
    if (retryAt > Date.now()) throw new Error("New entries are paused after an Exness rejection until " + new Date(retryAt).toISOString() + ".");
    if (retryAt) await this.ctx.storage.delete("engine-entry-retry-at");
    const conditionsPath = "/v1/configuration/accounts/" + encodeURIComponent(accountId) +
      "/instruments/" + encodeURIComponent(instrument) + "/conditions";
    const conditionsCache = await this.ctx.storage.get("engine-conditions-cache");
    let conditions = conditionsCache?.instrument === instrument && conditionsCache.expiresAt > Date.now()
      ? conditionsCache.value : null;
    if (!conditions) {
      conditions = await readExness(host, conditionsPath, credentials.apiKey, privateKey);
      await this.ctx.storage.put("engine-conditions-cache", { instrument, value: conditions, expiresAt: Date.now() + 600_000 });
    }
    const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const fetchCandles = async timeframe => {
      const path = "/v1/market-data/accounts/" + encodeURIComponent(accountId) + "/candles?" +
        "instrument=" + encodeURIComponent(instrument) + "&timeframe=" + timeframe +
        "&price_type=bid&from=" + encodeURIComponent(from) + "&count=-210";
      const data = await readExness(host, path, credentials.apiKey, privateKey);
      return data.candles ?? data.payload?.candles;
    };
    const [trendCandles, setupCandles, entryCandles] = await Promise.all([
      fetchCandles("M15"), fetchCandles("M5"), fetchCandles("M1")
    ]);
    let analysis = null;
    let analysisError = null;
    try {
      analysis = analyzeMultiTimeframe({ trendCandles, setupCandles, entryCandles });
    } catch (error) {
      analysisError = error.message || "Multi-timeframe entry analysis unavailable.";
    }
    // Position protection is independent of entry-signal availability.
    let managementAtr = analysis?.atr ?? null;
    if (!managementAtr) {
      try { managementAtr = analyzeCandles(setupCandles, "M5").atr; }
      catch { managementAtr = null; }
    }
    const timeframe = "M15/M5/M1";
    const quoteFrom = new Date(Date.now() - 120000).toISOString();
    const quotePath = "/v1/market-data/accounts/" + encodeURIComponent(accountId) + "/candles?" +
      "instrument=" + encodeURIComponent(instrument) + "&timeframe=M1&price_type=both&from=" +
      encodeURIComponent(quoteFrom) + "&count=1";
    const quote = currentCandleQuote(await readExness(host, quotePath, credentials.apiKey, privateKey));

    // Reconcile any previously acknowledged trailing-stop update before considering another.
    const trailingPending = await this.ctx.storage.get("engine-trailing-pending");
    if (trailingPending) {
      if (!trailingPending.operationId) throw new Error("A trailing-stop update has an unknown Exness outcome. Further stop updates are blocked pending broker reconciliation.");
      const op = await readExness(host, basePath + "/operations/" + encodeURIComponent(trailingPending.operationId), credentials.apiKey, privateKey);
      const opStatus = String(op.status ?? op.operation?.status ?? "").toLowerCase();
      if (opStatus === "pending") throw new Error("Exness is still processing the trailing-stop update; duplicate updates are blocked.");
      if (opStatus === "rejected" || opStatus === "failed") {
        await this.ctx.storage.delete("engine-trailing-pending");
        await this.ctx.storage.put("engine-last-error", "Exness " + opStatus + " a trailing-stop update: " + String(op.error_message || op.error_code || "no reason supplied"));
        throw new Error("Exness " + opStatus + " the trailing-stop update. The existing broker stop remains in place.");
      }
      if (opStatus !== "confirmed") throw new Error("Exness returned an unknown trailing-stop operation status; further updates are blocked.");
      snapshot = normalizeBrokerSnapshot(await readExness(host, basePath + "/snapshot", credentials.apiKey, privateKey));
      const confirmed = snapshot.orders.find(o => o.orderId === trailingPending.orderId &&
        o.positionId === trailingPending.positionId && Number(o.stopLossPrice) === Number(trailingPending.stopLossPrice));
      if (!confirmed) throw new Error("Exness confirmed the trailing-stop operation but the updated stop is not visible yet. Further updates are blocked.");
      await this.ctx.storage.delete("engine-trailing-pending");
    }

    const liveManagedIds = new Set(managedIds);
    const peaks = await this.ctx.storage.get("engine-trailing-peaks") || {};
    const trailingStates = await this.ctx.storage.get("engine-trailing-status") || {};
    let trailingUpdated = false;
    for (const position of snapshot.openPositions) {
      if (!liveManagedIds.has(position.positionId) || position.instrument !== instrument) continue;
      const side = String(position.direction || "").toLowerCase();
      const state = { positionId: position.positionId, instrument, side, active: false, status: "waiting-for-profit-threshold", stopLossPrice: position.stopLossPrice ?? null, checkedAt: new Date().toISOString() };
      trailingStates[position.positionId] = state;
      if (!["buy", "sell"].includes(side)) { state.status = "unsupported-position-side"; continue; }
      const entry = Number(position.openPrice);
      if (!Number.isFinite(entry) || entry <= 0) { state.status = "missing-entry-price"; continue; }
      const market = side === "buy" ? quote.bid : quote.ask;
      const priorPeak = Number(peaks[position.positionId]);
      const bestPrice = side === "buy"
        ? Math.max(entry, Number.isFinite(priorPeak) ? priorPeak : entry, market)
        : Math.min(entry, Number.isFinite(priorPeak) && priorPeak > 0 ? priorPeak : entry, market);
      peaks[position.positionId] = bestPrice;
      const riskMap = await this.ctx.storage.get("engine-position-risk") || {};
      const stopNow = Number(position.stopLossPrice);
      if (!riskMap[position.positionId] && Number.isFinite(stopNow) && stopNow > 0) {
        riskMap[position.positionId] = Math.abs(entry - stopNow);
        await this.ctx.storage.put("engine-position-risk", riskMap);
      }
      const initialRisk = Number(riskMap[position.positionId]);
      const costsUsd = Math.max(0, Math.abs(Number(position.commission || 0)) +
        Math.abs(Number(position.swap || 0)) + Math.abs(Number(position.storage_fee || 0)));
      const trail = calculateRBasedTrailingStopPrice({
        side, entryPrice: entry, marketPrice: market, currentStop: position.stopLossPrice,
        initialRiskDistance: initialRisk, atr: managementAtr, costsUsd,
        volume: position.volume, conditions, accountCurrency
      });
      state.bestPrice = bestPrice;
      state.rMultiple = trail.r ?? null;
      state.mode = trail.mode ?? null;
      if (!trail.active) { state.status = trail.reason || "waiting-for-profit-threshold"; continue; }
      state.active = true;
      const linked = snapshot.orders.find(order => order.orderType === "sltp" &&
        ["placed","active","open","accepted"].includes(order.state) && order.positionId === position.positionId && order.orderId);
      if (!linked) { state.status = "missed-no-linked-broker-stop-order"; state.error = "Broker SL order was not found; PrimeBot will recheck on the next cycle."; continue; } // Keep original broker protection.
      const oldStop = Number(linked.stopLossPrice ?? position.stopLossPrice);
      const nextStop = Number(trail.stopLossPrice);
      const improves = Number.isFinite(oldStop) && oldStop > 0 &&
        (side === "buy" ? nextStop > oldStop : nextStop < oldStop);
      if (!improves) { state.status = "active-no-improvement"; continue; }
      state.status = "update-requested";
      const ack = await mutateExness(host, "PATCH", basePath + "/orders/" + encodeURIComponent(linked.orderId),
        credentials.apiKey, privateKey, { stop_loss_price: trail.stopLossPrice }, "primebot-trail-" + crypto.randomUUID());
      const operationId = String(ack.operation_id || "");
      await this.ctx.storage.put("engine-trailing-pending", {
        operationId: /^\d{1,20}$/.test(operationId) ? operationId : null,
        orderId: linked.orderId, positionId: position.positionId,
        stopLossPrice: trail.stopLossPrice, requestedAt: new Date().toISOString()
      });
      if (!/^\d{1,20}$/.test(operationId)) throw new Error("Exness accepted a trailing-stop update without a usable operation ID. Further updates are blocked pending reconciliation.");
      const op = await readExness(host, basePath + "/operations/" + encodeURIComponent(operationId), credentials.apiKey, privateKey);
      const opStatus = String(op.status ?? op.operation?.status ?? "").toLowerCase();
      if (opStatus === "confirmed") {
        const refreshed = normalizeBrokerSnapshot(await readExness(host, basePath + "/snapshot", credentials.apiKey, privateKey));
        const confirmed = refreshed.orders.find(o => o.orderId === linked.orderId &&
          o.positionId === position.positionId && Number(o.stopLossPrice) === nextStop);
        if (!confirmed) throw new Error("Exness confirmed a trailing-stop update but the broker snapshot has not reflected it yet.");
        snapshot = refreshed;
        state.status = "active-confirmed";
        state.stopLossPrice = trail.stopLossPrice;
        state.confirmedAt = new Date().toISOString();
        await this.ctx.storage.delete("engine-trailing-pending");
      } else if (opStatus === "rejected" || opStatus === "failed") {
        state.status = "update-rejected";
        state.error = String(op.error_message || op.error_code || "no reason supplied");
        await this.ctx.storage.delete("engine-trailing-pending");
        throw new Error("Exness " + opStatus + " the trailing-stop update: " + String(op.error_message || op.error_code || "no reason supplied"));
      } else {
        state.status = "update-pending-confirmation";
        throw new Error("Exness accepted the trailing-stop update; confirmation is pending and duplicate updates are blocked.");
      }
      trailingUpdated = true;
    }
    const remainingPeakIds = new Set(snapshot.openPositions.filter(p => liveManagedIds.has(p.positionId)).map(p => p.positionId));
    const riskMap = await this.ctx.storage.get("engine-position-risk") || {};
    for (const id of Object.keys(peaks)) if (!remainingPeakIds.has(id)) delete peaks[id];
    for (const id of Object.keys(trailingStates)) if (!remainingPeakIds.has(id)) delete trailingStates[id];
    for (const id of Object.keys(riskMap)) if (!remainingPeakIds.has(id)) delete riskMap[id];
    await this.ctx.storage.put("engine-position-risk", riskMap);
    await this.ctx.storage.put("engine-trailing-peaks", peaks);
    await this.ctx.storage.put("engine-trailing-status", trailingStates);

    let newsClear = false;
    let newsBlockedEvents = [];
    let newsError = null;
    try {
      const calendar = await economicCalendar(this.ctx.storage);
      const news = economicNewsStatus(instrument, calendar.events);
      newsClear = news.clear;
      newsBlockedEvents = news.blockedEvents;
    } catch (error) {
      newsError = error.message || "Economic calendar unavailable.";
    }
    let portfolioOpenRiskPercent = null;
    try {
      portfolioOpenRiskPercent = await calculatePortfolioOpenRisk({
        positions: snapshot.openPositions, accountCurrency, equity, currentInstrument: instrument,
        currentConditions: conditions, host, accountId, apiKey: credentials.apiKey,
        privateKey, storage: this.ctx.storage
      });
    } catch { portfolioOpenRiskPercent = null; }

    const signalKey = analysis?.signal && analysis.signal !== "WAIT" && analysis.candleTime
      ? instrument + ":" + analysis.signal + ":" + String(analysis.candleTime) : null;
    const sameInstrumentManagedOpen = snapshot.openPositions.some(position =>
      position.instrument === instrument && managedIds.includes(position.positionId));
    const duplicateSignal = sameInstrumentManagedOpen &&
      signalKey && await this.ctx.storage.get("engine-last-signal:" + instrument) === signalKey;
    const plan = buildLiveEntryPlan({
      instrument, analysis: duplicateSignal ? { signal: "WAIT", reason: "This completed M1 signal has already been executed." } : analysis,
      positions: snapshot.openPositions,
      accountCurrency, accountTradeMode: account.trade_mode,
      accountStatus: account.account_status, instrumentTradeMode: conditions.trade_mode,
      conditions, bid: quote.bid, ask: quote.ask,
      lossStreak: Number(await this.ctx.storage.get("loss-streak") || 0),
      entryLocked: locked, pendingOperation: false, globalMaxPositions: 5,
      newsClear, dailyLossPercent, portfolioOpenRiskPercent
    });

    if (plan.allowed && plan.orders.length) {
      for (const order of plan.orders) {
        const idempotencyKey = "primebot-" + crypto.randomUUID();
        const baselinePositionIds = snapshot.openPositions.map(p => p.positionId);
        await this.ctx.storage.put("engine-pending-operation", {
          action: "open", instrument, side: order.side, idempotencyKey, signalKey,
          baselinePositionIds, requestedAt: new Date().toISOString()
        });
        let ack;
        try {
          ack = await mutateExness(host, "POST", basePath + "/positions", credentials.apiKey, privateKey, {
            instrument, side: order.side, volume: order.volume,
            stop_loss_price: order.stop_loss_price,
            ...(order.take_profit_price ? { take_profit_price: order.take_profit_price } : {})
          }, idempotencyKey);
        } catch (error) {
          if (error.status) {
            await this.ctx.storage.delete("engine-pending-operation");
            await this.ctx.storage.put("engine-entry-retry-at", Date.now() + 60_000);
          }
          throw error;
        }
        const operationId = String(ack.operation_id || "");
        if (!/^\d{1,20}$/.test(operationId)) {
          await this.ctx.storage.put("engine-pending-operation", {
            action: "open", instrument, side: order.side, idempotencyKey, signalKey,
            baselinePositionIds, requestedAt: new Date().toISOString(), uncertain: true
          });
          throw new Error("Exness accepted an order request without a usable operation ID. Duplicate entries are blocked pending snapshot reconciliation.");
        }
        const pendingRecord = {
          action: "open", instrument, side: order.side, idempotencyKey,
          operationId, baselinePositionIds, signalKey, requestedAt: new Date().toISOString()
        };
        await this.ctx.storage.put("engine-pending-operation", pendingRecord);
        const operation = await readExness(host, basePath + "/operations/" + encodeURIComponent(operationId), credentials.apiKey, privateKey);
        const operationStatus = String(operation.status ?? operation.operation?.status ?? "").toLowerCase();
        if (operationStatus !== "confirmed") {
          if (operationStatus === "rejected" || operationStatus === "failed") {
            await this.ctx.storage.delete("engine-pending-operation");
            throw new Error("Exness " + operationStatus + " a live order: " + String(operation.error_message || operation.error_code || "no reason supplied"));
          }
          throw new Error("Exness accepted a live order but has not confirmed it yet. PrimeBot will verify it before sending another order.");
        }
        const refreshed = normalizeBrokerSnapshot(await readExness(host, basePath + "/snapshot", credentials.apiKey, privateKey));
        const baseline = new Set(baselinePositionIds);
        const found = refreshed.openPositions.filter(p => !baseline.has(p.positionId) &&
          p.instrument === instrument && p.direction === order.side && p.volume === order.volume);
        if (!found.length) throw new Error("Exness confirmed the order, but the position is not yet visible in the account snapshot. New entries are blocked pending reconciliation.");
        if (found.some(p => !Number.isFinite(Number(p.stopLossPrice)) || Number(p.stopLossPrice) <= 0)) {
          await this.ctx.storage.put("entry-lock", true);
          await this.ctx.storage.put("entry-lock-reason", "Exness did not confirm a broker-side initial stop-loss for a newly opened position.");
          throw new Error("A newly opened position has no confirmed broker-side stop-loss. New entries are locked; inspect the position in Exness immediately.");
        }
        managedIds = [...new Set([...managedIds, ...found.map(p => p.positionId)])];
        await this.ctx.storage.put("engine-position-ids", managedIds);
        const positionRisk = await this.ctx.storage.get("engine-position-risk") || {};
        const peaksAtEntry = await this.ctx.storage.get("engine-trailing-peaks") || {};
        for (const opened of found) {
          const entryPrice = Number(opened.openPrice);
          const initialStop = Number(opened.stopLossPrice);
          if (Number.isFinite(entryPrice) && entryPrice > 0 && Number.isFinite(initialStop) && initialStop > 0) {
            positionRisk[opened.positionId] = Math.abs(entryPrice - initialStop);
            peaksAtEntry[opened.positionId] = entryPrice;
          }
        }
        await this.ctx.storage.put("engine-position-risk", positionRisk);
        await this.ctx.storage.put("engine-trailing-peaks", peaksAtEntry);
        if (signalKey) await this.ctx.storage.put("engine-last-signal:" + instrument, signalKey);
        await this.ctx.storage.delete("engine-pending-operation");
        snapshot = refreshed;
      }
    }

    await this.ctx.storage.put("monitor-snapshot", { ...snapshot, monitoredAt: Date.now() });
    await this.ctx.storage.put("engine-last-cycle", {
      at: new Date().toISOString(), instrument, timeframe, signal: analysis?.signal || "WAIT",
      analysisError,
      trend: analysis?.signal || "WAIT",
      openPositions: snapshot.openPositions.filter(p => p.instrument === instrument).length,
      managedPositions: managedIds.length, planReason: plan.reason, dailyLossPercent,
      portfolioOpenRiskPercent, newsClear, newsBlockedEvents, newsError
    });
    await this.ctx.storage.delete("engine-last-error");
    return { instrument, analysis, quote, plan, openPositions: snapshot.openPositions };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const aad = this.ctx.id.toString();
    if (request.method === "GET" && url.pathname === "/status") {
      const envelope = await this.ctx.storage.get("credentials");
      const state = await this.ctx.storage.get("bot-state") || "stopped";
      return json({
        credentialsStored: Boolean(envelope),
        accountId: envelope ? await this.ctx.storage.get("credential-account-id") || null : null,
        backgroundState: state,
        monitorActive: state === "monitoring",
        monitorIntervalMs: MONITOR_INTERVAL_MS,
        executionIntervalMs: EXECUTION_INTERVAL_MS,
        lastSnapshot: await this.ctx.storage.get("monitor-snapshot") || null,
        lastMonitorError: await this.ctx.storage.get("monitor-last-error") || null,
        lossStreak: await this.ctx.storage.get("loss-streak") || 0,
        entryLocked: (await this.ctx.storage.get("entry-lock")) === true,
        entryLockReason: await this.ctx.storage.get("entry-lock-reason") || null,
        executionEnabled: state === "trading",
        engine: state === "trading" ? "exness-live-execution" : "read-only-background-monitor",
        selectedInstrument: await this.ctx.storage.get("engine-instrument") || null,
        lastExecutionCycle: await this.ctx.storage.get("engine-last-cycle") || null,
        lastExecutionResult: await this.ctx.storage.get("engine-last-result") || null,
        lastExecutionError: await this.ctx.storage.get("engine-last-error") || null,
        pendingOperation: Boolean(await this.ctx.storage.get("engine-pending-operation")),
        managedPositionIds: await this.ctx.storage.get("engine-position-ids") || [],
        trailingStops: Object.values(await this.ctx.storage.get("engine-trailing-status") || {}),
        trailingUpdatePending: Boolean(await this.ctx.storage.get("engine-trailing-pending")),
        entryRetryAt: await this.ctx.storage.get("engine-entry-retry-at") || null
      });
    }
    if (request.method === "PUT" && url.pathname === "/credentials") {
      let credentials;
      try { credentials = await request.json(); }
      catch { return json({ error: "Invalid credential payload." }, 400); }
      const accountId = String(credentials.accountId || "").trim();
      const apiKey = String(credentials.apiKey || "").trim();
      const privateKey = String(credentials.privateKey || "").trim();
      const discoveryHost = String(credentials.discoveryHost || "").trim();
      if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) ||
          !privateKey || privateKey.length > 4096 ||
          !( /^[0-9a-fA-F]{128}$/.test(privateKey) || privateKey.startsWith("-----BEGIN PRIVATE KEY-----") ) ||
          discoveryHost.length > 255) {
        return json({ error: "Invalid Exness credentials; nothing was stored." }, 400);
      }
      if (!this.env.PRIMEBOT_ENCRYPTION_KEY) return json({ error: "Secure background storage is not configured." }, 503);
      try {
        trustedExnessHost(discoveryHost);
        const envelope = await encryptCredentials({ accountId, apiKey, privateKey, discoveryHost }, this.env.PRIMEBOT_ENCRYPTION_KEY, aad);
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.put("credentials", envelope);
        await this.ctx.storage.put("credential-account-id", accountId);
        await this.ctx.storage.put("bot-state", "stopped");
        await this.ctx.storage.delete("monitor-snapshot");
        await this.ctx.storage.delete("monitor-last-error");
        await this.ctx.storage.delete("exness-access-host");
        await this.ctx.storage.delete("monitor-rate-limit-count");
        await this.ctx.storage.delete("monitor-next-retry-at");
        await this.ctx.storage.delete("engine-instrument");
        await this.ctx.storage.delete("engine-position-ids");
        await this.ctx.storage.delete("engine-pending-operation");
        await this.ctx.storage.delete("engine-started-at");
        await this.ctx.storage.delete("engine-last-cycle");
        await this.ctx.storage.delete("engine-last-error");
        await this.ctx.storage.delete("engine-account-cache");
        await this.ctx.storage.delete("engine-conditions-cache");
        await this.ctx.storage.delete("engine-entry-retry-at");
        return json({ stored: true, encrypted: true, executionEnabled: false });
      } catch {
        return json({ error: "Could not encrypt and store the Exness credentials." }, 503);
      }
    }
    if (request.method === "DELETE" && url.pathname === "/credentials") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.delete("credentials");
      await this.ctx.storage.delete("credential-account-id");
      await this.ctx.storage.delete("monitor-snapshot");
      await this.ctx.storage.delete("monitor-last-error");
      await this.ctx.storage.delete("exness-access-host");
      await this.ctx.storage.delete("monitor-rate-limit-count");
      await this.ctx.storage.delete("monitor-next-retry-at");
      await this.ctx.storage.delete("engine-instrument");
      await this.ctx.storage.delete("engine-position-ids");
      await this.ctx.storage.delete("engine-pending-operation");
      await this.ctx.storage.delete("engine-started-at");
      await this.ctx.storage.delete("engine-last-cycle");
      await this.ctx.storage.delete("engine-last-error");
      await this.ctx.storage.delete("engine-account-cache");
      await this.ctx.storage.delete("engine-conditions-cache");
      await this.ctx.storage.delete("engine-entry-retry-at");
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ deleted: true, backgroundState: "stopped" });
    }
    if (request.method === "GET" && url.pathname === "/entry-permission") {
      const locked = (await this.ctx.storage.get("entry-lock")) === true;
      return json({
        allowed: !locked,
        locked,
        lossStreak: await this.ctx.storage.get("loss-streak") || 0,
        reason: await this.ctx.storage.get("entry-lock-reason") || null
      });
    }

    if (request.method === "POST" && url.pathname === "/loss-streak/reset") {
      let input;
      try { input = await request.json(); } catch { return json({ error: "Confirmation payload is required." }, 400); }
      if (input.confirmReset !== true) return json({ error: "Explicit confirmation is required to reset the loss lockout." }, 403);
      await this.ctx.storage.put("loss-streak", 0);
      await this.ctx.storage.put("entry-lock", false);
      await this.ctx.storage.delete("entry-lock-reason");
      await this.ctx.storage.put("loss-streak-reset-at", new Date().toISOString());
      return json({ reset: true, lossStreak: 0, entryLocked: false });
    }

    if (request.method === "POST" && url.pathname === "/loss-streak/reconcile") {
      const envelope = await this.ctx.storage.get("credentials");
      if (!envelope) return json({ error: "Save encrypted Exness credentials before reconciling closed trades." }, 409);
      if (!this.env.PRIMEBOT_ENCRYPTION_KEY) return json({ error: "Secure background storage is not configured." }, 503);
      try {
        const input = await request.json();
        const validDate = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);
        if (!validDate(input.from) || (input.to && !validDate(input.to)) ||
            (input.to && Date.parse(input.to) <= Date.parse(input.from))) {
          return json({ error: "Provide a valid UTC from date and optional later to date covering the complete trade history." }, 400);
        }
        const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, aad);
        const privateKey = await importExnessPrivateKey(credentials.privateKey);
        const discoveryHost = trustedExnessHost(credentials.discoveryHost);
        const discoveryPath = "/v1/trading/access-point?account_id=" + encodeURIComponent(credentials.accountId);
        const discovery = await readExness(discoveryHost, discoveryPath, credentials.apiKey, privateKey);
        if (String(discovery.account_id) !== credentials.accountId || typeof discovery.access_point !== "string") {
          throw new Error("Exness discovery did not return the stored trading account.");
        }
        const accessHost = trustedExnessHost(discovery.access_point);
        const accountPath = "/v1/configuration/accounts/" + encodeURIComponent(credentials.accountId) + "/account";
        const account = await readExness(accessHost, accountPath, credentials.apiKey, privateKey);
        const accountCurrency = String(account.settings?.currency ?? account.currency ?? "").toUpperCase();
        if (!/^[A-Z]{3}$/.test(accountCurrency)) throw new Error("Exness account currency could not be verified.");

        const limitsPath = "/v1/configuration/accounts/" + encodeURIComponent(credentials.accountId) + "/limits";
        const limitsResponse = await readExness(accessHost, limitsPath, credentials.apiKey, privateKey);
        const methods = limitsResponse.limits?.rest?.methods;
        const dealHistoryMethod = Array.isArray(methods)
          ? methods.find(method => method.api_operation_id === "getDealsHistory")
          : null;
        const historyLimits = dealHistoryMethod?.limits;
        const historyAgeDays = Number(historyLimits?.history_age_days);
        const historyRangeDays = Number(historyLimits?.history_range_days);
        if (!Number.isFinite(historyAgeDays) || historyAgeDays <= 0 ||
            !Number.isFinite(historyRangeDays) || historyRangeDays <= 0) {
          throw new Error("Exness did not return the account's deal-history age and range limits. No reconciliation was performed.");
        }

        const requestedFrom = Date.parse(input.from);
        const now = Date.now();
        const requestedTo = input.to ? Date.parse(input.to) : now;
        const oldestAllowed = now - historyAgeDays * 86400000;
        if (requestedFrom < oldestAllowed) {
          const earliest = new Date(oldestAllowed).toISOString();
          throw new Error("The selected start date is older than this Exness account's history limit (" +
            historyAgeDays + " days). Start at or after " + earliest + " UTC. Older trades cannot be fetched through this API.");
        }
        if (requestedTo > now || requestedFrom >= now) {
          throw new Error("The history end must not be in the future, and the start must be earlier than the current time.");
        }
        if (requestedTo <= requestedFrom) {
          throw new Error("The history end must be later than the start.");
        }

        const allDeals = [];
        let pages = 0;
        const maxPages = 500;
        const maxWindowMs = historyRangeDays * 86400000;
        let windowFrom = requestedFrom;
        while (windowFrom < requestedTo) {
          const windowTo = Math.min(windowFrom + maxWindowMs, requestedTo);
          let cursor = null;
          let hasMore = true;
          while (hasMore) {
            if (++pages > maxPages) {
              throw new Error("Deal history exceeded the safe 500-page reconciliation limit. Narrow the date range and retry; no lockout decision was changed.");
            }
            const query = new URLSearchParams(cursor
              ? { cursor, limit: "200" }
              : { from: new Date(windowFrom).toISOString(), to: new Date(windowTo).toISOString(), limit: "200" });
            const path = "/v1/history/accounts/" + encodeURIComponent(credentials.accountId) + "/deals?" + query.toString();
            const page = await readExness(accessHost, path, credentials.apiKey, privateKey);
            if (!Array.isArray(page.items)) throw new Error("Exness returned an invalid deal-history page.");
            allDeals.push(...page.items);
            hasMore = page.has_more === true;
            cursor = page.next_cursor || null;
            if (hasMore && !cursor) throw new Error("Exness indicated more deal history but supplied no pagination cursor.");
          }
          windowFrom = windowTo;
        }

        const result = reconcileClosedPositions(allDeals, { accountCurrency, historyComplete: true });
        const processedIds = [...new Set(allDeals.map(item => String((item?.deal || item)?.deal_id || "")).filter(Boolean))];
        await this.ctx.storage.put("processed-deal-ids", processedIds.slice(-10000));
        await this.ctx.storage.put("loss-streak-last-reconcile", {
          reconciledAt: new Date().toISOString(), from: input.from, to: input.to || null,
          pages, dealCount: allDeals.length, accountCurrency,
          complete: result.complete, consecutiveLosses: result.consecutiveLosses,
          unresolved: result.unresolved
        });
        if (!result.complete) {
          return json({ reconciled: false, entryLocked: (await this.ctx.storage.get("entry-lock")) === true,
            error: "History contains unresolved position records; no new lockout decision was made.",
            reconciliation: result });
        }
        await this.ctx.storage.put("loss-streak", result.consecutiveLosses);
        if (result.lockoutRequired) {
          await this.ctx.storage.put("entry-lock", true);
          await this.ctx.storage.put("entry-lock-reason", "Three or more consecutive fully closed losing positions confirmed by Exness deal history.");
          await this.ctx.storage.put("entry-lock-at", new Date().toISOString());
        }
        return json({
          reconciled: true, entryLocked: (await this.ctx.storage.get("entry-lock")) === true,
          lossStreak: result.consecutiveLosses, lockoutRequired: result.lockoutRequired,
          positions: result.positions, unresolved: result.unresolved,
          dealCount: allDeals.length, pages
        });
      } catch (error) {
        return json({ error: error.message || "Could not reconcile Exness deal history." }, 502);
      }
    }

    if (request.method === "POST" && url.pathname === "/history/deals") {
      const envelope = await this.ctx.storage.get("credentials");
      if (!envelope) return json({ error: "Save encrypted Exness credentials before requesting deal history." }, 409);
      if (!this.env.PRIMEBOT_ENCRYPTION_KEY) return json({ error: "Secure background storage is not configured." }, 503);
      try {
        const input = await request.json();
        const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, aad);
        return json(await this.readDealsHistory(credentials, input));
      } catch (error) {
        return json({ error: error.message || "Could not retrieve Exness deal history." }, 400);
      }
    }

    if (request.method === "POST" && url.pathname === "/monitor/start") {
      if (await this.ctx.storage.get("bot-state") === "trading") return json({ started: false, error: "Live auto trading is active. Use Stop auto trading to stop new entries." }, 409);
      const envelope = await this.ctx.storage.get("credentials");
      if (!envelope) return json({ started: false, error: "Save encrypted Exness credentials before starting background monitoring." }, 409);
      if (!this.env.PRIMEBOT_ENCRYPTION_KEY) return json({ started: false, error: "Secure background storage is not configured." }, 503);
      try {
        const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, aad);
        const snapshot = await this.saveMonitorSnapshot(credentials);
        await this.ctx.storage.put("bot-state", "monitoring");
        await this.ctx.storage.setAlarm(Date.now() + MONITOR_INTERVAL_MS);
        return json({ started: true, backgroundState: "monitoring", executionEnabled: false, intervalMs: MONITOR_INTERVAL_MS, snapshot });
      } catch (error) {
        return json({ started: false, error: error.message || "Could not start read-only background monitoring." }, 502);
      }
    }

    if (request.method === "POST" && url.pathname === "/monitor/stop") {
      if (await this.ctx.storage.get("bot-state") === "trading") return json({ stopped: false, error: "Live auto trading is active. Use Stop auto trading to stop new entries." }, 409);
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ stopped: true, backgroundState: "stopped", executionEnabled: false });
    }

    if (request.method === "POST" && url.pathname === "/start") {
      const envelope = await this.ctx.storage.get("credentials");
      if (!envelope) return json({ started: false, executionEnabled: false, error: "Save encrypted Exness credentials before starting auto trading." }, 409);
      if (!this.env.PRIMEBOT_ENCRYPTION_KEY) return json({ started: false, executionEnabled: false, error: "Secure background storage is not configured." }, 503);
      let input;
      try { input = await request.json(); } catch { return json({ started: false, error: "Explicit live-trading confirmation is required." }, 400); }
      if (input.confirmLiveTrading !== true) return json({ started: false, executionEnabled: false, error: "Explicit live-trading confirmation is required." }, 403);
      const instrument = String(input.instrument || "").toUpperCase();
      const allowedInstruments = ["EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","USDCAD","NZDUSD","XAUUSD","BTCUSD"];
      if (!allowedInstruments.includes(instrument)) return json({ started: false, executionEnabled: false, error: "Select one approved instrument before starting auto trading." }, 400);
      const instruments = [instrument];
      try {
        const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, aad);
        const snapshot = await this.readAccountSnapshot(credentials);
        const privateKey = await importExnessPrivateKey(credentials.privateKey);
        const host = trustedExnessHost(await this.ctx.storage.get("exness-access-host"));
        const account = await readExness(host, "/v1/configuration/accounts/" + encodeURIComponent(credentials.accountId) + "/account", credentials.apiKey, privateKey);
        const currency = String(account.settings?.currency ?? account.currency ?? "").toUpperCase();
        if (currency !== "USD") throw new Error("Auto trading requires a USD-denominated Exness account.");
        if (account.trade_mode === "trading_disabled" || account.account_status === "close_only") throw new Error("This Exness account is not permitted to open new positions.");
        const enabledInstruments = [];
        const unavailableInstruments = [];
        for (const instrument of instruments) {
          try {
            const conditions = await readExness(host, "/v1/configuration/accounts/" + encodeURIComponent(credentials.accountId) +
              "/instruments/" + encodeURIComponent(instrument) + "/conditions", credentials.apiKey, privateKey);
            if (conditions.trade_mode === "trading_disabled") {
              unavailableInstruments.push({ instrument, reason: "Disabled by Exness" });
              continue;
            }
            if (Array.isArray(conditions.order_types) && conditions.order_types.length && !conditions.order_types.includes("market")) {
              unavailableInstruments.push({ instrument, reason: "Market execution unavailable" });
              continue;
            }
            const minVolume = Number(conditions.volume_min), maxVolume = Number(conditions.volume_max), stepVolume = Number(conditions.volume_step);
            if (![minVolume, maxVolume, stepVolume].every(Number.isFinite) || stepVolume <= 0 ||
                0.01 < minVolume || 0.01 > maxVolume ||
                Math.abs((0.01 - minVolume) / stepVolume - Math.round((0.01 - minVolume) / stepVolume)) > 1e-8) {
              unavailableInstruments.push({ instrument, reason: "0.01 lot size unavailable" });
              continue;
            }
            enabledInstruments.push(instrument);
          } catch (error) {
            unavailableInstruments.push({ instrument, reason: error.message || "Instrument conditions unavailable" });
          }
        }
        if (!enabledInstruments.length) throw new Error("Exness has no enabled instruments available for PrimeBot's 0.01-lot market execution.");
        if ((await this.ctx.storage.get("entry-lock")) === true || Number(await this.ctx.storage.get("loss-streak") || 0) >= 3) {
          throw new Error("The three-loss entry lockout is active. Review the closed trades before restarting.");
        }
        if (await this.ctx.storage.get("bot-state") === "trading") {
          return json({ started: true, executionEnabled: true, backgroundState: "trading",
            instruments: enabledInstruments, unavailableInstruments, message: "PrimeBot is already scanning the selected instrument." });
        }
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.put("engine-instrument", instrument);
        await this.ctx.storage.put("engine-enabled-instruments", enabledInstruments);
        if (!Array.isArray(await this.ctx.storage.get("engine-position-ids"))) await this.ctx.storage.put("engine-position-ids", []);
        await this.ctx.storage.put("engine-started-at", new Date().toISOString());
        await this.ctx.storage.put("engine-last-error", null);
        await this.ctx.storage.put("bot-state", "trading");
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return json({ started: true, executionEnabled: true, backgroundState: "trading", instrument, instruments: enabledInstruments, unavailableInstruments, intervalMs: EXECUTION_INTERVAL_MS, snapshot, message: "PrimeBot is armed for the selected instrument. Entries are submitted only when impulse and risk checks pass." });
      } catch (error) {
        return json({ started: false, executionEnabled: false, error: error.message || "Could not start Exness auto trading." }, 409);
      }
    }
    if (request.method === "POST" && url.pathname === "/stop") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ stopped: true, executionEnabled: false, message: "New entries are stopped. Any positions already opened retain their broker-side stop-loss and take-profit orders." });
    }
    return json({ error: "Background service endpoint not found." }, 404);
  }

  async alarm() {
    const state = await this.ctx.storage.get("bot-state");
    if (!["monitoring", "trading"].includes(state)) return;
    const envelope = await this.ctx.storage.get("credentials");
    if (!envelope || !this.env.PRIMEBOT_ENCRYPTION_KEY) {
      await this.ctx.storage.put("bot-state", "stopped");
      await this.ctx.storage.put("monitor-last-error", "Encrypted Exness credentials or the encryption key are unavailable.");
      return;
    }
    let nextDelay = state === "trading" ? EXECUTION_INTERVAL_MS : MONITOR_INTERVAL_MS;
    try {
      const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, this.ctx.id.toString());
      if (state === "trading") {
        const selectedInstrument = await this.ctx.storage.get("engine-instrument");
        const instruments = selectedInstrument ? [selectedInstrument] : [];
        const results = [];
        for (const instrument of instruments) {
          if (await this.ctx.storage.get("bot-state") !== "trading") break;
          try {
            const result = await this.runLiveExecutionCycle(credentials, instrument);
            results.push({ instrument: result.instrument, signal: result.analysis?.signal || "WAIT", positions: result.openPositions.length, planReason: result.plan?.reason || null });
          } catch (error) {
            results.push({ instrument, signal: "ERROR", error: error.message || "Instrument cycle failed." });
          }
        }
        await this.ctx.storage.put("engine-last-result", {
          at: new Date().toISOString(), scannedInstruments: results.length, results
        });
      } else {
        await this.saveMonitorSnapshot(credentials);
      }
      await this.ctx.storage.put("monitor-rate-limit-count", 0);
      await this.ctx.storage.delete("monitor-next-retry-at");
    } catch (error) {
      const message = error.message || "Background execution cycle failed.";
      await this.ctx.storage.put(state === "trading" ? "engine-last-error" : "monitor-last-error", message);
      const entryRetryAt = Number(await this.ctx.storage.get("engine-entry-retry-at") || 0);
      if (entryRetryAt > Date.now()) nextDelay = Math.max(nextDelay, entryRetryAt - Date.now());
      if (error.rateLimited || error.status === 429 || /AUTH_RATE_LIMIT|RATE_LIMIT/i.test(String(error.code || "") + " " + message)) {
        const previous = Number(await this.ctx.storage.get("monitor-rate-limit-count") || 0);
        const count = Math.min(previous + 1, 4);
        nextDelay = Math.min(30 * 60_000, 5 * 60_000 * Math.pow(2, count - 1));
        await this.ctx.storage.put("monitor-rate-limit-count", count);
        await this.ctx.storage.put("monitor-next-retry-at", new Date(Date.now() + nextDelay).toISOString());
      }
    } finally {
      if (["monitoring", "trading"].includes(await this.ctx.storage.get("bot-state"))) {
        await this.ctx.storage.setAlarm(Date.now() + nextDelay);
      }
    }
  }
}
