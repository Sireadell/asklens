import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpendBoard, judgeRow, validateReport } from "../src/spend.js";
import { createTelegraphRecord } from "../src/spend-record.js";
import { createRateLimit, mountSpendApi, spendSettings } from "../src/spend-route.js";

const NOW = Date.parse("2026-11-27T16:00:00Z");
const HOUR = 60 * 60 * 1000;
const hash = (n) => `0x${n.toString(16).padStart(64, "0")}`;
const OUR_WALLET = `0x${"a".repeat(40)}`;
const OTHER_WALLET = `0x${"b".repeat(40)}`;

const report = (over = {}) => ({
  install_id: "inst-outside-1",
  label: "outside",
  task: "Check a company record",
  intent: "WEB_SEARCH_GENERAL",
  miner: "some-miner",
  amount_usd: 0.01,
  receipt_hash: hash(1),
  bought_at: new Date(NOW - 60_000).toISOString(),
  ...over,
});

const delivery = (n, over = {}) => ({
  receipt_hash: hash(n),
  payer: OTHER_WALLET,
  miner_id: "6164",
  intent: "WEB_SEARCH_GENERAL",
  usdc: 10000,
  class: "paid_consumer",
  epoch: 67,
  closedAt: NOW + HOUR,
  ...over,
});

// A stand-in for Telegraph's record: tests publish rows into it.
function fakeRecord() {
  const published = new Map();
  const state = { newestClosedAt: NOW - HOUR, down: false };
  return {
    publish(d) {
      published.set(d.receipt_hash, d);
      state.newestClosedAt = Math.max(state.newestClosedAt, d.closedAt);
    },
    state,
    async find(wanted) {
      if (state.down) throw new Error("unreachable");
      const found = new Map();
      for (const w of wanted) if (published.has(w.hash)) found.set(w.hash, published.get(w.hash));
      return { found, newestClosedAt: state.newestClosedAt };
    },
  };
}

function makeBoard(over = {}) {
  const file = join(mkdtempSync(join(tmpdir(), "spend-")), "spend.json");
  const record = fakeRecord();
  const clock = { t: NOW };
  const opts = { file, record, now: () => clock.t, ...over };
  return { board: createSpendBoard(opts), record, clock, file, opts };
}

const add = (board, over) => board.add(validateReport(report(over), NOW).value);

test("a good report is accepted and unknown fields are ignored", () => {
  const { value, fields } = validateReport(report({ verified: true, check: "verified", extra: { a: 1 } }), NOW);
  assert.equal(fields, undefined);
  assert.equal(value.amountUusdc, 10000);
  assert.deepEqual(Object.keys(value).sort(),
    ["amountUusdc", "boughtAt", "claimedLabel", "installId", "intent", "miner", "receiptHash", "task"]);
});

test("install ids, receipt hashes and intents are normalised", () => {
  const { value } = validateReport(report({
    install_id: "Inst-ABC", intent: "web_search_general", receipt_hash: `0x${"AB".repeat(32)}`,
  }), NOW);
  assert.equal(value.installId, "inst-abc");
  assert.equal(value.intent, "WEB_SEARCH_GENERAL");
  assert.equal(value.receiptHash, `0x${"ab".repeat(32)}`);
});

test("each bad field is refused", () => {
  const bad = {
    install_id: [undefined, "", "ab", "has space", "<b>x</b>", "a".repeat(65), 5],
    label: [undefined, "Ours", "team", true],
    task: [undefined, "", "   ", "a".repeat(201), "line\nbreak", "flip\u202eped", 7],
    intent: [undefined, "A", "BAD INTENT", ["X"]],
    miner: [undefined, "", 6164, "m".repeat(81)],
    amount_usd: [undefined, "0.01", 0, -1, 101, 0.0000001, 0.0100001, NaN, Infinity],
    receipt_hash: [undefined, "0x12", hash(1).slice(2), `${hash(1)}0`, 1],
    bought_at: [undefined, "yesterday", "2026-11-27", "2026-11-27T15:00:00", NOW,
      "2026-10-01T00:00:00Z", "2026-11-27T17:00:00Z", "2026-13-40T99:00:00Z"],
  };
  for (const [field, values] of Object.entries(bad)) {
    for (const v of values) {
      const out = validateReport(report({ [field]: v }), NOW);
      assert.deepEqual(out.fields?.map((f) => f.field), [field], `${field}=${String(v)}`);
    }
  }
  for (const body of [null, undefined, [], "x", 4]) {
    assert.equal(validateReport(body, NOW).fields[0].field, "body");
  }
});

