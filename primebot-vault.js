import { importExnessPrivateKey, signExnessGet, trustedExnessHost } from "./exness-api.js";
import { reconcileClosedPositions } from "./deal-history.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MONITOR_INTERVAL_MS = 60_000;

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

export function normalizeBrokerSnapshot(snapshot) {
  const source = snapshot?.snapshot || snapshot?.payload || snapshot || {};
  const state = source.account_state || source.accountState || {};
  const positions = Array.isArray(source.positions) ? source.positions :
    Array.isArray(source.open_positions) ? source.open_positions : [];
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
        ? { instrument: position.instrument ?? position.symbol } : {}),
      ...(position.direction !== undefined || position.side !== undefined
        ? { direction: position.direction ?? position.side } : {}),
      ...(position.volume !== undefined ? { volume: position.volume } : {}),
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
    }))
  };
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
        lastSnapshot: await this.ctx.storage.get("monitor-snapshot") || null,
        lastMonitorError: await this.ctx.storage.get("monitor-last-error") || null,
        lossStreak: await this.ctx.storage.get("loss-streak") || 0,
        entryLocked: (await this.ctx.storage.get("entry-lock")) === true,
        entryLockReason: await this.ctx.storage.get("entry-lock-reason") || null,
        executionEnabled: false,
        engine: "read-only-background-monitor"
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
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ stopped: true, backgroundState: "stopped", executionEnabled: false });
    }

    if (request.method === "POST" && url.pathname === "/start") {
      return json({
        started: false,
        executionEnabled: false,
        error: "Live background trading is not enabled. Read-only monitoring is available separately; no orders were submitted."
      }, 409);
    }
    if (request.method === "POST" && url.pathname === "/stop") {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ stopped: true, executionEnabled: false, message: "Background trading is stopped; no new orders can be started." });
    }
    return json({ error: "Background service endpoint not found." }, 404);
  }

  async alarm() {
    if (await this.ctx.storage.get("bot-state") !== "monitoring") return;
    const envelope = await this.ctx.storage.get("credentials");
    if (!envelope || !this.env.PRIMEBOT_ENCRYPTION_KEY) {
      await this.ctx.storage.put("bot-state", "stopped");
      await this.ctx.storage.put("monitor-last-error", "Encrypted Exness credentials or the encryption key are unavailable.");
      return;
    }
    let nextDelay = MONITOR_INTERVAL_MS;
    try {
      const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, this.ctx.id.toString());
      await this.saveMonitorSnapshot(credentials);
      await this.ctx.storage.put("monitor-rate-limit-count", 0);
      await this.ctx.storage.delete("monitor-next-retry-at");
    } catch (error) {
      await this.ctx.storage.put("monitor-last-error", error.message || "Background account snapshot failed.");
      if (error.rateLimited || error.status === 429 || /AUTH_RATE_LIMIT|RATE_LIMIT/i.test(String(error.code || "") + " " + String(error.message || ""))) {
        const previous = Number(await this.ctx.storage.get("monitor-rate-limit-count") || 0);
        const count = Math.min(previous + 1, 4);
        nextDelay = Math.min(30 * 60_000, 5 * 60_000 * Math.pow(2, count - 1));
        await this.ctx.storage.put("monitor-rate-limit-count", count);
        await this.ctx.storage.put("monitor-next-retry-at", new Date(Date.now() + nextDelay).toISOString());
      }
    } finally {
      if (await this.ctx.storage.get("bot-state") === "monitoring") {
        await this.ctx.storage.setAlarm(Date.now() + nextDelay);
      }
    }
  }
}
