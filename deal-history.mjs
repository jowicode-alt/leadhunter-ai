const SCALE = 8n;
const FACTOR = 10n ** SCALE;

function parseDecimal(value) {
  const text = String(value ?? "");
  const match = /^(-?)(?:0|[1-9]\d*)(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) return null;
  const [whole, fraction = ""] = text.replace(/^-/, "").split(".");
  const magnitude = BigInt(whole) * FACTOR + BigInt((fraction + "0".repeat(8)).slice(0, 8));
  return text.startsWith("-") ? -magnitude : magnitude;
}

function formatDecimal(value) {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / FACTOR;
  const fraction = String(absolute % FACTOR).padStart(8, "0").replace(/0+$/, "");
  return (negative ? "-" : "") + String(whole) + (fraction ? "." + fraction : "");
}

function amountAndCurrency(value, fallbackCurrency) {
  if (value && typeof value === "object") {
    return { amount: value.amount, currency: value.currency || fallbackCurrency };
  }
  return { amount: value, currency: fallbackCurrency };
}

function dealRecord(item) {
  const deal = item?.deal || item;
  return {
    deal,
    id: deal?.deal_id === undefined ? "" : String(deal.deal_id),
    positionId: deal?.position_id === undefined ? "" : String(deal.position_id),
    type: String(deal?.type || "").toLowerCase(),
    time: item?.event_time || deal?.create_time || deal?.event_time || "",
  };
}

/**
 * Reconcile Exness deal-history pages into fully closed positions.
 * historyComplete must only be true after every cursor page covering the
 * requested account-history interval has been retrieved successfully.
 */
export function reconcileClosedPositions(items, { accountCurrency = "USD", historyComplete = false } = {}) {
  if (!Array.isArray(items)) throw new TypeError("Deal history items must be an array.");
  const currency = String(accountCurrency || "").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    return { complete: false, reason: "invalid-account-currency", positions: [], unresolved: [] };
  }
  if (historyComplete !== true) {
    return { complete: false, reason: "history-not-complete", positions: [], unresolved: [] };
  }

  const unique = new Map();
  const unresolved = [];
  for (const item of items) {
    const row = dealRecord(item);
    if (!row.id) {
      if (row.positionId) unresolved.push({ positionId: row.positionId, reason: "missing-deal-id" });
      continue;
    }
    const serialized = JSON.stringify(item);
    if (unique.has(row.id)) {
      if (unique.get(row.id).serialized !== serialized && row.positionId) {
        unresolved.push({ positionId: row.positionId, reason: "conflicting-duplicate-deal-id" });
      }
      continue;
    }
    unique.set(row.id, { ...row, serialized });
  }

  const groups = new Map();
  for (const row of unique.values()) {
    if (!row.positionId) continue;
    if (!groups.has(row.positionId)) groups.set(row.positionId, []);
    groups.get(row.positionId).push(row);
  }

  const positions = [];
  for (const [positionId, rows] of groups) {
    const opens = rows.filter(row => row.type === "open");
    const closes = rows.filter(row => row.type === "close");
    const fees = rows.filter(row => ["swap_fee", "admin_fee", "null_compensation"].includes(row.type));
    if (opens.length !== 1) {
      unresolved.push({ positionId, reason: opens.length ? "multiple-open-deals" : "missing-open-deal" });
      continue;
    }
    const openVolume = parseDecimal(opens[0].deal.volume);
    if (openVolume === null || openVolume <= 0n) {
      unresolved.push({ positionId, reason: "invalid-open-volume" });
      continue;
    }
    if (!closes.length) {
      unresolved.push({ positionId, reason: "position-not-fully-closed" });
      continue;
    }

    let closedVolume = 0n;
    let net = 0n;
    let invalid = null;
    let finalCloseTime = "";
    for (const row of rows) {
      const deal = row.deal;
      if (!row.time || !Number.isFinite(Date.parse(row.time))) {
        invalid = "invalid-deal-event-time";
        break;
      }
      const commission = amountAndCurrency(deal.commission, deal.profit?.currency || deal.currency);
      if (deal.commission !== undefined && deal.commission !== null) {
        const commissionValue = parseDecimal(commission.amount);
        if (commissionValue === null || String(commission.currency || "").toUpperCase() !== currency) {
          invalid = "commission-currency-or-amount-unresolved";
          break;
        }
        net += commissionValue;
      }
      if (row.type === "close") {
        const volume = parseDecimal(deal.volume);
        const profit = amountAndCurrency(deal.profit, deal.currency);
        const profitValue = parseDecimal(profit.amount);
        if (volume === null || volume <= 0n || profitValue === null ||
            String(profit.currency || "").toUpperCase() !== currency) {
          invalid = "close-profit-volume-or-currency-unresolved";
          break;
        }
        closedVolume += volume;
        net += profitValue;
        if (!finalCloseTime || Date.parse(row.time) > Date.parse(finalCloseTime)) finalCloseTime = row.time;
      } else if (["swap_fee", "admin_fee", "null_compensation"].includes(row.type)) {
        const fee = amountAndCurrency(deal.profit, deal.currency);
        const feeValue = parseDecimal(fee.amount);
        if (feeValue === null || String(fee.currency || "").toUpperCase() !== currency) {
          invalid = "linked-fee-currency-or-amount-unresolved";
          break;
        }
        net += feeValue;
      }
    }
    if (invalid) {
      unresolved.push({ positionId, reason: invalid });
      continue;
    }
    if (closedVolume !== openVolume) {
      unresolved.push({ positionId, reason: closedVolume < openVolume ? "partial-close-incomplete" : "closed-volume-exceeds-open-volume" });
      continue;
    }
    positions.push({
      positionId,
      openedAt: opens[0].time,
      closedAt: finalCloseTime,
      netProfit: formatDecimal(net),
      outcome: net < 0n ? "loss" : net > 0n ? "win" : "breakeven",
      openVolume: formatDecimal(openVolume),
      closedVolume: formatDecimal(closedVolume),
    });
  }

  positions.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));
  const newestUnresolvedTime = unresolved.length ? Infinity : -Infinity;
  const complete = unresolved.length === 0;
  let consecutiveLosses = 0;
  for (const position of positions) {
    const value = parseDecimal(position.netProfit);
    if (value < 0n) consecutiveLosses += 1;
    else break;
  }
  return {
    complete,
    ...(complete ? {} : { reason: "one-or-more-positions-unresolved" }),
    positions,
    unresolved,
    consecutiveLosses: complete ? consecutiveLosses : null,
    lockoutRequired: complete && consecutiveLosses >= 3,
  };
}
