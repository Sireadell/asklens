// Talking to Telegraph with an Anjoman key. The key lookup, the /engine/ask
// request and the miner call are adapted from the official `anjoman` skill,
// skills/anjoman/scripts/anjoman.mjs in github.com/telegraphprotocol/telegraph-mcp
// (MIT, see ../../NOTICE.md).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Fixed on purpose: the key is only ever sent to this address.
export const BACKEND_URL = "https://backend.telegraphprotocol.com";
export const NODE_URL = "https://devnode.telegraphprotocol.com";
const ASK_TIMEOUT_MS = 120_000;

// An auto-routed ask holds up to $0.26 while it runs and is billed only for the
// answers used. That hold is the most one such purchase can cost.
export const AUTO_HOLD_MICROS = 260_000;
// A second answer is bought from one named miner. Dearer miners are skipped.
export const MAX_SECOND_PRICE_MICROS = 50_000;

export function readKey(env = process.env) {
  const fromEnv = (env.TELEGRAPH_API_KEY || env.ANJOMAN_API_KEY || "").trim();
  if (fromEnv) return fromEnv;
  const file = join(env.ANJOMAN_HOME || join(homedir(), ".anjoman"), "key");
  try {
    if (existsSync(file)) return readFileSync(file, "utf8").trim();
  } catch {
    // Unreadable counts as no key.
  }
  return "";
}

