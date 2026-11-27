// Checks what the skill sends against the spend board's own validator.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runTask } from "../scripts/lib/run.mjs";
import { spendReport } from "../scripts/lib/board.mjs";
import { tempDir, config, reply, network, RECEIPT } from "./helpers.mjs";

// The board lives in the same repository. SPEND_BOARD_FILE points elsewhere.
const boardFile = process.env.SPEND_BOARD_FILE || fileURLToPath(new URL("../../src/spend.js", import.meta.url));
const board = existsSync(boardFile) ? await import(pathToFileURL(resolve(boardFile))) : null;
const skip = board ? false : "the spend board is not in this copy of the repository";

const OTHER = `0x${"cd".repeat(32)}`;
const live = () => JSON.parse(readFileSync(new URL("./fixtures/crypto-price.json", import.meta.url), "utf8"));
const doubleCheck = () =>
  network({ first: reply({ price_usd: 9 }, { status: "partial" }), second: reply({ price_usd: 9 }, { miner: 22, receipt: OTHER }) });

async function buy(t, fetchFn) {
  const c = config();
  return runTask(c.tasks[0], c, { dir: tempDir(t), key: "k", env: { BOARD_URL: "http://localhost:1" }, fetchFn });
}

async function reportsFor(t, net) {
  const out = await buy(t, net);
  return { out, bodies: net.reports().map((r) => r.body) };
}

test("a real purchase passes the board's validator and matches its receipt", { skip }, async (t) => {
  const { bodies } = await reportsFor(t, network({ first: live() }));
  assert.equal(bodies.length, 1);
  const { value, fields } = board.validateReport(bodies[0]);
  assert.equal(fields, undefined, JSON.stringify(fields));
  // A made-up record row carrying the same facts as the real reply.
  const delivery = { class: "paid_consumer", usdc: 10_000, intent: "CRYPTO_PRICE_USD", miner_id: "2865", closedAt: Date.now() + 60_000 };
  assert.equal(board.judgeRow({ ...value, receivedAt: new Date().toISOString() }, delivery), "verified");
});

test("both answers of a double check are reported, and both pass", { skip }, async (t) => {
  const { bodies } = await reportsFor(t, doubleCheck());
  assert.deepEqual(bodies.map((b) => b.receipt_hash), [RECEIPT, OTHER]);
  for (const body of bodies) assert.equal(board.validateReport(body).fields, undefined);
});

test("awkward miner names still pass the validator", { skip }, () => {
  for (const miner of [null, "", "32003", "x".repeat(200), "bad‮name\n"]) {
    const body = spendReport({
      id: "11111111-2222-3333-4444-555555555555", env: {}, task: "job", intent: "CRYPTO_PRICE_USD",
      miner, chargedMicros: 1, receiptHash: RECEIPT, at: new Date().toISOString(),
    });
    assert.equal(board.validateReport(body).fields, undefined, String(miner));
  }
});

test("each billed call on one reply gets its own report", async (t) => {
  const two = live();
  two.result.payments.push({ miner: "other-miner", intent: "CRYPTO_PRICE_USD", amount_uusdc: 20_000, receipt_hash: OTHER });
  const { bodies } = await reportsFor(t, network({ first: two }));
  assert.deepEqual(bodies.map((b) => [b.amount_usd, b.miner, b.receipt_hash.slice(0, 6)]), [
    [0.01, "crypto-kraken", "0x3e6f"],
    [0.02, "other-miner", "0xcdcd"],
  ]);
});

test("a purchase with no receipt is not reported, and says so", async (t) => {
  const { bodies, out } = await reportsFor(t, network({ first: reply({ price_usd: 5 }, { receipt: null }) }));
  assert.equal(bodies.length, 0);
  assert.match(out.warnings.join(" "), /no receipt/);
});

test("a hanging or failing board never blocks or repeats a purchase", async (t) => {
  const net = doubleCheck();
  const order = [];
  const hanging = [];
  const fetchFn = async (url, init) => {
    if (url.endsWith("/api/spend")) {
      order.push("report");
      // The first report hangs until the second purchase has been made.
      if (order.length === 2) return new Promise((_, reject) => hanging.push(reject));
      hanging.forEach((fail) => fail(new Error("board down")));
      throw new Error("board down");
    }
    if (url.includes("/engine/ask")) order.push("ask");
    return net(url, init);
  };
  const out = await buy(t, fetchFn);
  assert.deepEqual(order, ["ask", "report", "ask", "report"]);
  assert.equal(out.result.status, "confirmed");
  assert.equal(out.warnings.filter((w) => /Spend board not updated/.test(w)).length, 2);
});
