// The spend board: what installs report they bought, checked against
// Telegraph's public record before any of it counts.
//
// A row is verified only when all of these hold:
//   1. its receipt is in a published Telegraph block,
//   2. the amount, intent and (when given as a number) miner id match it,
//   3. the report arrived before that block was published.
// Rule 3 matters because every receipt in a published block is public, so a
// report made afterwards could be anyone copying someone else's purchase.
// Only verified rows count in the ranks.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LOOKBACK_SLACK_MS } from "./spend-record.js";

const MAX_AMOUNT_USD = 100;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FUTURE_SLACK_MS = 10 * 60 * 1000;
// After this long without the receipt appearing, stop asking.
const GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const SWEEP_GAP_MS = 60 * 1000;
export const MAX_ROWS = 20_000;
export const RECENT_LIMIT = 50;

// Control characters and the characters that can reorder text on screen.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function text(value, max) {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t.length >= 1 && t.length <= max && !UNSAFE_TEXT.test(t) ? t : null;
}

function matching(value, pattern) {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

// Returns { value } or { fields: [{ field, message }] }. Only the listed
// fields are read, so anything else in the request is ignored.
export function validateReport(body, now = Date.now()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { fields: [{ field: "body", message: "Send a JSON object." }] };
  }
  const fields = [];
  const take = (field, value, message) => {
    if (value === null) fields.push({ field, message });
    return value;
  };

  const installId = take("install_id", matching(body.install_id, /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/),
    "3 to 64 letters, digits, dots, underscores or hyphens.");
  const label = take("label", body.label === "ours" || body.label === "outside" ? body.label : null,
    'Use "ours" or "outside".');
  const task = take("task", text(body.task, 200), "1 to 200 characters of plain text.");
  const intent = take("intent", matching(body.intent, /^[A-Za-z0-9_]{2,80}$/), "2 to 80 letters, digits or underscores.");
  const miner = take("miner", text(body.miner, 80), "1 to 80 characters of plain text.");

  let amount = null;
  const usd = body.amount_usd;
  if (typeof usd === "number" && Number.isFinite(usd) && usd > 0 && usd <= MAX_AMOUNT_USD) {
    const micro = Math.round(usd * 1e6);
    if (micro > 0 && Math.abs(usd * 1e6 - micro) < 1e-6) amount = micro;
  }
  take("amount_usd", amount, `A number above 0, at most ${MAX_AMOUNT_USD}, with at most 6 decimals.`);

  const hash = take("receipt_hash", matching(body.receipt_hash, /^0x[0-9a-fA-F]{64}$/), "0x followed by 64 hex characters.");

  let boughtAt = null;
  if (matching(body.bought_at, ISO_TIME)) {
    const t = Date.parse(body.bought_at);
    if (Number.isFinite(t) && t <= now + FUTURE_SLACK_MS && t >= now - MAX_AGE_MS) boughtAt = new Date(t).toISOString();
  }
  take("bought_at", boughtAt, "An ISO 8601 time with a time zone, within the last 30 days.");

  if (fields.length) return { fields };
  return {
    value: {
      installId: installId.toLowerCase(),
      claimedLabel: label,
      task,
      intent: intent.toUpperCase(),
      miner,
      amountUusdc: amount,
      receiptHash: hash.toLowerCase(),
      boughtAt,
    },
  };
}

// Compares a reported row with Telegraph's delivery row.
export function judgeRow(row, delivery) {
  if (delivery.class !== "paid_consumer") return "not_paid";
  if (Number(delivery.usdc) !== row.amountUusdc) return "amount_mismatch";
  if (String(delivery.intent).toUpperCase() !== row.intent) return "intent_mismatch";
  if (/^\d+$/.test(row.miner) && row.miner !== String(delivery.miner_id)) return "miner_mismatch";
  if (Date.parse(row.receivedAt) >= delivery.closedAt) return "reported_late";
  return "verified";
}

export class SpendError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const lowerSet = (list) => new Set([...(list ?? [])].map((s) => String(s).trim().toLowerCase()).filter(Boolean));

