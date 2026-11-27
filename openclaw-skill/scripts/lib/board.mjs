// Optional spend board. Off unless BOARD_URL is set. Sends one report per
// billed call, with exactly the eight fields below and nothing else: no
// question, no answer, no key. The board only counts a report that arrives
// before Telegraph publishes the block holding that call, so it is sent at once.

import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export function installId(dir) {
  const file = join(dir, "install-id");
  try {
    writeFileSync(file, `${randomUUID()}\n`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  return readFileSync(file, "utf8").trim();
}

// The board refuses an empty name, and reads a bare number as a miner number to
// be matched against the record, so a name is never empty or only digits.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function minerName(miner) {
  const name = String(miner ?? "").replace(UNSAFE, "").trim().slice(0, 80).trim();
  if (!name) return "unknown";
  return /^\d+$/.test(name) ? `miner-${name}` : name;
}

export function spendReport({ id, env, task, intent, miner, chargedMicros, receiptHash, at }) {
  return {
    install_id: id,
    label: env.SPEND_LABEL === "ours" ? "ours" : "outside",
    task,
    intent,
    miner: minerName(miner),
    amount_usd: chargedMicros / 1e6,
    receipt_hash: receiptHash,
    bought_at: at,
  };
}

// Never throws: a board problem must not affect a purchase.
export async function reportSpend({ dir, env, fetchFn = fetch, ...purchase }) {
  const base = (env.BOARD_URL ?? "").trim().replace(/\/+$/, "");
  if (!base) return { sent: false };
  if (!/^0x[0-9a-fA-F]{64}$/.test(purchase.receiptHash ?? "")) {
    return { sent: false, error: "this purchase came with no receipt, so the board could not check it" };
  }
  try {
    if (!/^https?:\/\//i.test(base)) throw new Error("BOARD_URL must start with http:// or https://");
    const res = await fetchFn(`${base}/api/spend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(spendReport({ id: installId(dir), env, ...purchase })),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { sent: false, error: `the board answered ${res.status}` };
    return { sent: true };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}