test("a receipt can be reported once, whatever its letter case", () => {
  const { board } = makeBoard();
  add(board, { receipt_hash: `0x${"ab".repeat(32)}` });
  assert.throws(() => add(board, { receipt_hash: `0x${"AB".repeat(32)}`, install_id: "someone-else" }),
    { code: "DUPLICATE_RECEIPT", status: 409 });
});

test("a new report is unverified and counts for nothing", () => {
  const { board } = makeBoard();
  add(board);
  const view = board.view();
  assert.equal(view.recent[0].verified, false);
  assert.equal(view.recent[0].check, "waiting");
  assert.equal(view.totals.outside.verified_usd, 0);
  assert.equal(view.totals.outside.installs, 0);
  assert.equal(view.totals.outside.unverified_purchases, 1);
  assert.equal(view.installs[0].rank, null);
});

test("a receipt reported before its block and matching it is verified", async () => {
  const { board, record } = makeBoard();
  add(board);
  record.publish(delivery(1));
  await board.sweep({ force: true });
  const view = board.view();
  assert.equal(view.recent[0].check, "verified");
  assert.equal(view.recent[0].epoch, 67);
  assert.equal(view.recent[0].record_miner_id, "6164");
  assert.deepEqual(view.totals.outside, { installs: 1, verified_purchases: 1, verified_usd: 0.01, unverified_purchases: 0 });
  assert.equal(view.installs[0].rank, 1);
});

test("mismatches, unpaid rows and late reports never count", () => {
  const row = { amountUusdc: 10000, intent: "WEB_SEARCH_GENERAL", miner: "some-miner", receivedAt: new Date(NOW).toISOString() };
  assert.equal(judgeRow(row, delivery(1)), "verified");
  assert.equal(judgeRow(row, delivery(1, { usdc: 20000 })), "amount_mismatch");
  assert.equal(judgeRow(row, delivery(1, { intent: "FACT_CHECK_GENERAL" })), "intent_mismatch");
  assert.equal(judgeRow({ ...row, miner: "9002" }, delivery(1)), "miner_mismatch");
  assert.equal(judgeRow({ ...row, miner: "6164" }, delivery(1)), "verified");
  assert.equal(judgeRow(row, delivery(1, { class: "validation" })), "not_paid");
  assert.equal(judgeRow(row, delivery(1, { closedAt: NOW })), "reported_late");
  assert.equal(judgeRow(row, delivery(1, { closedAt: NOW - HOUR })), "reported_late");
});

test("an inflated amount is shown as unverified and not summed", async () => {
  const { board, record } = makeBoard();
  add(board, { amount_usd: 99 });
  record.publish(delivery(1));
  await board.sweep({ force: true });
  const view = board.view();
  assert.equal(view.recent[0].check, "amount_mismatch");
  assert.equal(view.totals.outside.verified_usd, 0);
});

test("a receipt copied from a published block does not count", async () => {
  const { board, record, clock } = makeBoard();
  record.publish(delivery(1, { closedAt: NOW - 1000 }));
  clock.t = NOW;
  add(board);
  await board.sweep({ force: true });
  assert.equal(board.view().recent[0].check, "reported_late");
  assert.equal(board.view().totals.outside.verified_usd, 0);
});

test("missing receipts wait, then read as not found, and can still turn up", async () => {
  const { board, record, clock } = makeBoard();
  add(board);
  await board.sweep({ force: true });
  assert.equal(board.view().recent[0].check, "waiting");
  record.state.newestClosedAt = NOW + HOUR;
  clock.t = NOW + 2 * HOUR;
  await board.sweep({ force: true });
  assert.equal(board.view().recent[0].check, "not_found");
  record.publish(delivery(1, { closedAt: NOW + 5 * HOUR }));
  await board.sweep({ force: true });
  assert.equal(board.view().recent[0].check, "verified");
});

test("when Telegraph cannot be read, rows stay as they were", async () => {
  const { board, record } = makeBoard();
  add(board);
  record.state.down = true;
  const warn = console.warn;
  console.warn = () => {};
  try {
    await board.sweep({ force: true });
  } finally {
    console.warn = warn;
  }
  assert.equal(board.view().recent[0].check, "waiting");
});

test("installs on our list are ours whatever they claim", async () => {
  const { board, record } = makeBoard({ ourInstallIds: ["Team-Laptop"] });
  add(board, { install_id: "TEAM-laptop", label: "outside" });
  assert.equal(board.view().recent[0].label, "ours");
  record.publish(delivery(1));
  await board.sweep({ force: true });
  const view = board.view();
  assert.equal(view.installs[0].label, "ours");
  assert.equal(view.totals.ours.verified_usd, 0.01);
  assert.equal(view.totals.outside.verified_usd, 0);
});

