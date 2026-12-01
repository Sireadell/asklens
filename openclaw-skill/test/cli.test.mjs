import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, EXIT } from "../scripts/buy.mjs";
import { parseTaskFile, ConfigError } from "../scripts/lib/config.mjs";
import { tempDir, reply, network, RECEIPT } from "./helpers.mjs";

// A Windows checkout may use CRLF; the edits below match plain newlines.
const template = readFileSync(new URL("../HEARTBEAT.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function setup(t, env = {}) {
  const dir = tempDir(t);
  const lines = [];
  const net = network({ first: reply({ price_usd: 90_000, temperature_c: 10, answer: "ok" }) });
  const call = (...argv) =>
    main(argv, { env: { ASKLENS_BUYER_HOME: dir, TELEGRAPH_API_KEY: "secret-key-123", ...env }, fetchFn: net, out: (s) => lines.push(s) });
  return { dir, net, call, lines, text: () => lines.join("\n") };
}

test("the shipped template covers the four intents within its own limits", () => {
  const c = parseTaskFile(template, {});
  assert.deepEqual(c.tasks.map((x) => x.intentName), ["CRYPTO_PRICE", "WEATHER_CHECK", "WEB_SEARCH", "QUESTION_ANSWERING"]);
  assert.equal(c.capMicros, 1_000_000);
  for (const task of c.tasks) assert.ok(task.budgetMicros >= 260_000, task.name);
});

test("the environment can lower the daily cap but not raise it", () => {
  assert.equal(parseTaskFile(template, { ASKLENS_DAILY_CAP_USD: "0.3" }).capMicros, 300_000);
  assert.equal(parseTaskFile(template, { ASKLENS_DAILY_CAP_USD: "50" }).capMicros, 1_000_000);
});

test("bad limits stop the run", () => {
  const bad = [
    template.replace("daily_cap_usd: 1.00", "daily_cap_usd: lots"),
    template.replace("daily_budget_usd: 0.60", "daily_budget_usd: -1"),
    template.replace("  daily_budget_usd: 0.60\n", ""),
    template.replace("interval: 1h", "interval: 10s"),
    template.replace("  symbol: BTC\n", ""),
    template.replace("london-weather", "btc-price"),
  ];
  for (const text of bad) assert.throws(() => parseTaskFile(text, {}), ConfigError);
});

test("init, run --due, status and latest work end to end without leaking the key", async (t) => {
  const { call, net, text, dir } = setup(t);
  await call("init");
  assert.equal(await call("run", "--due"), EXIT.ok);
  assert.equal(net.asks().length, 4);
  assert.equal(net.asks()[0].init.headers.Authorization, "Bearer secret-key-123");
  assert.equal(net.asks()[0].body.intent, "CRYPTO_PRICE_USD");
  assert.deepEqual(net.asks()[1].body.params, { location: "London" });
  await call("status");
  await call("latest");
  assert.match(text(), /\$0\.04 of \$1\.00 daily cap/);
  assert.doesNotMatch(text(), /secret-key-123/);
  assert.doesNotMatch(readFileSync(join(dir, "ledger.json"), "utf8"), /secret-key-123/);
  assert.equal(net.reports().length, 0, "the board is off unless BOARD_URL is set");
});

test("a refused task exits 3 and speaks up in quiet mode", async (t) => {
  const { call, lines } = setup(t, { ASKLENS_DAILY_CAP_USD: "0" });
  await call("init");
  assert.equal(await call("run", "--task", "btc-price", "--quiet"), EXIT.refused);
  assert.match(lines.join("\n"), /REFUSED btc-price: daily cap/);
});

test("quiet mode says NO_REPLY when all is well", async (t) => {
  const { call, lines } = setup(t);
  await call("init");
  lines.length = 0;
  await call("run", "--task", "btc-price", "--quiet");
  assert.deepEqual(lines, ["NO_REPLY"]);
});

test("an error that repeats the key is cleaned", async (t) => {
  const dir = tempDir(t);
  const lines = [];
  const net = network({ first: { http: 401, body: { message: "bad key secret-key-123" } } });
  const env = { ASKLENS_BUYER_HOME: dir, TELEGRAPH_API_KEY: "secret-key-123" };
  const call = (...argv) => main(argv, { env, fetchFn: net, out: (s) => lines.push(s) });
  await call("init");
  assert.equal(await call("run", "--task", "btc-price"), EXIT.error);
  assert.doesNotMatch(lines.join("\n"), /secret-key-123/);
});

test("without a key nothing is requested", async (t) => {
  const { call, net, text } = setup(t, { TELEGRAPH_API_KEY: "", ANJOMAN_HOME: tempDir(t) });
  await call("init");
  assert.equal(await call("run", "--due"), EXIT.error);
  assert.equal(net.calls.length, 0);
  assert.match(text(), /No key/);
});

test("without a key one line names every waiting task", async (t) => {
  const { call, net, lines } = setup(t, { TELEGRAPH_API_KEY: "", ANJOMAN_HOME: tempDir(t) });
  await call("init", "--watch");
  lines.length = 0;
  assert.equal(await call("run", "--due"), EXIT.error);
  assert.equal(net.calls.length, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Waiting: .+, .+/);
});

test("init and status say when no key is set", async (t) => {
  const { call, text } = setup(t, { TELEGRAPH_API_KEY: "", ANJOMAN_HOME: tempDir(t) });
  await call("init");
  await call("status");
  assert.equal((text().match(/no key found/gi) ?? []).length, 2);
});

test("schedule prints one command job per task", async (t) => {
  const { call, lines } = setup(t);
  await call("init");
  lines.length = 0;
  await call("schedule");
  const jobs = lines.filter((l) => l.startsWith("openclaw automations add"));
  assert.equal(jobs.length, 4);
  assert.match(jobs[0], /--name asklens-btc-price --every 60m --command-argv '\["node",/);
});

test("the board gets exactly the agreed fields, labelled outside by default", async (t) => {
  const { call, net, dir } = setup(t, { BOARD_URL: "https://board.example/" });
  await call("init");
  await call("run", "--task", "btc-price");
  const [report] = net.reports();
  assert.equal(report.url, "https://board.example/api/spend");
  assert.deepEqual(Object.keys(report.body), ["install_id", "label", "task", "intent", "miner", "amount_usd", "receipt_hash", "bought_at"]);
  assert.equal(report.body.label, "outside");
  assert.equal(report.body.intent, "CRYPTO_PRICE_USD");
  assert.equal(report.body.amount_usd, 0.01);
  assert.equal(report.body.receipt_hash, RECEIPT);
  assert.equal(report.body.install_id, readFileSync(join(dir, "install-id"), "utf8").trim());
  assert.match(report.body.install_id, /^[0-9a-f-]{36}$/);
  assert.equal(report.init.headers.Authorization, undefined);
});

test("our own runs are labelled ours and a dead board changes nothing", async (t) => {
  const dir = tempDir(t);
  const lines = [];
  const net = network({ first: reply({ price_usd: 90_000 }), board: 500 });
  const env = { ASKLENS_BUYER_HOME: dir, TELEGRAPH_API_KEY: "k", BOARD_URL: "http://localhost:1", SPEND_LABEL: "ours" };
  const call = (...argv) => main(argv, { env, fetchFn: net, out: (s) => lines.push(s) });
  await call("init");
  assert.equal(await call("run", "--task", "btc-price"), EXIT.ok);
  assert.equal(net.reports()[0].body.label, "ours");
  assert.match(lines.join("\n"), /Spend board not updated/);
});

test("a task file given on the command line is used", async (t) => {
  const { call, dir, net } = setup(t);
  const file = join(dir, "mine.md");
  writeFileSync(file, "daily_cap_usd: 1\ntasks:\n- name: only\n  interval: 1h\n  intent: WEB_SEARCH\n  daily_budget_usd: 1\n  question: hi\n");
  await call("run", "--due", "--file", file);
  assert.equal(net.asks().length, 1);
});
