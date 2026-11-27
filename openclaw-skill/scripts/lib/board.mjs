// Optional spend board. Off unless BOARD_URL is set. Sends exactly the eight
// fields below and nothing else: no question, no answer, no key.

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

export function spendReport({ id, env, task, intent, miner, chargedMicros, receiptHash, at }) {
  return {
    install_id: id,
    label: env.SPEND_LABEL === "ours" ? "ours" : "outside",
    task,
    intent,
    miner: miner ?? null,
    amount_usd: chargedMicros / 1e6,
    receipt_hash: receiptHash ?? null,
    bought_at: at,
  };
}

// Never throws: a board problem must not affect a purchase.
export async function reportSpend({ dir, env, fetchFn = fetch, ...purchase }) {
  const base = (env.BOARD_URL ?? "").trim().replace(/\/+$/, "");
  if (!base) return { sent: false };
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
