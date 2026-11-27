import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTask } from "../scripts/lib/run.mjs";
import { openLedger, spentOn, LedgerError } from "../scripts/lib/ledger.mjs";
import { tempDir, config, reply, network, ledgerOf, miner } from "./helpers.mjs";

const NOW = new Date("2026-11-27T12:00:00Z");
const good = () => reply({ price_usd: 90_000 });
const run = (c, dir, fetchFn, extra = {}) => runTask(c.tasks[0], c, { dir, key: "k", env: {}, fetchFn, clock: () => NOW, force: true, ...extra });
const spent = (dir) => spentOn(ledgerOf(dir), "2026-11-27").total;

test("a purchase inside both limits is booked at the billed amount, not the hold", async (t) => {
  const dir = tempDir(t);
  const out = await run(config(), dir, network({ first: good() }));
  assert.equal(out.outcome, "bought");
  assert.equal(spent(dir), 10_000);
});

test("daily cap refuses before any request is sent", async (t) => {
  const dir = tempDir(t);
  const net = network({ first: good() });
  const out = await run(config({ cap: 0.25 }), dir, net);
  assert.equal(out.outcome, "refused");
  assert.match(out.note, /daily cap/);
  assert.equal(net.calls.length, 0);
});

test("daily cap stops once the next hold no longer fits", async (t) => {
  const dir = tempDir(t);
  const net = network({ first: good() });
  const c = config({ cap: 0.28 });
  const outcomes = [];
  for (let i = 0; i < 5; i++) outcomes.push((await run(c, dir, net)).outcome);
  assert.deepEqual(outcomes, ["bought", "bought", "bought", "refused", "refused"]);
  assert.equal(net.asks().length, 3);
  assert.ok(spent(dir) <= 280_000);
});

test("task budget refuses while the daily cap still has room", async (t) => {
  const dir = tempDir(t);
  const c = config({ cap: 5, budget: 0.26 });
  const net = network({ first: good() });
  assert.equal((await run(c, dir, net)).outcome, "bought");
  const second = await run(c, dir, net);
  assert.equal(second.outcome, "refused");
  assert.match(second.note, /task budget/);
  assert.equal(net.asks().length, 1);
});

test("the daily cap counts spend from other tasks", async (t) => {
  const dir = tempDir(t);
  const c = config({ cap: 0.265, extra: "- name: other\n  interval: 1h\n  intent: CRYPTO_PRICE\n  daily_budget_usd: 1\n  symbol: BTC\n" });
  const net = network({ first: good() });
  await run(c, dir, net);
  const out = await runTask(c.tasks[1], c, { dir, key: "k", env: {}, fetchFn: net, clock: () => NOW });
  assert.equal(out.outcome, "refused");
});

test("limits reset on the next UTC day", async (t) => {
  const dir = tempDir(t);
  const c = config({ cap: 0.26 });
  const net = network({ first: good() });
  await run(c, dir, net);
  assert.equal((await run(c, dir, net)).outcome, "refused");
  assert.equal((await run(c, dir, net, { clock: () => new Date("2026-11-28T00:00:01Z") })).outcome, "bought");
});

test("runs at the same moment cannot both squeeze past the cap", async (t) => {
  const dir = tempDir(t);
  const c = config({ cap: 0.5 });
  const net = network({ first: good() });
  const outs = await Promise.all(Array.from({ length: 6 }, () => run(c, dir, net)));
  assert.equal(outs.filter((o) => o.outcome === "bought").length, 1);
  assert.equal(net.asks().length, 1);
});

test("a refused request (4xx) costs nothing", async (t) => {
  const dir = tempDir(t);
  const out = await run(config(), dir, network({ first: { http: 400, body: { message: "Insufficient escrow balance" } } }));
  assert.equal(out.result.status, "failed");
  assert.match(out.result.note, /Insufficient escrow balance/);
  assert.equal(spent(dir), 0);
});

