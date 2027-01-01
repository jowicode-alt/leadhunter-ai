import { importExnessPrivateKey, signExnessGet, trustedExnessHost } from "./exness-api.js";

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
  if (!response.ok) throw new Error(data.error_message || data.message || ("Exness background read failed (HTTP " + response.status + ")."));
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
    const discoveryHost = trustedExnessHost(credentials.discoveryHost);
    const discoveryPath = "/v1/trading/access-point?account_id=" + encodeURIComponent(credentials.accountId);
    const discovery = await readExness(discoveryHost, discoveryPath, credentials.apiKey, privateKey);
    if (String(discovery.account_id) !== credentials.accountId || typeof discovery.access_point !== "string") {
      throw new Error("Exness discovery did not return the stored trading account.");
    }
    const accessHost = trustedExnessHost(discovery.access_point);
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
      /^\\d{4}-\\d{2}-\\d{2}T/.test(value);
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
      await this.ctx.storage.put("bot-state", "stopped");
      return json({ deleted: true, backgroundState: "stopped" });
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
    try {
      const credentials = await decryptCredentials(envelope, this.env.PRIMEBOT_ENCRYPTION_KEY, this.ctx.id.toString());
      await this.saveMonitorSnapshot(credentials);
    } catch (error) {
      await this.ctx.storage.put("monitor-last-error", error.message || "Background account snapshot failed.");
    } finally {
      if (await this.ctx.storage.get("bot-state") === "monitoring") {
        await this.ctx.storage.setAlarm(Date.now() + MONITOR_INTERVAL_MS);
      }
    }
  }
}
