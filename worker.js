
import { importExnessPrivateKey, signExnessGet, signExnessRequest, trustedExnessHost } from "./exness-api.js";
import { analyzeCandles } from "./strategy.mjs";
import { PrimeBotVault } from "./primebot-vault.js";
import { calculateStopLossPrice, calculateTakeProfitPrice } from "./risk.mjs";

export { PrimeBotVault };

const PROJECT_ID = "leadhunter-ai-8ac33";
const APP_ORIGIN = "https://leadhunter-ai-8ac33.web.app";

const json = (data, status = 200, origin = APP_ORIGIN) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type",
    "vary": "Origin"
  }
});

function allowedOrigin(request) {
  const origin = request.headers.get("Origin");
  return origin === APP_ORIGIN ? origin : null;
}

async function requireFirebaseUser(request, env) {
  const key = env.FIREBASE_WEB_API_KEY;
  if (!key) throw Object.assign(new Error("Backend setup incomplete: Firebase verification key is not configured."), { status: 503 });

  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ") || auth.length > 8192) {
    throw Object.assign(new Error("Sign in to your PrimeBot account first."), { status: 401 });
  }

  const response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(key), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: auth.slice(7) })
  });

  if (!response.ok) {
    throw Object.assign(new Error("Your sign-in session could not be verified. Sign in again."), { status: 401 });
  }

  const result = await response.json();
  const user = result.users?.[0];

  if (!user?.localId) {
    throw Object.assign(new Error("Your sign-in session is invalid. Sign in again."), { status: 401 });
  }

  return user.localId;
}

const accessPointCache = new Map();