test("a purchase paid by our wallet is ours, even from an unknown install", async () => {
  const { board, record } = makeBoard({ ourWallets: [OUR_WALLET.toUpperCase().replace("0X", "0x")] });
  add(board);
  add(board, { receipt_hash: hash(2) });
  record.publish(delivery(1, { payer: OUR_WALLET }));
  record.publish(delivery(2));
  await board.sweep({ force: true });
  const view = board.view();
  assert.deepEqual(view.recent.map((r) => r.label), ["ours", "ours"]);
  assert.equal(view.totals.ours.verified_usd, 0.02);
  assert.equal(view.totals.outside.verified_usd, 0);
});

test("a wallet used by a listed install marks other installs that pay with it", async () => {
  const { board, record } = makeBoard({ ourInstallIds: ["team-laptop"] });
  add(board, { install_id: "team-laptop" });
  add(board, { install_id: "second-id", receipt_hash: hash(2) });
  record.publish(delivery(1));
  record.publish(delivery(2));
  await board.sweep({ force: true });
  assert.equal(board.view().totals.outside.verified_usd, 0);
  assert.equal(board.view().totals.ours.verified_usd, 0.02);
});

test("copying our public receipt does not turn an outside install into ours", async () => {
  const { board, record } = makeBoard({ ourWallets: [OUR_WALLET] });
  add(board);
  record.publish(delivery(1));
  record.publish(delivery(2, { payer: OUR_WALLET, closedAt: NOW - 1000 }));
  add(board, { receipt_hash: hash(2) });
  await board.sweep({ force: true });
  const view = board.view();
  assert.equal(view.totals.outside.verified_usd, 0.01);
  assert.equal(view.recent.find((r) => r.receipt_hash === hash(2)).label, "ours");
});

test("an unverified ours claim stays out of the outside group", () => {
  const { board } = makeBoard();
  add(board, { label: "ours" });
  const view = board.view();
  assert.equal(view.recent[0].label, "ours");
  assert.equal(view.totals.ours.unverified_purchases, 1);
  assert.equal(view.totals.outside.unverified_purchases, 0);
});

test("ranks follow verified spend, ties share a place, unverified rows add nothing", async () => {
  const { board, record } = makeBoard();
  const rows = [["big", 1, 0.03], ["tie-a", 2, 0.02], ["tie-b", 3, 0.02], ["small", 4, 0.01], ["claims-lots", 5, 50]];
  for (const [id, n, usd] of rows) add(board, { install_id: id, receipt_hash: hash(n), amount_usd: usd });
  for (const [id, n, usd] of rows.slice(0, 4)) record.publish(delivery(n, { usdc: usd * 1e6 }));
  await board.sweep({ force: true });
  const view = board.view();
  assert.deepEqual(view.installs.map((i) => [i.install_id, i.rank]),
    [["big", 1], ["tie-a", 2], ["tie-b", 2], ["small", 4], ["claims-lots", null]]);
  assert.equal(view.totals.outside.verified_usd, 0.08);
});

test("rows and verdicts survive a restart", async () => {
  const { board, record, opts } = makeBoard();
  add(board);
  record.publish(delivery(1));
  await board.sweep({ force: true });
  const again = createSpendBoard(opts);
  assert.equal(again.view().recent[0].verified, true);
  assert.throws(() => add(again), { code: "DUPLICATE_RECEIPT" });
});

test("a damaged file is kept aside, not overwritten", () => {
  const file = join(mkdtempSync(join(tmpdir(), "spend-")), "spend.json");
  writeFileSync(file, "{not json");
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(createSpendBoard({ file, record: fakeRecord() }).view().reports, 0);
  } finally {
    console.error = error;
  }
  const kept = readdirSync(join(file, "..")).find((f) => f.includes(".damaged-"));
  assert.equal(readFileSync(join(file, "..", kept), "utf8"), "{not json");
});

test("a full board only drops rows that can never count", async () => {
  const { board, record, clock } = makeBoard({ maxRows: 2 });
  add(board);
  add(board, { receipt_hash: hash(2) });
  assert.throws(() => add(board, { receipt_hash: hash(3) }), { code: "BOARD_FULL", status: 503 });
  record.publish(delivery(1));
  record.publish(delivery(2, { usdc: 1 }));
  clock.t = NOW + 2 * HOUR;
  await board.sweep({ force: true });
  add(board, { receipt_hash: hash(3) });
  const kept = board.view().recent.map((r) => r.receipt_hash).sort();
  assert.deepEqual(kept, [hash(1), hash(3)]);
});

function telegraphFetch({ roots, blocks, calls = [] }) {
  return async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/v1/ledger/roots") return Response.json(roots.map((epoch_id) => ({ epoch_id })));
    const b = blocks[path.split("/").pop()];
    return b ? Response.json({ body: b }) : Response.json({ error: "no block recorded for this epoch" }, { status: 404 });
  };
}

