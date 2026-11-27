// A stand-in for Telegraph and the spend board. No test touches the network.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTaskFile } from "../scripts/lib/config.mjs";

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "asklens-buyer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function config({ cap = 1, budget = 1, extra = "", intent = "CRYPTO_PRICE" } = {}, env = {}) {
  const subject = {
    CRYPTO_PRICE: "symbol: BTC",
    WEATHER_CHECK: "city: London",
    WEB_SEARCH: "question: What is new?",
    QUESTION_ANSWERING: "question: What is new?",
  }[intent];
  return parseTaskFile(
    `daily_cap_usd: ${cap}\n\ntasks:\n\n- name: job\n  interval: 1h\n  intent: ${intent}\n  daily_budget_usd: ${budget}\n  ${subject}\n${extra}`,
    env,
  );
}

export const RECEIPT = `0x${"ab".repeat(32)}`;

export const reply = (answer, { miner = 11, status = "complete", micros = 10_000, receipt = RECEIPT, conflicts, delivery } = {}) => ({
  result: {
    delivery,
    result: answer,
    miner_id: miner,
    miner_name: `miner-${miner}`,
    fulfillment: { status, payments: [{ miner_id: miner, miner_name: `miner-${miner}`, amount_uusdc: micros, receipt_hash: receipt }], conflicts },
  },
});

export const miner = (id, rank, extra = {}) => ({
  id: String(id),
  slug: `miner-${id}`,
  wallet_address: `0x${id}`,
  activation_status: "active",
  min_price_usdc: 10_000,
  scores: [{ intent_id: "CRYPTO_PRICE_USD", epoch_id: 5, rank, score: 0.9 }, { intent_id: "WEATHER_CHECK_TEMPERATURE", epoch_id: 5, rank, score: 0.9 }],
  ...extra,
});

const response = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

// first and second are a reply object, { http, body } or an Error to throw.
export function network({ first, second, miners = [miner(11, 1), miner(22, 2)], board = 200 } = {}) {
  const calls = [];
  const give = (what) => {
    if (what instanceof Error) throw what;
    return what.http ? response(what.body ?? { message: "no" }, what.http) : response(what);
  };
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/miner-dispatcher/integrations")) return response(miners);
    if (url.endsWith("/api/spend")) return response({}, board);
    if (url.endsWith("/engine/ask")) return give(first);
    if (url.includes("/engine/ask/")) return give(typeof second === "function" ? second(url) : second);
    throw new Error(`unexpected request ${url}`);
  };
  fetchFn.calls = calls;
  fetchFn.asks = () => calls.filter((c) => c.url.includes("/engine/ask"));
  fetchFn.reports = () => calls.filter((c) => c.url.endsWith("/api/spend"));
  return fetchFn;
}

export const ledgerOf = (dir) => JSON.parse(readFileSync(join(dir, "ledger.json"), "utf8"));
