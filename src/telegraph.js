// Everything that talks to Telegraph's Engine.
//
// Two ways to pay, picked by whether TELEGRAPH_API_KEY is set:
//
//   key    An Anjoman API key, sent as a bearer token to {backend}/engine/ask
//          (routed ask) or /engine/ask/{minerId} (named miner). The Anjoman
//          account pays from its own test balance and the reply carries a
//          payment receipt. Route shapes follow telegraph-mcp (MIT),
//          skills/anjoman/scripts/anjoman.mjs.
//   x402   Fallback when no key is set. The first attempt comes back 402 with
//          the price and pay-to address, the wrapped fetch signs a payment and
//          retries. Settlement only happens on a 2xx, so a refused request
//          (422) is free.
import { appendFileSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { config } from "./config.js";

let payFetch = null;
let payerAddress = null;

export function paymentReady() {
  return Boolean(config.apiKey) || payFetch !== null;
}

export function getPayerAddress() {
  return payerAddress;
}

export function initPayments() {
  if (config.apiKey) {
    console.log("[telegraph] paying through the Anjoman key route");
    return "key";
  }
  if (!config.privateKey) {
    console.warn("[x402] no TELEGRAPH_API_KEY or EVM_PRIVATE_KEY set, so asks cannot be paid for");
    return null;
  }
  const key = config.privateKey.startsWith("0x") ? config.privateKey : `0x${config.privateKey}`;
  const account = privateKeyToAccount(key);
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: account });
  payFetch = wrapFetchWithPayment(fetch, client);
  payerAddress = account.address;
  console.log(`[x402] paying from ${account.address}`);
  return payFetch;
}

export class EngineError extends Error {
  constructor(code, message, status = 502, details = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export async function postToEngine(path, body, { timeoutMs = config.askTimeoutMs, fetchFn = payFetch } = {}) {
  if (!fetchFn) {
    throw new EngineError(
      "PAYMENT_NOT_CONFIGURED",
      "This app cannot pay Telegraph yet: no wallet key is configured. Each answer costs $0.01 in test USDC.",
      503
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetchFn(`${config.engineBaseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === "AbortError") {
      throw new EngineError("ENGINE_TIMEOUT", `Telegraph took longer than ${timeoutMs}ms to answer.`, 504);
    }
    throw new EngineError("ENGINE_NETWORK_ERROR", `Could not reach Telegraph: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* handled below */
  }

  if (res.status === 402) {
    throw new EngineError("PAYMENT_FAILED", "Payment for this request did not go through. The app's test USDC balance may be empty.", 402, parsed);
  }
  if (res.status === 422) {
    // Telegraph predicted the call would fail and charged nothing.
    const warnings = parsed?.warnings ?? [];
    throw new EngineError("REQUEST_REFUSED", warnings[0] ?? "Telegraph refused this request before running it. You were not charged.", 422, parsed);
  }
  if (!res.ok) {
    throw new EngineError("ENGINE_HTTP_ERROR", `Telegraph returned HTTP ${res.status}.`, 502, parsed ?? text.slice(0, 300));
  }
  if (!parsed) {
    throw new EngineError("ENGINE_INVALID_JSON", "Telegraph returned a response this app could not read.");
  }

  let settlement = null;
  const header = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  if (header) {
    try {
      settlement = decodePaymentResponseHeader(header);
    } catch {
      settlement = null;
    }
  }
  return { body: parsed, settlement };
}

function refusal(status, body) {
  const raw = body?.message ?? body?.error ?? body?.reason ?? "";
  const message = Array.isArray(raw) ? raw.join(", ") : String(raw);
  // These messages stay generic on purpose: they reach visitors, and the raw
  // reply can name the account's balance.
  if (status === 402 || /insufficient (escrow )?balance/i.test(message)) {
    return new EngineError("BALANCE_TOO_LOW", "The app's Telegraph balance is too low to pay for this answer. You were not charged.", 402);
  }
  if (status === 401 || status === 403) {
    return new EngineError("KEY_REJECTED", "Telegraph did not accept this app's payment key. You were not charged.", 503);
  }
  if (status === 422) {
    const warnings = body?.warnings ?? [];
    return new EngineError("REQUEST_REFUSED", warnings[0] ?? "Telegraph refused this request before running it. You were not charged.", 422, body);
  }
  if (status === 429) {
    return new EngineError("RATE_LIMITED", "Telegraph is receiving too many requests from this app. Try again shortly.", 429);
  }
  return new EngineError("ENGINE_HTTP_ERROR", `Telegraph returned HTTP ${status}.`, 502, body);
}

function usd(microUsdc) {
  if (microUsdc === null || microUsdc === undefined || microUsdc === "") return null;
  const n = Number(microUsdc);
  return Number.isFinite(n) ? n / 1e6 : null;
}

// Who was paid, how much, and the receipt hash, from the payment receipt. A
// routed ask can pay more than one miner; those are in the reply's `payments`.
// The top-level fields describe the receipt's miner, `rows` lists everyone.
// The receipt numbers miners differently from the reply (seen live: TxLens is
// 9002 in the reply and 6121 on the receipt), so `minerId` is the reply's, the
// one the rest of the app uses, and `receiptMinerId` is the receipt's.
export function readPayment(node, receipt) {
  const listed = node?.fulfillment?.payments ?? node?.payments;
  const lead = receipt?.receipt_hash
    ? {
        minerId: String(node?.miner_id ?? "") || null,
        receiptMinerId: String(receipt.miner ?? "") || null,
        minerName: node?.miner_name ?? null,
        intent: receipt.intent ?? node?.intent ?? null,
        amountUsd: usd(receipt.amount_uusdc),
        receiptHash: receipt.receipt_hash,
      }
    : null;
  const rows = (Array.isArray(listed) ? listed : []).map((row) => {
    if (lead && row?.receipt_hash === lead.receiptHash) return lead;
    return {
      minerId: String(row?.miner_id ?? "") || null,
      minerName: row?.miner_name ?? row?.miner ?? null,
      intent: row?.intent ?? null,
      amountUsd: usd(row?.amount_uusdc),
      receiptHash: row?.receipt_hash ?? null,
    };
  });
  if (lead && !rows.includes(lead)) rows.unshift(lead);
  if (rows.length === 0) return null;
  const totalUsd = rows.reduce((sum, row) => sum + Math.round((row.amountUsd ?? 0) * 1e6), 0) / 1e6;
  return { ...(lead ?? rows[0]), rail: receipt?.rail ?? null, totalUsd, rows };
}

// One line per paid miner, kept so spend can be added up after a restart.
function recordPayment(payment, signalHash, file) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const at = new Date().toISOString();
    const lines = payment.rows.map((row) => JSON.stringify({ at, ...row, rail: payment.rail, signalHash }));
    appendFileSync(file, `${lines.join("\n")}\n`);
  } catch (err) {
    console.warn("[payments] could not write:", err.message);
  }
}

// Every payment kept so far, newest first.
export function readPayments(file = config.paymentsFile) {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line) => {
        try {
          return line.trim() ? [JSON.parse(line)] : [];
        } catch {
          return [];
        }
      })
      .reverse();
  } catch {
    return [];
  }
}