test("a server fault or timeout stays counted at the full hold", async (t) => {
  for (const first of [{ http: 502 }, Object.assign(new Error("timed out"), { name: "TimeoutError" })]) {
    const dir = tempDir(t);
    const out = await run(config(), dir, network({ first }));
    assert.equal(spent(dir), 260_000);
    assert.match(out.warnings.join(" "), /stays counted/);
  }
});

test("a connection that never opened costs nothing", async (t) => {
  const dir = tempDir(t);
  const err = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  await run(config(), dir, network({ first: err }));
  assert.equal(spent(dir), 0);
});

test("a reply with no price stays counted at the full hold", async (t) => {
  const dir = tempDir(t);
  await run(config(), dir, network({ first: { result: { result: { price_usd: 1 } } } }));
  assert.equal(spent(dir), 260_000);
});

test("a damaged spend record blocks buying instead of starting from zero", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "ledger.json"), "{ nonsense");
  const net = network({ first: good() });
  await assert.rejects(run(config(), dir, net), LedgerError);
  assert.equal(net.calls.length, 0);
});

test("an abandoned reservation counts against the cap", async (t) => {
  const dir = tempDir(t);
  await openLedger(dir).reserve({ task: "job", kind: "first", intent: "CRYPTO_PRICE", holdMicros: 260_000, capMicros: 1e6, budgetMicros: 1e6, now: NOW });
  const out = await run(config({ cap: 0.3 }), dir, network({ first: good() }));
  assert.equal(out.outcome, "refused");
});

test("the second answer is refused when its price does not fit the budget", async (t) => {
  const dir = tempDir(t);
  const net = network({
    first: reply({ note: "no number" }, { status: "partial", micros: 255_000 }),
    second: reply({ price_usd: 90_000 }, { miner: 22 }),
  });
  const out = await run(config({ budget: 0.26, cap: 5 }), dir, net);
  assert.equal(net.asks().length, 1);
  assert.equal(out.result.status, "unverified");
  assert.equal(out.result.value, null);
  assert.match(out.result.note, /task budget/);
});

test("the second answer is refused when the daily cap has no room", async (t) => {
  const dir = tempDir(t);
  const net = network({ first: reply({}, { status: "partial", micros: 10_000 }), second: reply({ price_usd: 1 }, { miner: 22 }) });
  const out = await run(config({ cap: 0.265 }), dir, net);
  // 0.01 spent plus a 0.01 miner price still fits inside 0.265.
  assert.equal(net.asks().length, 2);
  const dir2 = tempDir(t);
  const net2 = network({ first: reply({}, { status: "partial", micros: 260_000 }), second: reply({ price_usd: 1 }, { miner: 22 }) });
  const out2 = await run(config({ cap: 0.265 }), dir2, net2);
  assert.equal(net2.asks().length, 1);
  assert.match(out2.result.note, /daily cap/);
  assert.equal(out.outcome, "bought");
});

test("a dearer miner than the limit is never bought from", async (t) => {
  const dir = tempDir(t);
  const net = network({ first: reply({}, { status: "partial" }), miners: [miner(11, 1), miner(22, 2, { min_price_usdc: 400_000 })] });
  const out = await run(config(), dir, net);
  assert.equal(net.asks().length, 1);
  assert.equal(out.result.status, "unverified");
});

test("a task waits for its interval and a refusal does not use up the interval", async (t) => {
  const dir = tempDir(t);
  const c = config();
  const net = network({ first: good() });
  await run(c, dir, net, { force: false });
  const soon = await run(c, dir, net, { force: false, clock: () => new Date(NOW.getTime() + 10 * 60_000) });
  assert.equal(soon.outcome, "not_due");
  const later = await run(c, dir, net, { force: false, clock: () => new Date(NOW.getTime() + 60 * 60_000) });
  assert.equal(later.outcome, "bought");

  const dir2 = tempDir(t);
  await run(config({ cap: 0 }), dir2, net, { force: false });
  assert.equal((await run(c, dir2, net, { force: false })).outcome, "bought");
});