// Connection failures that happen before anything reaches the server.
const NEVER_SENT = new Set(["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

export class AskError extends Error {
  // billed: false means certainly nothing was charged; "unknown" means it may have been.
  constructor(message, billed) {
    super(message);
    this.billed = billed;
  }
}

function message(body) {
  if (typeof body === "string") return body.slice(0, 200);
  const m = body?.message ?? body?.error ?? body?.reason;
  return Array.isArray(m) ? m.join(", ") : typeof m === "string" ? m.slice(0, 200) : "";
}

export async function askTelegraph({ query, intent, params, miner, key, fetchFn = fetch }) {
  if (!key) throw new AskError("No key. Set TELEGRAPH_API_KEY to an Anjoman API key.", false);
  const path = miner ? `/engine/ask/${encodeURIComponent(miner)}` : "/engine/ask";
  const clean = (text) => String(text).split(key).join("[key]");
  let res;
  let text;
  try {
    res = await fetchFn(`${BACKEND_URL}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, intent, ...(Object.keys(params ?? {}).length && { params }) }),
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    const billed = NEVER_SENT.has(err?.cause?.code) ? false : "unknown";
    throw new AskError(clean(`Could not complete the request to Telegraph: ${err.message}`), billed);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    // A refused request (4xx) is not charged. A server fault might have been.
    const billed = res.status >= 400 && res.status < 500 && res.status !== 408 ? false : "unknown";
    throw new AskError(clean(`${res.status} from ${path}: ${message(body) || "no message"}`), billed);
  }
  if (!body || typeof body !== "object") throw new AskError(`Unreadable reply from ${path}.`, "unknown");
  return readReply(body);
}

const whole = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" && Number(v) >= 0 ? Number(v) : null);

// Turns the reply ({ result: node body, receipt }) into one flat shape.
export function readReply(reply) {
  const node = reply.result && typeof reply.result === "object" ? reply.result : { result: reply.result };
  const f = node.fulfillment ?? null;
  // Charges are listed on the reply itself, or under fulfillment when the node
  // had to ask more miners.
  const rows = [f?.payments, node.payments].find((list) => Array.isArray(list) && list.length) ?? [];
  const fields = node.field_status && typeof node.field_status === "object" ? Object.values(node.field_status) : [];
  const receipt = reply.receipt?.receipt ?? reply.receipt ?? null;

  let chargedMicros = null;
  const rowAmounts = rows.map((r) => whole(r?.amount_uusdc));
  if (rows.length && rowAmounts.every((a) => a !== null)) chargedMicros = rowAmounts.reduce((a, b) => a + b, 0);
  else if (!rows.length && whole(receipt?.amount_uusdc) !== null) chargedMicros = whole(receipt.amount_uusdc);
  else if (whole(node.cost_usd) !== null) chargedMicros = Math.round(whole(node.cost_usd) * 1e6);

  // A miner is named by number (miner_id) or by short name (miner), so both are kept.
  const used = [node.miner_id, ...rows.flatMap((r) => [r?.miner_id, r?.miner])].filter((v) => v !== undefined && v !== null && v !== "");
  const miner = node.miner_name || rows[0]?.miner_name || rows[0]?.miner || node.miner_id;
  // One entry per billed call, each with its own receipt: what a spend board
  // can check against Telegraph's public record.
  const name = (id) => (id !== undefined && String(id) === String(node.miner_id) ? node.miner_name : undefined);
  const bills = rows.length
    ? rows.map((r) => ({
        micros: whole(r?.amount_uusdc),
        receiptHash: r?.receipt_hash ?? (rows.length === 1 ? receipt?.receipt_hash : null) ?? null,
        miner: r?.miner_name ?? name(r?.miner_id) ?? (rows.length === 1 ? node.miner_name : undefined) ?? r?.miner ?? r?.miner_id ?? null,
        intent: r?.intent ?? node.intent ?? null,
      }))
    : [{ micros: chargedMicros, receiptHash: receipt?.receipt_hash ?? receipt?.receiptHash ?? null, miner: miner ?? null, intent: receipt?.intent ?? node.intent ?? null }];

  const conflicts = f?.conflicts ?? f?.disagreements;

  return {
    answer: node.result,
    status: String(f?.status ?? (fields.some((v) => v !== "ok") ? "partial" : "answered")).toLowerCase(),
    // When no miner can answer, the node may hand the question to a general
    // model. That is a guess, not a bought answer. "ranked_fallback" is not
    // that: it is the next ranked miner answering in place of the first.
    fallback: Boolean(node.delivery) && !["specialist", "ranked_fallback"].includes(node.delivery),
    conflict: Array.isArray(conflicts) ? conflicts.length > 0 : Boolean(conflicts),
    chargedMicros,
    bills,
    minerIds: [...new Set(used.map(String))],
    miner: miner === undefined || miner === null ? null : String(miner),
    receiptHash: receipt?.receipt_hash ?? receipt?.receiptHash ?? rows.find((r) => r?.receipt_hash)?.receipt_hash ?? null,
  };
}

// Picks other miners for a second answer: active, ranked on this intent, not
// the ones already used and not run from the same wallet. Best rank first.
export function chooseSecondMiners(miners, intentId, usedIds, maxMicros = MAX_SECOND_PRICE_MICROS) {
  const used = new Set(usedIds.map(String));
  const wasUsed = (m) => used.has(String(m.id)) || used.has(m.slug);
  const usedWallets = new Set(miners.filter(wasUsed).map((m) => m.wallet_address?.toLowerCase()).filter(Boolean));
  return miners
    .map((m) => {
      const scores = (m.scores ?? []).filter((s) => s.intent_id === intentId);
      const latest = scores.sort((a, b) => b.epoch_id - a.epoch_id)[0];
      return { id: String(m.id), slug: m.slug, name: m.slug || m.name, wallet: m.wallet_address?.toLowerCase(), status: m.activation_status, priceMicros: whole(m.min_price_usdc), latest };
    })
    .filter((m) => m.latest && m.latest.score > 0 && m.status === "active" && !wasUsed(m) && !usedWallets.has(m.wallet))
    .filter((m) => m.priceMicros !== null && m.priceMicros <= maxMicros)
    .sort((a, b) => b.latest.epoch_id - a.latest.epoch_id || a.latest.rank - b.latest.rank);
}

export async function listMiners(fetchFn = fetch) {
  const res = await fetchFn(`${NODE_URL}/miner-dispatcher/integrations`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`The miner list answered ${res.status}.`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error("The miner list was not readable.");
  return list;
}