function decimalToScaled(value, scale) {
  const text = String(value ?? "");
  if (!/^[+]?(?:\d+)(?:\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > scale) return null;
  return BigInt(whole) * (10n ** BigInt(scale)) + BigInt((fraction + "0".repeat(scale)).slice(0, scale) || "0");
}

export function extractCurrentBidAsk(data, now = Date.now()) {
  const rows = Array.isArray(data?.candles) ? data.candles : [];
  const candle = rows[rows.length - 1];
  const bid = Number(candle?.bid?.close ?? candle?.bid_close);
  const ask = Number(candle?.ask?.close ?? candle?.ask_close);
  const time = Date.parse(candle?.time || "");
  if (!candle || !Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid ||
      !Number.isFinite(time) || time > now + 5000 || now - time > 180000) {
    throw new Error("Exness did not return a fresh, valid bid/ask candle. No order was submitted.");
  }
  return { bid, ask, candleTime: candle.time };
}

export function validateInstrumentVolume(volume, conditions) {
  const fields = [volume, conditions?.volume_min, conditions?.volume_max, conditions?.volume_step];
  if (fields.some(value => value === undefined || value === null)) return false;
  const scale = Math.max(...fields.map(value => {
    const match = String(value).match(/\.(\d+)/);
    return match ? match[1].length : 0;
  }));
  if (scale > 12) return false;
  const [requested, minimum, maximum, step] = fields.map(value => decimalToScaled(value, scale));
  if ([requested, minimum, maximum, step].some(value => value === null) ||
      requested <= 0n || step <= 0n || minimum < 0n || maximum < minimum) return false;
  return requested >= minimum && requested <= maximum && (requested - minimum) % step === 0n;
}

async function resolveAccessPoint(discoveryHost, accountId, apiKey, privateKey) {
  const cacheKey = discoveryHost + "|" + accountId + "|" + apiKey;
  const cached = accessPointCache.get(cacheKey);

  if (cached && cached.expiresAt > Date.now()) return cached.host;

  const path = "/v1/trading/access-point?account_id=" + encodeURIComponent(accountId);
  const discovery = await exnessRead(discoveryHost, path, apiKey, privateKey);

  if (String(discovery.account_id) !== accountId || typeof discovery.access_point !== "string") {
    throw new Error("Exness discovery did not return the requested account.");
  }

  const host = trustedExnessHost(discovery.access_point);
  accessPointCache.set(cacheKey, { host, expiresAt: Date.now() + 600000 });

  if (accessPointCache.size > 500) {
    for (const [key, value] of accessPointCache) {
      if (value.expiresAt <= Date.now()) accessPointCache.delete(key);
    }
  }

  return host;
}

async function exnessTradeRequest(host, method, path, apiKey, privateKey, body, idempotencyKey) {
  const headers = await signExnessRequest(method, path, apiKey, privateKey, body, idempotencyKey);

  const response = await fetch(host + path, {
    method,
    headers,
    ...(body === null ? {} : { body: JSON.stringify(body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(12000)
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error("Exness redirected the trading request. No retry was made.");
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw Object.assign(
      new Error(data.error_message || data.message || ("Exness trading request failed (HTTP " + response.status + ").")),
      { status: response.status === 429 ? 429 : 502, exness: data }
    );
  }

  return data;
}

async function exnessRead(host, path, apiKey, privateKey) {
  const headers = await signExnessGet(path, apiKey, privateKey);

  const response = await fetch(host + path, {
    method: "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(12000)
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error("Exness redirected the request. Check the API host shown in Key Management.");
  }

  if (!response.ok) {
    throw Object.assign(
      new Error("Exness request failed (HTTP " + response.status + "). Check API permissions, account access or rate limits."),
      { status: response.status === 429 ? 429 : 502 }
    );
  }

  return response.json();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = allowedOrigin(request);

    if (request.method === "OPTIONS" && origin) {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
          "access-control-allow-headers": "Authorization, Content-Type",
          "access-control-max-age": "600",
          "vary": "Origin"
        }
      });
    }

    if (request.headers.has("Origin") && !origin) {
      return json({ error: "Origin not allowed." }, 403, "null");
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        service: "Jowi PrimeBot API",
        status: "online",
        mode: "authenticated Exness connection with encrypted Durable Object live execution",
        exness: "connection endpoint ready"
      });
    }

    if (request.method === "GET" && url.pathname === "/api/status") {
      return json({
        backend: "online",
        firebaseAuth: "required for broker connection",
        exness: "authenticated connection; live trading endpoints require explicit confirmation",
        credentialStorage: env.PRIMEBOT_VAULT ? "Durable Object binding available at runtime" : "Durable Object binding MISSING at runtime",
        diagnostics: {
          backgroundVaultBinding: Boolean(env.PRIMEBOT_VAULT),
          runtimeBindingNames: Object.keys(env),
          vaultBindingType: typeof env.PRIMEBOT_VAULT,
          encryptionKeyConfigured: Boolean(env.PRIMEBOT_ENCRYPTION_KEY)
        },
        trading: "guarded Exness live execution is available through explicit authenticated activation; broker-side SL/TP, asynchronous operation confirmation, position caps and loss lockout are enforced",
        executionSchedule: "Durable Object alarms scheduled every 10 seconds while live execution is active; actual alarm delivery can be delayed by the platform"
      });
    }

    // Firebase-authenticated, per-user encrypted background credential vault.
    if (url.pathname.startsWith("/api/background/")) {
      try {
        const uid = await requireFirebaseUser(request, env);

        if (!env.PRIMEBOT_VAULT) {
          throw Object.assign(
            new Error("Background credential storage is not configured."),
            { status: 503 }
          );
        }

        const vaultId = env.PRIMEBOT_VAULT.idFromName("firebase:" + uid);
        const vault = env.PRIMEBOT_VAULT.get(vaultId);

        const routes = {
          "/api/background/status": { method: "GET", target: "/status" },
          "/api/background/entry-permission": { method: "GET", target: "/entry-permission" },
          "/api/background/credentials": { method: "PUT", target: "/credentials" },
          "/api/background/monitor/start": { method: "POST", target: "/monitor/start" },
          "/api/background/history/deals": { method: "POST", target: "/history/deals" },
          "/api/background/loss-streak/reconcile": { method: "POST", target: "/loss-streak/reconcile" },
          "/api/background/loss-streak/reset": { method: "POST", target: "/loss-streak/reset" },
          "/api/background/monitor/stop": { method: "POST", target: "/monitor/stop" },
          "/api/background/credentials/delete": { method: "DELETE", target: "/credentials" },
          "/api/background/start": { method: "POST", target: "/start" },
          "/api/background/stop": { method: "POST", target: "/stop" }
        };

        const route = routes[url.pathname];
        if (!route || request.method !== route.method) {
          throw Object.assign(
            new Error("Background service endpoint or method not found."),
            { status: 404 }
          );
        }

        let body;
        if (route.method === "PUT" || route.method === "POST") {
          if (!request.headers.get("content-type")?.includes("application/json")) {
            throw Object.assign(new Error("Send background service details as JSON."), { status: 415 });
          }
          const length = Number(request.headers.get("content-length") || 0);
          if (length > 12000) {
            throw Object.assign(new Error("Background service request is too large."), { status: 413 });
          }
          body = await request.text();
        }

        const internalRequest = new Request("https://primebot-vault.internal" + route.target, {
          method: route.method,
          headers: body ? { "content-type": "application/json" } : undefined,
          body
        });
        const response = await vault.fetch(internalRequest);
        const result = await response.json();
        return json(result, response.status, origin || APP_ORIGIN);
      } catch (error) {
        return json(
          { error: error.message || "Background service request failed." },
          error.status || 500,
          origin || APP_ORIGIN
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/connect") {
      try {
        await requireFirebaseUser(request, env);

        if (!request.headers.get("content-type")?.includes("application/json")) {
          throw Object.assign(new Error("Send connection details as JSON."), { status: 415 });
        }

        const length = Number(request.headers.get("content-length") || 0);
        if (length > 12000) {
          throw Object.assign(new Error("Connection request is too large."), { status: 413 });
        }

        const input = await request.json();
        const apiKey = String(input.apiKey || "").trim();
        const privateKeyText = String(input.privateKey || "").trim();
        const accountId = String(input.accountId || "").trim();

        if (!/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey)) {
          throw Object.assign(new Error("Check the Exness API key identifier."), { status: 400 });
        }

        if (!/^\d{1,20}$/.test(accountId)) {
          throw Object.assign(new Error("Enter a valid Exness trading account number."), { status: 400 });
        }

        if (!privateKeyText || privateKeyText.length > 4096) {
          throw Object.assign(new Error("Enter the Exness private signing key."), { status: 400 });
        }

        const discoveryHost = trustedExnessHost(String(input.discoveryHost || ""));
        const privateKey = await importExnessPrivateKey(privateKeyText);
        const discoveryPath = "/v1/trading/access-point?account_id=" + encodeURIComponent(accountId);
        const discovery = await exnessRead(discoveryHost, discoveryPath, apiKey, privateKey);

        if (String(discovery.account_id) !== accountId || typeof discovery.access_point !== "string") {
          throw new Error("Exness discovery did not return the requested account. Check the account number and API permissions.");
        }

        const accessHost = trustedExnessHost(discovery.access_point);
        const accountPath = "/v1/configuration/accounts/" + encodeURIComponent(accountId) + "/account";
        const account = await exnessRead(accessHost, accountPath, apiKey, privateKey);

        const snapshotPath = "/v1/trading/accounts/" + encodeURIComponent(accountId) + "/snapshot";
        const snapshot = await exnessRead(accessHost, snapshotPath, apiKey, privateKey);
        const state = snapshot.account_state || snapshot.payload?.account_state || {};
        const settings = account.settings || {};

        const safeAccount = {
          ...(state.balance !== undefined ? { balance: state.balance } : {}),
          ...(state.equity !== undefined ? { equity: state.equity } : {}),
          ...((settings.currency ?? account.currency) !== undefined ? { currency: settings.currency ?? account.currency } : {}),
          ...((settings.leverage ?? account.leverage) !== undefined ? { leverage: settings.leverage ?? account.leverage } : {}),
          ...(account.account_status !== undefined ? { account_status: account.account_status } : {}),
          ...(account.trade_mode !== undefined ? { trade_mode: account.trade_mode } : {}),
          ...(account.account_type !== undefined ? { account_type: account.account_type } : {}),
          ...(account.stream_id !== undefined ? { stream_id: account.stream_id } : {})
        };

        return json({
          connected: true,
          broker: "Exness",
          accountId,
          account: safeAccount,
          message: "Exness account verification succeeded. Live trading permission is checked when submitting an order; no orders were placed during connection."
        });
      } catch (error) {
        return json(
          { error: error.message || "Exness connection failed." },
          error.status || 502,
          origin || APP_ORIGIN
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/instrument-conditions") {
      try {
        await requireFirebaseUser(request, env);
        const input = await request.json();
        const accountId = String(input.accountId || "").trim();
        const apiKey = String(input.apiKey || "").trim();
        const keyText = String(input.privateKey || "").trim();
        const instrument = String(input.instrument || "").trim().toUpperCase();
        const allowed = new Set(["EURUSD", "GBPUSD", "USDJPY", "USDCHF", "AUDUSD", "USDCAD", "NZDUSD", "XAUUSD", "BTCUSD"]);
        if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) ||
            !keyText || keyText.length > 4096 || !allowed.has(instrument)) {
          throw Object.assign(new Error("Invalid Exness account, credentials or instrument."), { status: 400 });
        }
        const privateKey = await importExnessPrivateKey(keyText);
        const host = await resolveAccessPoint(trustedExnessHost(String(input.discoveryHost || "")), accountId, apiKey, privateKey);
        const path = "/v1/configuration/accounts/" + encodeURIComponent(accountId) +
          "/instruments/" + encodeURIComponent(instrument) + "/conditions";
        const conditions = await exnessRead(host, path, apiKey, privateKey);
        return json({ instrument, conditions: {
          tradeMode: conditions.trade_mode ?? null,
          executionMode: conditions.exec_mode ?? null,
          calculationMode: conditions.calc_mode ?? null,
          baseCurrency: conditions.base_currency ?? null,
          quoteCurrency: conditions.quote_currency ?? null,
          contractSize: conditions.contract_size ?? null,
          volumeMin: conditions.volume_min ?? null,
          volumeMax: conditions.volume_max ?? null,
          volumeStep: conditions.volume_step ?? null,
          pointDigits: conditions.point_digits ?? null,
          orderTypes: conditions.order_types ?? null,
          tradeSessions: conditions.trade_sessions ?? null
        }});
      } catch (error) {
        return json({ error: error.message || "Could not read Exness instrument conditions." }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/trade/open") {
      try {
        const uid = await requireFirebaseUser(request, env);
        if (!env.PRIMEBOT_VAULT) {
          throw Object.assign(new Error("Loss-protection storage is unavailable; new entries are blocked."), { status: 503 });
        }
        const vault = env.PRIMEBOT_VAULT.get(env.PRIMEBOT_VAULT.idFromName("firebase:" + uid));
        const permissionResponse = await vault.fetch(new Request("https://primebot-vault.internal/entry-permission"));
        if (!permissionResponse.ok) throw Object.assign(new Error("Could not verify loss-protection lockout; new entries are blocked."), { status: 503 });
        const permission = await permissionResponse.json();
        if (permission.allowed !== true) {
          throw Object.assign(new Error("New entries are locked after three consecutive losing closed positions. Existing positions may still be managed or closed."), { status: 423 });
        }
        const input = await request.json();

        const accountId = String(input.accountId || "").trim();
        const apiKey = String(input.apiKey || "").trim();
        const keyText = String(input.privateKey || "").trim();
        const instrument = String(input.instrument || "").trim().toUpperCase();
        const side = String(input.side || "").trim().toLowerCase();
        const volume = String(input.volume || "").trim();

        const allowed = new Set([
          "EURUSD", "GBPUSD", "USDJPY", "USDCHF",
          "AUDUSD", "USDCAD", "NZDUSD", "XAUUSD", "BTCUSD"
        ]);

        if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) || !keyText || keyText.length > 4096) {
          throw Object.assign(new Error("Invalid Exness trading credentials."), { status: 400 });
        }

        if (!allowed.has(instrument) || !["buy", "sell"].includes(side) || volume !== "0.01") {
          throw Object.assign(new Error("Live order rejected locally: only approved instruments, BUY/SELL, and 0.01 lot are currently allowed."), { status: 400 });
        }

        if (input.confirmLiveTrading !== true) {
          throw Object.assign(new Error("Explicit live-trading confirmation is required."), { status: 403 });
        }

        const privateKey = await importExnessPrivateKey(keyText);
        const host = await resolveAccessPoint(
          trustedExnessHost(String(input.discoveryHost || "")),
          accountId,
          apiKey,
          privateKey
        );

        const accountPath = "/v1/configuration/accounts/" + encodeURIComponent(accountId) + "/account";
        const account = await exnessRead(host, accountPath, apiKey, privateKey);
        if (account.trade_mode === "trading_disabled" || account.account_status === "close_only") {
          throw Object.assign(new Error("Exness account is not permitted to open new positions."), { status: 403 });
        }

        const conditionsPath = "/v1/configuration/accounts/" + encodeURIComponent(accountId) +
          "/instruments/" + encodeURIComponent(instrument) + "/conditions";
        const conditions = await exnessRead(host, conditionsPath, apiKey, privateKey);
        if (conditions.trade_mode === "trading_disabled") {
          throw Object.assign(new Error(instrument + " is currently disabled for trading on this Exness account."), { status: 403 });
        }
        if (Array.isArray(conditions.order_types) && conditions.order_types.length > 0 &&
            !conditions.order_types.includes("market")) {
          throw Object.assign(new Error("Exness does not currently allow market orders for " + instrument + "."), { status: 403 });
        }
        if (!validateInstrumentVolume(volume, conditions)) {
          throw Object.assign(new Error("The requested " + volume + " lot size does not satisfy Exness volume_min, volume_max and volume_step for " + instrument + "."), { status: 400 });
        }

        const accountCurrency = account.settings?.currency ?? account.currency;
        if (String(accountCurrency || "").toUpperCase() !== "USD") {
          throw Object.assign(new Error("Automatic cash-risk stops currently require a USD-denominated Exness account. No order was submitted."), { status: 403 });
        }

        const candleFrom = new Date(Date.now() - 120000).toISOString();
        const quotePath = "/v1/market-data/accounts/" + encodeURIComponent(accountId) + "/candles?" +
          "instrument=" + encodeURIComponent(instrument) +
          "&price_type=both&timeframe=M1&from=" + encodeURIComponent(candleFrom) + "&count=1";
        const quoteData = await exnessRead(host, quotePath, apiKey, privateKey);
        const quote = extractCurrentBidAsk(quoteData);
        const risk = calculateStopLossPrice({
          instrument, side, volume, accountCurrency, conditions,
          bid: quote.bid, ask: quote.ask
        });
        const profit = calculateTakeProfitPrice({
          instrument, side, volume, accountCurrency, conditions,
          bid: quote.bid, ask: quote.ask
        });

        const idempotencyKey = "primebot-" + crypto.randomUUID();
        const path = "/v1/trading/accounts/" + encodeURIComponent(accountId) + "/positions";

        const ack = await exnessTradeRequest(
          host, "POST", path, apiKey, privateKey,
          { instrument, side, volume, stop_loss_price: risk.stopLossPrice, take_profit_price: profit.takeProfitPrice },
          idempotencyKey
        );

        return json({
          accepted: true,
          broker: "Exness",
          accountId,
          instrument,
          side,
          volume,
          stopLossPrice: risk.stopLossPrice,
          configuredMaxLossUsd: risk.riskUsd,
          takeProfitPrice: profit.takeProfitPrice,
          configuredProfitTargetUsd: profit.targetUsd,
          quote: { bid: quote.bid, ask: quote.ask, candleTime: quote.candleTime },
          operationId: ack.operation_id,
          clientRequestId: ack.client_request_id || idempotencyKey,
          status: ack.status || "accepted",
          message: "Exness accepted the live order request. This is not confirmation that the position has opened; check the operation result."
        });
      } catch (error) {
        return json({
          error: error.message || "Could not submit the live Exness order.",
          ...(error.exness ? { exness: error.exness } : {})
        }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/trade/close") {
      try {
        await requireFirebaseUser(request, env);
        const input = await request.json();

        const accountId = String(input.accountId || "").trim();
        const apiKey = String(input.apiKey || "").trim();
        const keyText = String(input.privateKey || "").trim();
        const positionId = String(input.positionId || "").trim();
        const idempotencyKey = String(input.idempotencyKey || ("primebot-close-" + crypto.randomUUID())).trim();

        if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) ||
            !keyText || keyText.length > 4096 || !/^\d{1,20}$/.test(positionId) ||
            !/^[A-Za-z0-9._~-]{5,128}$/.test(idempotencyKey)) {
          throw Object.assign(new Error("Invalid Exness account, credentials, position ID or close request ID."), { status: 400 });
        }

        if (input.confirmLiveTrading !== true) {
          throw Object.assign(new Error("Explicit live-trading confirmation is required."), { status: 403 });
        }

        const privateKey = await importExnessPrivateKey(keyText);
        const host = await resolveAccessPoint(
          trustedExnessHost(String(input.discoveryHost || "")),
          accountId,
          apiKey,
          privateKey
        );
        const basePath = "/v1/trading/accounts/" + encodeURIComponent(accountId);
        const snapshotPath = basePath + "/snapshot";
        const before = await exnessRead(host, snapshotPath, apiKey, privateKey);
        const beforePositions = before.positions ?? before.payload?.positions ??
          before.open_positions ?? before.payload?.open_positions;
        if (!Array.isArray(beforePositions)) {
          throw new Error("Exness snapshot did not expose open positions. The close request was not submitted.");
        }
        const alreadyClosed = !beforePositions.some(position =>
          String(position.position_id ?? position.positionId ?? position.id ?? "") === positionId
        );
        if (alreadyClosed) {
          return json({
            accepted: false, closeRequested: false, brokerConfirmedClosed: true,
            accountId, positionId, confirmedBy: "fresh Exness snapshot",
            message: "The position is already absent from the latest Exness open-position snapshot."
          });
        }

        const path = basePath + "/positions/" + encodeURIComponent(positionId);
        const ack = await exnessTradeRequest(host, "DELETE", path, apiKey, privateKey, null, idempotencyKey);
        const operationId = String(ack.operation_id || "");
        if (!/^\d{1,20}$/.test(operationId)) {
          return json({
            accepted: true, closeRequested: true, brokerConfirmedClosed: false,
            accountId, positionId, clientRequestId: ack.client_request_id || idempotencyKey,
            status: ack.status || "accepted",
            message: "Exness accepted the close request but returned no usable operation ID. Check operation history and a fresh snapshot; do not submit a duplicate close."
          });
        }

        const operationPath = basePath + "/operations/" + encodeURIComponent(operationId);
        const operation = await exnessRead(host, operationPath, apiKey, privateKey);
        const operationStatus = String(operation.status ?? operation.operation?.status ?? "unknown").toLowerCase();
        let brokerConfirmedClosed = false;
        let snapshotConfirmedAt = null;
        if (operationStatus === "confirmed") {
          const after = await exnessRead(host, snapshotPath, apiKey, privateKey);
          const afterPositions = after.positions ?? after.payload?.positions ??
            after.open_positions ?? after.payload?.open_positions;
          if (!Array.isArray(afterPositions)) {
            throw new Error("The close operation was confirmed, but Exness did not return an open-position list for final reconciliation.");
          }
          brokerConfirmedClosed = !afterPositions.some(position =>
            String(position.position_id ?? position.positionId ?? position.id ?? "") === positionId
          );
          snapshotConfirmedAt = new Date().toISOString();
        }

        return json({
          accepted: true,
          closeRequested: true,
          brokerConfirmedClosed,
          accountId,
          positionId,
          operationId,
          clientRequestId: ack.client_request_id || idempotencyKey,
          status: operationStatus,
          ...(snapshotConfirmedAt ? { snapshotConfirmedAt } : {}),
          message: brokerConfirmedClosed
            ? "Exness confirmed the close operation and a fresh account snapshot confirms the position is no longer open."
            : operationStatus === "confirmed"
              ? "Exness confirmed the operation, but the position remains in the latest snapshot. It is not reported as closed."
              : "The close request was accepted but is not yet confirmed. Poll this operation ID and reconcile a fresh Exness snapshot; do not submit a duplicate close."
        });
      } catch (error) {
        return json({
          error: error.message || "Could not submit or reconcile the Exness close request.",
          ...(error.exness ? { exness: error.exness } : {})
        }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/trade/operation") {
      try {
        await requireFirebaseUser(request, env);
        const input = await request.json();

        const accountId = String(input.accountId || "").trim();
        const apiKey = String(input.apiKey || "").trim();
        const keyText = String(input.privateKey || "").trim();
        const operationId = String(input.operationId || "").trim();

        if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) || !keyText || keyText.length > 4096 || !/^\d{1,20}$/.test(operationId)) {
          throw Object.assign(new Error("Invalid Exness operation lookup details."), { status: 400 });
        }

        const privateKey = await importExnessPrivateKey(keyText);
        const host = await resolveAccessPoint(
          trustedExnessHost(String(input.discoveryHost || "")),
          accountId,
          apiKey,
          privateKey
        );

        const path = "/v1/trading/accounts/" + encodeURIComponent(accountId) + "/operations/" + encodeURIComponent(operationId);
        const operation = await exnessRead(host, path, apiKey, privateKey);

        return json({ operation });
      } catch (error) {
        return json({ error: error.message || "Could not verify the Exness operation." }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/ticks") {
      try {
        await requireFirebaseUser(request, env);
        const input = await request.json();

        const accountId = String(input.accountId || "").trim();
        const apiKey = String(input.apiKey || "").trim();
        const keyText = String(input.privateKey || "").trim();
        const instrument = String(input.instrument || "").trim().toUpperCase();

        const symbols = new Set([
          "EURUSD", "GBPUSD", "USDJPY", "USDCHF",
          "AUDUSD", "USDCAD", "NZDUSD", "XAUUSD", "BTCUSD"
        ]);

        if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) || !keyText || keyText.length > 4096 || !symbols.has(instrument)) {
          throw Object.assign(new Error("Invalid broker credentials or instrument."), { status: 400 });
        }

        const key = await importExnessPrivateKey(keyText);
        const host = await resolveAccessPoint(
          trustedExnessHost(String(input.discoveryHost || "")),
          accountId,
          apiKey,
          key
        );

        const path = "/v1/server-events/accounts/" + encodeURIComponent(accountId) + "/ws/ticks";
        const headers = new Headers(await signExnessGet(path, apiKey, key));
        headers.set("Upgrade", "websocket");
        headers.set("User-Agent", "JowiPrimeBot/1.0");

        const upstream = await fetch(host + path, { headers, redirect: "manual" });

        if (!upstream.webSocket) {
          throw Object.assign(
            new Error("Exness WebSocket handshake rejected (HTTP " + upstream.status + "). Verify Trading Read-only scope and account eligibility."),
            { status: upstream.status === 429 ? 429 : 502 }
          );
        }

        const socket = upstream.webSocket;
        socket.accept();

        const stream = new TransformStream();
        const writer = stream.writable.getWriter();
        const encoder = new TextEncoder();

        let closed = false;
        let pending = 0;
        let queue = Promise.resolve();

        const send = (event, data) => {
          if (closed) return;
          if (++pending > 64) {
            finish();
            return;
          }

          queue = queue
            .then(() => writer.write(encoder.encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n")))
            .catch(finish)
            .finally(() => pending--);
        };

        const finish = () => {
          if (closed) return;
          closed = true;
          clearTimeout(timeout);

          try {
            socket.close(1000, "Stream ended");
          } catch {}

          queue.finally(() => writer.close().catch(() => {}));
        };

        const timeout = setTimeout(finish, 55000);
        request.signal.addEventListener("abort", finish, { once: true });

        socket.addEventListener("message", event => {
          try {
            const message = JSON.parse(event.data);

            if (
              message.event_type === "tick" ||
              message.event_type === "ticks" ||
              (message.instrument === instrument && message.bid !== undefined && message.ask !== undefined)
            ) {
              send("tick", message);
            } else if (message.error || message.status === "error") {
              send("stream-error", { message: "Exness rejected the tick subscription." });
              finish();
            }
          } catch {
            send("stream-error", { message: "Invalid Exness stream message." });
            finish();
          }
        });

        socket.addEventListener("close", finish);
        socket.addEventListener("error", finish);

        socket.send(JSON.stringify({
          id: crypto.randomUUID(),
          subscribe: {
            event: "ticks",
            instruments: [instrument],
            "send-last-ticks-on-subscribe": true
          }
        }));

        return new Response(stream.readable, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            "access-control-allow-origin": origin || APP_ORIGIN,
            "vary": "Origin"
          }
        });
      } catch (error) {
        return json({ error: error.message || "Could not start tick stream." }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/positions") {
      try {
        await requireFirebaseUser(request, env);
        const input = await request.json();

        const accountId = String(input.accountId || "").trim();
        const apiKey = String(input.apiKey || "").trim();
        const keyText = String(input.privateKey || "").trim();

        if (!/^\d{1,20}$/.test(accountId) || !/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey) || !keyText || keyText.length > 4096) {
          throw Object.assign(new Error("Invalid broker credentials."), { status: 400 });
        }

        const key = await importExnessPrivateKey(keyText);
        const accessHost = await resolveAccessPoint(
          trustedExnessHost(String(input.discoveryHost || "")),
          accountId,
          apiKey,
          key
        );

        const snapshot = await exnessRead(
          accessHost,
          "/v1/trading/accounts/" + encodeURIComponent(accountId) + "/snapshot",
          apiKey,
          key
        );

        const positions = snapshot.positions ??
          snapshot.payload?.positions ??
          snapshot.open_positions ??
          snapshot.payload?.open_positions;

        if (!Array.isArray(positions)) {
          throw new Error("Exness snapshot did not expose an open-position list. Live trades could not be verified.");
        }

        const accountState = snapshot.account_state ?? snapshot.payload?.account_state ?? {};
        return json({
          source: "Exness account snapshot",
          confirmedAt: new Date().toISOString(),
          accountState: {
            ...(accountState.balance !== undefined ? { balance: accountState.balance } : {}),
            ...(accountState.equity !== undefined ? { equity: accountState.equity } : {}),
            ...(accountState.used_margin !== undefined ? { usedMargin: accountState.used_margin } : {})
          },
          positions: positions.map(position => ({
            positionId: String(position.position_id ?? position.positionId ?? position.id ?? ""),
            symbol: position.symbol ?? position.instrument ?? "—",
            volume: position.volume ?? "—",
            side: position.direction ?? position.side ?? position.type ?? "—",
            entry: position.open_price ?? position.openPrice ?? position.price_open ?? "—",
            currentPrice: position.current_price ?? position.currentPrice ?? "—",
            profit: position.profit ?? position.floating_profit ?? position.unrealized_pnl ?? "—",
            commission: position.commission ?? "—",
            swap: position.swap ?? "—",
            stopLossPrice: position.stop_loss_price ?? position.stopLossPrice ?? "—",
            takeProfitPrice: position.take_profit_price ?? position.takeProfitPrice ?? "—",
            state: position.state ?? "—"
          }))
        });
      } catch (error) {
        return json({ error: error.message || "Could not read open positions." }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (request.method === "POST" && url.pathname === "/api/exness/analyze") {
      try {
        await requireFirebaseUser(request, env);

        if (!request.headers.get("content-type")?.includes("application/json")) {
          throw Object.assign(new Error("Send analysis details as JSON."), { status: 415 });
        }

        const length = Number(request.headers.get("content-length") || 0);
        if (length > 12000) {
          throw Object.assign(new Error("Analysis request is too large."), { status: 413 });
        }

        const input = await request.json();
        const apiKey = String(input.apiKey || "").trim();
        const privateKeyText = String(input.privateKey || "").trim();
        const accountId = String(input.accountId || "").trim();
        const instrument = String(input.instrument || "").trim().toUpperCase();
        const timeframe = String(input.timeframe || "").trim().toUpperCase();

        const durations = {
          S1: 1, S5: 5, S15: 15, M1: 60, M3: 180,
          M5: 300, M10: 600, M15: 900, M30: 1800,
          H1: 3600, H2: 7200, H4: 14400, D1: 86400,
          W1: 604800, MN: 2592000
        };

        if (!/^exnsk-[A-Za-z0-9_-]{8,}$/.test(apiKey)) {
          throw Object.assign(new Error("Enter the Exness API key identifier."), { status: 400 });
        }

        if (!/^[0-9]{1,20}$/.test(accountId)) {
          throw Object.assign(new Error("Enter a valid Exness trading account number."), { status: 400 });
        }

        if (!privateKeyText || privateKeyText.length > 4096) {
          throw Object.assign(new Error("Re-enter your Exness private signing key for this analysis."), { status: 400 });
        }

        if (!/^[A-Z0-9._-]{1,11}$/.test(instrument)) {
          throw Object.assign(new Error("Enter a valid Exness instrument symbol, such as EURUSD."), { status: 400 });
        }

        if (!Object.hasOwn(durations, timeframe)) {
          throw Object.assign(new Error("Choose a supported timeframe."), { status: 400 });
        }

        const discoveryHost = trustedExnessHost(String(input.discoveryHost || ""));
        const privateKey = await importExnessPrivateKey(privateKeyText);
        const accessHost = await resolveAccessPoint(discoveryHost, accountId, apiKey, privateKey);

        const from = new Date().toISOString();
        const candlesPath = "/v1/market-data/accounts/" + encodeURIComponent(accountId) + "/candles"
          + "?instrument=" + encodeURIComponent(instrument)
          + "&timeframe=" + encodeURIComponent(timeframe)
          + "&price_type=bid&from=" + encodeURIComponent(from) + "&count=-100";

        const data = await exnessRead(accessHost, candlesPath, apiKey, privateKey);
        const analysis = analyzeCandles(data.candles ?? data.payload?.candles, timeframe);

        analysis.analyzedAt = new Date().toISOString();
        analysis.instrument = instrument;

        return json({
          success: true,
          broker: "Exness",
          accountId,
          analysis,
          message: "Market analysis completed. No orders were placed."
        });
      } catch (error) {
        return json({ error: error.message || "Market analysis failed." }, error.status || 502, origin || APP_ORIGIN);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "API endpoint not found." }, 404);
    }

    return new Response("Jowi PrimeBot API is online. See /health.", {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  }
};