const block = (closed, ...hashes) => ({
  window_to: closed,
  deliveries: hashes.map((h) => ({ receipt_hash: h, usdc: 10000, intent: "X", payer: OTHER_WALLET, miner_id: "1", class: "paid_consumer" })),
});

test("the Telegraph record is searched newest first and each block read once", async () => {
  const calls = [];
  const record = createTelegraphRecord({
    nodeUrl: "https://node.test/",
    fetchImpl: telegraphFetch({
      roots: [3, 2],
      blocks: {
        3: block("2026-11-27T15:00:00Z", hash(9)),
        2: block("2026-11-27T11:00:00Z", hash(1).toUpperCase().replace("0X", "0x")),
        1: block("2026-11-20T00:00:00Z"),
        0: block("2026-11-19T00:00:00Z"),
      },
      calls,
    }),
  });
  const wanted = [{ hash: hash(1), boughtAt: NOW }, { hash: hash(5), boughtAt: NOW }];
  const first = await record.find(wanted);
  assert.equal(first.found.get(hash(1)).epoch, 2);
  assert.equal(first.found.get(hash(1)).closedAt, Date.parse("2026-11-27T11:00:00Z"));
  assert.equal(first.found.has(hash(5)), false);
  assert.equal(first.newestClosedAt, Date.parse("2026-11-27T15:00:00Z"));
  // Stops once blocks are more than a day older than the purchase.
  assert.equal(calls.includes("/v1/blocks/0"), false);
  await record.find(wanted);
  assert.equal(calls.filter((c) => c === "/v1/blocks/2").length, 1);
});

test("a Telegraph fault is an error, not a missing receipt", async () => {
  const record = createTelegraphRecord({ nodeUrl: "https://node.test", fetchImpl: async () => new Response("x", { status: 500 }) });
  await assert.rejects(record.find([{ hash: hash(1), boughtAt: NOW }]), /500/);
});

test("settings read our install ids and wallets from the environment", () => {
  const s = spendSettings({ SPEND_OUR_INSTALL_IDS: " a-one, b-two ,", SPEND_OUR_WALLETS: OUR_WALLET });
  assert.deepEqual(s.ourInstallIds, ["a-one", "b-two"]);
  assert.deepEqual(s.ourWallets, [OUR_WALLET]);
  assert.equal(s.file, "data/spend.json");
  assert.equal(s.rateLimit, 60);
});

test("the rate limit counts per client and resets after the window", () => {
  const clock = { t: 0 };
  const limit = createRateLimit({ limit: 2, windowMs: 1000, now: () => clock.t });
  assert.equal(limit("a"), 0);
  assert.equal(limit("a"), 0);
  assert.equal(limit("a"), 1);
  assert.equal(limit("b"), 0);
  clock.t = 1000;
  assert.equal(limit("a"), 0);
});

async function serve(t, { limit = 100 } = {}) {
  const { board, record } = makeBoard({ now: Date.now });
  const app = express();
  app.use(express.json({ limit: "32kb" }));
  mountSpendApi(app, { board, rateLimit: createRateLimit({ limit, windowMs: 60_000 }) });
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/spend`;
  const post = (body, type = "application/json") => fetch(url, {
    method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { url, post, record };
}

const fresh = (over) => report({ bought_at: new Date().toISOString(), ...over });

test("the API accepts, lists and refuses reports", async (t) => {
  const { url, post } = await serve(t);
  const empty = await (await fetch(url)).json();
  assert.deepEqual(empty.installs, []);
  assert.deepEqual(empty.recent, []);
  assert.equal(empty.reports, 0);

  const ok = await post(fresh({ task: '<img src=x onerror="alert(1)">' }));
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).row.verified, false);
  assert.equal((await post(fresh())).status, 409);

  const invalid = await post(fresh({ amount_usd: -1, receipt_hash: hash(2) }));
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).fields[0].field, "amount_usd");

  const broken = await post("{oops");
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).error, "INVALID_JSON");
  assert.equal((await post("a=1", "application/x-www-form-urlencoded")).status, 415);
  assert.equal((await post({ task: "x".repeat(40_000) })).status, 413);

  const listed = await (await fetch(url)).json();
  assert.equal(listed.reports, 1);
  assert.equal(listed.recent[0].task, '<img src=x onerror="alert(1)">');
});

test("the API rate limits reports", async (t) => {
  const { post } = await serve(t, { limit: 2 });
  assert.equal((await post(fresh())).status, 201);
  assert.equal((await post(fresh({ receipt_hash: hash(2) }))).status, 201);
  const limited = await post(fresh({ receipt_hash: hash(3) }));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("the page writes reported strings as text only", () => {
  const script = readFileSync(new URL("../public/spend.js", import.meta.url), "utf8");
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});