// Key mode. The backend answers { result: <node reply>, receipt }. The node
// reply is handed back as `body`, in the same shape the x402 route returns,
// with the payment added to it.
export async function postWithKey(path, body, { timeoutMs = config.askTimeoutMs, fetchFn = fetch, apiKey = config.apiKey, paymentsFile = config.paymentsFile } = {}) {
  if (!apiKey) {
    throw new EngineError("PAYMENT_NOT_CONFIGURED", "This app cannot pay Telegraph yet: no payment key is configured.", 503);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchFn(`${config.backendUrl}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (err.name === "AbortError") {
      throw new EngineError("ENGINE_TIMEOUT", `Telegraph took longer than ${timeoutMs}ms to answer.`, 504);
    }
    throw new EngineError("ENGINE_NETWORK_ERROR", `Could not reach Telegraph: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* handled below */
  }
  if (!res.ok) throw refusal(res.status, parsed);
  if (!parsed || typeof parsed !== "object") {
    throw new EngineError("ENGINE_INVALID_JSON", "Telegraph returned a response this app could not read.");
  }

  const node = parsed.result && typeof parsed.result === "object" ? { ...parsed.result } : { result: parsed.result };
  const payment = readPayment(node, parsed.receipt);
  if (payment) {
    node.payment = payment;
    node.cost_usd = payment.totalUsd;
    recordPayment(payment, node.signal_hash ?? null, paymentsFile);
  }
  return { body: node, settlement: null, payment };
}

// The Anjoman account's balance. Free to read. Null if there is no key or the
// read fails.
export async function accountBalance({ fetchFn = fetch, apiKey = config.apiKey, timeoutMs = 20_000 } = {}) {
  if (!apiKey) return null;
  try {
    const res = await fetchFn(`${config.backendUrl}/engine/escrow/balance`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const b = await res.json();
    const n = (v) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v));
    return {
      at: new Date().toISOString(),
      escrowBalanceUsd: n(b.escrowBalance),
      effectiveBalanceUsd: n(b.effectiveBalance),
      unbilledUsd: n(b.unbilled),
    };
  } catch {
    return null;
  }
}

// Auto-routed ask: Telegraph's own router reads the question, picks the intent
// and the miner, and tells us why. The key route is sent the question only, so
// callers must put what matters in the question itself.
export function ask(query, context, options = {}) {
  const { apiKey = config.apiKey, ...rest } = options;
  if (apiKey) return postWithKey("/engine/ask", { query }, { ...rest, apiKey });
  const payload = { query };
  if (context && Object.keys(context).length > 0) payload.context = context;
  return postToEngine("/v1/ask", payload, rest);
}

// Direct ask: we name the miner ourselves. Used for the second-opinion panel,
// where the point is to hear from a specific miner rather than the best one.
export function askMiner(minerId, { method, endpoint, payload }, options = {}) {
  const { apiKey = config.apiKey, ...rest } = options;
  const body = { method, endpoint, payload };
  if (apiKey) return postWithKey(`/engine/ask/${encodeURIComponent(minerId)}`, body, { ...rest, apiKey });
  return postToEngine(`/v1/ask/${minerId}`, body, rest);
}