export function createSpendBoard({ file, record, ourInstallIds = [], ourWallets = [], now = Date.now, maxRows = MAX_ROWS }) {
  const ourIds = lowerSet(ourInstallIds);
  const wallets = lowerSet(ourWallets);
  let rows = load(file);
  const hashes = new Set(rows.map((r) => r.receiptHash));
  let lastSweepAt = 0;
  let sweeping = null;

  function save() {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ rows }));
    renameSync(`${file}.tmp`, file);
  }

  function add(report) {
    if (hashes.has(report.receiptHash)) {
      throw new SpendError("DUPLICATE_RECEIPT", "This receipt has already been reported.", 409);
    }
    let evicted = null;
    if (rows.length >= maxRows) {
      // Make room by dropping a row that can never count, or failing that one
      // Telegraph's published blocks do not hold.
      let i = rows.findIndex((r) => r.status !== "verified" && r.final);
      if (i < 0) i = rows.findIndex((r) => r.status === "not_found");
      if (i < 0) throw new SpendError("BOARD_FULL", "The board cannot take more reports right now.", 503);
      [evicted] = rows.splice(i, 1);
    }
    const row = { ...report, receivedAt: new Date(now()).toISOString(), status: "waiting", final: false, record: null };
    rows.push(row);
    try {
      save();
    } catch (err) {
      rows.pop();
      if (evicted) rows.push(evicted);
      console.error("[spend] could not save:", err.message);
      throw new SpendError("STORAGE_FAILED", "The report could not be saved. Try again.", 503);
    }
    if (evicted) hashes.delete(evicted.receiptHash);
    hashes.add(row.receiptHash);
    return row;
  }

  async function runSweep() {
    const open = rows.filter((r) => !r.final);
    if (open.length === 0) return;
    const { found, newestClosedAt } = await record.find(
      open.map((r) => ({ hash: r.receiptHash, boughtAt: Date.parse(r.boughtAt) })),
    );
    for (const row of open) {
      const delivery = found.get(row.receiptHash);
      if (delivery) {
        row.status = judgeRow(row, delivery);
        row.final = true;
        row.record = {
          epoch: delivery.epoch,
          payer: String(delivery.payer).toLowerCase(),
          minerId: String(delivery.miner_id),
          intent: String(delivery.intent),
          amountUusdc: Number(delivery.usdc),
        };
        continue;
      }
      const bought = Date.parse(row.boughtAt);
      const received = Date.parse(row.receivedAt);
      // "Not found" needs a published block that closed after the purchase.
      const passed = newestClosedAt !== null && newestClosedAt > Math.max(bought, received) + SWEEP_GAP_MS;
      const old = now() - received > GIVE_UP_MS && newestClosedAt !== null && newestClosedAt > bought + LOOKBACK_SLACK_MS;
      row.status = passed ? "not_found" : "waiting";
      row.final = passed && old;
    }
    save();
  }

  // Checks open rows against Telegraph, at most once a minute.
  function sweep({ force = false } = {}) {
    if (sweeping) return sweeping;
    if (!force && now() - lastSweepAt < SWEEP_GAP_MS) return Promise.resolve();
    lastSweepAt = now();
    sweeping = runSweep()
      .catch((err) => console.warn("[spend] could not check receipts:", err.message))
      .finally(() => { sweeping = null; });
    return sweeping;
  }

  // The client's label is only ever allowed to move a row towards "ours". An
  // install is ours if it is on our list, or has a verified purchase that was
  // paid from one of our wallets or that it reported as ours. A wallet used by
  // a listed install counts as one of ours.
  function ourSide() {
    const payers = new Set(wallets);
    for (const r of rows) if (r.status === "verified" && ourIds.has(r.installId)) payers.add(r.record.payer);
    const installs = new Set(ourIds);
    for (const r of rows) {
      if (r.status === "verified" && (r.claimedLabel === "ours" || payers.has(r.record.payer))) installs.add(r.installId);
    }
    return { installs, payers };
  }

  function publicRow(r, { installs, payers }) {
    const isOurs = installs.has(r.installId) || r.claimedLabel === "ours" || payers.has(r.record?.payer);
    return {
      install_id: r.installId,
      label: isOurs ? "ours" : "outside",
      task: r.task,
      intent: r.intent,
      miner: r.miner,
      amount_usd: r.amountUusdc / 1e6,
      receipt_hash: r.receiptHash,
      bought_at: r.boughtAt,
      received_at: r.receivedAt,
      verified: r.status === "verified",
      check: r.status,
      epoch: r.record?.epoch ?? null,
      record_miner_id: r.record?.minerId ?? null,
    };
  }

  function view() {
    const ours = ourSide();
    const installs = new Map();
    const totals = {
      outside: { installs: 0, purchases: 0, uusdc: 0, unverified: 0 },
      ours: { installs: 0, purchases: 0, uusdc: 0, unverified: 0 },
    };
    for (const r of rows) {
      const shown = publicRow(r, ours);
      // A row lands in the same group as the label shown on it.
      const key = `${shown.label}|${r.installId}`;
      let it = installs.get(key);
      if (!it) {
        it = { install_id: r.installId, label: shown.label, purchases: 0, uusdc: 0, unverified: 0, last: r.boughtAt };
        installs.set(key, it);
      }
      const total = totals[shown.label];
      if (shown.verified) {
        it.purchases++;
        it.uusdc += r.amountUusdc;
        total.purchases++;
        total.uusdc += r.amountUusdc;
      } else {
        it.unverified++;
        total.unverified++;
      }
      if (r.boughtAt > it.last) it.last = r.boughtAt;
    }

    const ordered = [...installs.values()].sort(
      (a, b) => b.uusdc - a.uusdc || b.purchases - a.purchases || a.install_id.localeCompare(b.install_id),
    );
    let place = 0;
    let rank = null;
    let previous = null;
    const ranked = ordered.map((it) => {
      if (it.purchases > 0) {
        place++;
        if (it.uusdc !== previous) rank = place;
        previous = it.uusdc;
        totals[it.label].installs++;
      } else {
        rank = null;
      }
      return {
        rank,
        install_id: it.install_id,
        label: it.label,
        verified_usd: it.uusdc / 1e6,
        verified_purchases: it.purchases,
        unverified_purchases: it.unverified,
        last_bought_at: it.last,
      };
    });

    const shape = (t) => ({
      installs: t.installs,
      verified_purchases: t.purchases,
      verified_usd: t.uusdc / 1e6,
      unverified_purchases: t.unverified,
    });
    return {
      totals: { outside: shape(totals.outside), ours: shape(totals.ours) },
      installs: ranked,
      recent: rows
        .slice()
        .sort((a, b) => b.boughtAt.localeCompare(a.boughtAt))
        .slice(0, RECENT_LIMIT)
        .map((r) => publicRow(r, ours)),
      reports: rows.length,
    };
  }

  return { add, sweep, view, describe: (row) => publicRow(row, ourSide()) };
}

// A missing file is an empty board. A damaged one stops the app from writing
// over it, so nothing recorded is silently lost.
function load(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  try {
    const { rows } = JSON.parse(raw);
    if (Array.isArray(rows)) return rows;
  } catch {
    /* handled below */
  }
  const aside = `${file}.damaged-${Date.now()}`;
  renameSync(file, aside);
  console.error(`[spend] ${file} could not be read. Kept as ${aside}; starting empty.`);
  return [];
}
