import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, askMiner, accountBalance, readPayment, readPayments } from "../src/telegraph.js";
import { describePayment, shapeLookupVerdict } from "../src/mcp.js";

const receipt = { receipt_hash: "0xaaa", miner: "6121", intent: "GAS_PRICE", amount_uusdc: "10000", rail: "escrow" };
const reply = (status, json) => async () => new Response(JSON.stringify(json), { status });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "asklens-pay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "payments.jsonl");
}

// Records every request and answers like the backend does.
function backend(calls) {
  const node = { miner_id: "9002", miner_name: "TxLens", result: { answer: "12 gwei" }, cost_usd: 0.01, signal_hash: "0xsig" };
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ result: node, receipt }), { status: 201 });
  };
}

test("a routed ask goes to /engine/ask with the key and keeps the receipt", async (t) => {
  const calls = [];
  const file = scratch(t);
  const out = await ask("gas?", { surface: "x" }, { apiKey: "test-key", fetchFn: backend(calls), paymentsFile: file });

  assert.match(calls[0].url, /\/engine\/ask$/);
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: "gas?" });
  assert.equal(out.body.result.answer, "12 gwei");
  assert.equal(out.settlement, null);
  assert.equal(out.payment.minerId, "9002");
  assert.equal(out.payment.receiptMinerId, "6121");
  assert.equal(out.payment.minerName, "TxLens");
  assert.equal(out.payment.amountUsd, 0.01);
  assert.equal(out.payment.receiptHash, "0xaaa");

  const [row] = readPayments(file);
  assert.equal(row.receiptHash, "0xaaa");
  assert.equal(row.amountUsd, 0.01);
  assert.equal(row.signalHash, "0xsig");
});

test("a named miner call goes to /engine/ask/{id} with the same request body", async (t) => {
  const calls = [];
  const request = { method: "GET", endpoint: "/gas-price", payload: { chain: "ethereum" } };
  await askMiner("9002", request, { apiKey: "test-key", fetchFn: backend(calls), paymentsFile: scratch(t) });
  assert.match(calls[0].url, /\/engine\/ask\/9002$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), request);
});

test("without a key the old x402 route is used", async () => {
  const urls = [];
  const fetchFn = async (url, init) => {
    urls.push(url);
    assert.equal(init.headers.Authorization, undefined);
    return new Response(JSON.stringify({ result: "ok" }), { status: 200 });
  };
  await ask("gas?", undefined, { apiKey: "", fetchFn });
  await askMiner("9002", { method: "GET", endpoint: "/gas-price", payload: {} }, { apiKey: "", fetchFn });
  assert.match(urls[0], /\/engine\/v1\/ask$/);
  assert.match(urls[1], /\/engine\/v1\/ask\/9002$/);
});

test("a low balance is named, hides the account figures and records nothing", async (t) => {
  const file = scratch(t);
  const fetchFn = reply(400, { message: "Insufficient escrow balance: $0.02 effective, this call costs $0.26" });
  await assert.rejects(ask("gas?", undefined, { apiKey: "test-key", fetchFn, paymentsFile: file }), (err) => {
    assert.equal(err.code, "BALANCE_TOO_LOW");
    assert.equal(err.status, 402);
    assert.doesNotMatch(err.message, /0\.02/);
    assert.equal(err.details, null);
    return true;
  });
  assert.deepEqual(readPayments(file), []);
});

test("a rejected key and a refused request get their own codes", async () => {
  await assert.rejects(ask("q", undefined, { apiKey: "k", fetchFn: reply(401, {}) }), { code: "KEY_REJECTED", status: 503 });
  await assert.rejects(ask("q", undefined, { apiKey: "k", fetchFn: reply(422, { warnings: ["no miner"] }) }), { code: "REQUEST_REFUSED", message: "no miner" });
});

test("a slow key-mode ask stops at its deadline", async () => {
  const fetchFn = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  await assert.rejects(ask("q", undefined, { apiKey: "k", fetchFn, timeoutMs: 20 }), { code: "ENGINE_TIMEOUT" });
});

test("a routed ask that paid two miners keeps both and adds them up", () => {
  const node = {
    miner_id: "9002",
    miner_name: "TxLens",
    payments: [
      { miner: "txlens", amount_uusdc: 10000, receipt_hash: "0xaaa" },
      { miner: "other", amount_uusdc: 10000, receipt_hash: "0xbbb" },
    ],
  };
  const payment = readPayment(node, receipt);
  assert.equal(payment.rows.length, 2);
  assert.equal(payment.rows[0].minerId, "9002");
  assert.equal(payment.rows[1].minerName, "other");
  assert.equal(payment.totalUsd, 0.02);
  assert.match(describePayment(payment), /receipt 0xaaa\nPaid: \$0\.01 to other, receipt 0xbbb/);
});

test("a tool answer shows the receipt, and shows nothing when there is none", () => {
  const payment = readPayment({ miner_name: "TxLens" }, receipt);
  const text = shapeLookupVerdict("eth", { ok: true, result: { answer: "12" }, payment }, "TxLens", "9002");
  assert.match(text, /Paid: \$0\.01 to TxLens, receipt 0xaaa/);
  assert.equal(describePayment(null), null);
  assert.equal(readPayment({}, null), null);
});

test("reads the account balance", async () => {
  const balance = await accountBalance({ apiKey: "k", fetchFn: reply(200, { escrowBalance: "5", effectiveBalance: 4.94, unbilled: 0.06 }) });
  assert.equal(balance.effectiveBalanceUsd, 4.94);
  assert.equal(balance.escrowBalanceUsd, 5);
  assert.equal(await accountBalance({ apiKey: "" }), null);
});
