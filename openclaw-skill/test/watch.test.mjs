import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main, EXIT } from "../scripts/buy.mjs";
import { parseTaskFile, ConfigError } from "../scripts/lib/config.mjs";
import { evaluate } from "../scripts/lib/watch.mjs";
import { tempDir, reply, network, ledgerOf } from "./helpers.mjs";

const price = (value, status = "single") => ({ status, value, unit: "USD" });

test("a price alerts on a large move and not on a small one, with drift adding up", () => {
  const task = { kind: "price", alertChangePct: 3 };
  let step = evaluate(task, price(100), undefined);
  assert.deepEqual(step.reasons, []);
  step = evaluate(task, price(102), step.next);
  assert.deepEqual(step.reasons, []);
  step = evaluate(task, price(103.5), step.next);
  assert.match(step.reasons[0], /\+3\.5%, from 100 to 103\.5/);
  assert.equal(step.next.base, 103.5);
});

test("a threshold alerts once until the value comes back and crosses again", () => {
  const task = { kind: "price", alertBelow: 90 };
  let step = evaluate(task, price(89), undefined);
  assert.equal(step.reasons.length, 1);
  step = evaluate(task, price(88), step.next);
  assert.equal(step.reasons.length, 0);
  step = evaluate(task, price(95), step.next);
  step = evaluate(task, price(80), step.next);
  assert.equal(step.reasons.length, 1);
});

test("an answer that failed its checks never alerts or moves the baseline", () => {
  const step = evaluate({ kind: "price", alertChangePct: 1 }, price(500, "disagreement"), { base: 100 });
  assert.deepEqual(step, { reasons: [], next: { base: 100 } });
});

test("words match whole words only and only when newly seen", () => {
  const task = { kind: "text", alertWords: ["hack", "halted"] };
  const first = evaluate(task, { status: "single", value: "A hackathon opened." }, undefined);
  assert.deepEqual(first.reasons, []);
  const second = evaluate(task, { status: "single", value: "Withdrawals halted after a hack." }, first.next);
  assert.match(second.reasons[0], /hack, halted/);
  assert.deepEqual(evaluate(task, { status: "single", value: "Still halted." }, second.next).reasons, []);
});

const template = readFileSync(new URL("../WATCH.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the watch template loads and keeps the follow-up off the schedule", () => {
  const c = parseTaskFile(template, {});
  assert.equal(c.tasks.find((t) => t.name === "btc-watch").then, "btc-reason");
  assert.equal(c.tasks.find((t) => t.name === "btc-reason").onlyOnAlert, true);
});

test("bad alert rules stop the run", () => {
  const bad = [
    template.replace("then: btc-reason", "then: nothing"),
    template.replace("then: btc-reason", "then: btc-watch"),
    template.replace("  alert_change_pct: 3\n", ""),
    template.replace("alert_change_pct: 3", "alert_change_pct: 0"),
    template.replace("alert_change_pct: 3", "alert_words: crash"),
    template.replace("\n  only_on_alert: yes", "\n  only_on_alert: maybe"),
  ];
  for (const text of bad) assert.throws(() => parseTaskFile(text, {}), ConfigError);
});

function setup(t) {
  const dir = tempDir(t);
  const lines = [];
  let usd = 100_000;
  let time = Date.parse("2026-11-30T10:00:00Z");
  const call = async (...argv) => {
    const net = network({ first: reply({ price_usd: usd, answer: "quiet day" }) });
    const code = await main(argv, { env: { ASKLENS_BUYER_HOME: dir, TELEGRAPH_API_KEY: "k" }, fetchFn: net, clock: () => new Date(time), out: (s) => lines.push(s) });
    return { code, net };
  };
  return { dir, call, lines, move: (v) => { usd = v; time += 3_600_000; } };
}

test("a price move buys the follow-up by itself and reports it in quiet mode", async (t) => {
  const { dir, call, lines, move } = setup(t);
  await call("init", "--watch");
  lines.length = 0;
  const first = await call("run", "--task", "btc-watch", "--quiet");
  assert.equal(first.net.asks().length, 1);
  assert.deepEqual(lines, ["NO_REPLY"]);
  lines.length = 0;
  move(95_000);
  const second = await call("run", "--task", "btc-watch", "--quiet");
  assert.equal(second.code, EXIT.ok);
  assert.equal(second.net.asks().length, 2);
  assert.match(lines.join("\n"), /ALERT btc-watch: moved -5%/);
  assert.match(lines.join("\n"), /FOLLOW-UP[\s\S]*btc-reason/);
  assert.equal(ledgerOf(dir).watch["btc-watch"].base, 95_000);
});

test("a scheduled run skips the follow-up task, and a spent budget refuses it", async (t) => {
  const { dir, call, lines, move } = setup(t);
  await call("init", "--watch");
  const due = await call("run", "--due");
  assert.equal(due.net.asks().length, 2);
  const { writeFileSync } = await import("node:fs");
  const file = join(dir, "HEARTBEAT.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/daily_budget_usd: 0\.35\r?\n  only_on_alert/, "daily_budget_usd: 0.01\n  only_on_alert"));
  lines.length = 0;
  move(90_000);
  const alert = await call("run", "--task", "btc-watch", "--quiet");
  assert.equal(alert.net.asks().length, 1);
  assert.equal(alert.code, EXIT.refused);
  assert.match(lines.join("\n"), /REFUSED btc-reason/);
});
