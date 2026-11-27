import { test } from "node:test";
import assert from "node:assert/strict";
import { runTask, readLatest, describe } from "../scripts/lib/run.mjs";
import { chooseSecondMiners } from "../scripts/lib/telegraph.mjs";
import { readValue, agree } from "../scripts/lib/check.mjs";
import { tempDir, config, reply, network, miner } from "./helpers.mjs";

const NOW = new Date("2026-11-27T12:00:00Z");
async function buy(t, { first, second, miners, ...settings }) {
  const dir = tempDir(t);
  const c = config(settings);
  const net = network({ first, second, miners });
  const out = await runTask(c.tasks[0], c, { dir, key: "k", env: {}, fetchFn: net, clock: () => NOW });
  return { out, net, dir, result: out.result };
}
const second = (answer, extra = {}) => reply(answer, { miner: 22, receipt: "0xdef", ...extra });

test("a complete in-range price is bought once", async (t) => {
  const { net, result } = await buy(t, { first: reply({ price_usd: 90_000 }) });
  assert.equal(result.status, "single");
  assert.equal(result.value, 90_000);
  assert.equal(net.asks().length, 1);
});

test("a partial price that a second miner confirms is used", async (t) => {
  const { net, result } = await buy(t, { first: reply({ price_usd: 90_000 }, { status: "partial" }), second: second({ price_usd: 90_300 }) });
  assert.equal(result.status, "confirmed");
  assert.equal(result.value, 90_300);
  assert.equal(net.asks()[1].url.endsWith("/engine/ask/22"), true);
  assert.equal(result.answers.length, 2);
});

test("two prices that differ are flagged and neither is used", async (t) => {
  const { result, dir } = await buy(t, { first: reply({ price_usd: 90_000 }, { status: "partial" }), second: second({ price_usd: 95_000 }) });
  assert.equal(result.status, "disagreement");
  assert.equal(result.value, null);
  assert.match(result.note, /90000.*95000/);
  const text = describe(readLatest(dir).job, NOW);
  assert.match(text, /DISAGREEMENT, do not use/);
});

test("an out-of-range price buys a second answer and disagreement is flagged", async (t) => {
  const { net, result } = await buy(t, { extra: "  min: 1000\n", first: reply({ price_usd: 9 }), second: second({ price_usd: 90_000 }) });
  assert.equal(net.asks().length, 2);
  assert.equal(result.status, "disagreement");
  assert.equal(result.value, null);
});

test("two matching out-of-range answers stay unusable", async (t) => {
  const { result } = await buy(t, { extra: "  min: 1000\n", first: reply({ price_usd: 9 }), second: second({ price_usd: 9 }) });
  assert.equal(result.status, "unverified");
  assert.equal(result.value, null);
});

test("an unreadable first answer uses the second and says so", async (t) => {
  const { result } = await buy(t, { first: reply({ summary: "about 90k" }), second: second({ price_usd: 90_000 }) });
  assert.equal(result.status, "second_only");
  assert.equal(result.value, 90_000);
  assert.match(result.note, /second answer alone/);
});

test("a partial second answer cannot stand alone", async (t) => {
  const { result } = await buy(t, { first: reply({}), second: second({ price_usd: 90_000 }, { status: "partial" }) });
  assert.equal(result.status, "unverified");
  assert.equal(result.value, null);
});

test("a failed second answer leaves the first unused", async (t) => {
  const { result, net } = await buy(t, {
    first: reply({ price_usd: 90_000 }, { status: "partial" }),
    second: { http: 500 },
    miners: [miner(11, 1), miner(22, 2), miner(33, 3)],
  });
  assert.equal(result.status, "unverified");
  assert.equal(result.value, null);
  // Billing unknown, so no further miner is tried.
  assert.equal(net.asks().length, 2);
});

test("a refused miner is skipped for the next one", async (t) => {
  const { result, net } = await buy(t, {
    first: reply({ price_usd: 90_000 }, { status: "partial" }),
    second: (url) => (url.endsWith("/22") ? { http: 409 } : reply({ price_usd: 90_000 }, { miner: 33 })),
    miners: [miner(11, 1), miner(22, 2), miner(33, 3)],
  });
  assert.equal(result.status, "confirmed");
  assert.equal(net.asks().length, 3);
});

test("miners disagreeing inside one reply is a disagreement", async (t) => {
  const { result } = await buy(t, { first: reply({ price_usd: 90_000 }, { conflicts: [{ field: "price" }] }) });
  assert.equal(result.status, "disagreement");
  assert.equal(result.value, null);
});

test("weather: out of range buys a second answer", async (t) => {
  const { result } = await buy(t, { intent: "WEATHER_CHECK", first: reply({ temperature_c: 400 }), second: second({ temperature_c: 9 }) });
  assert.equal(result.status, "disagreement");
});

test("weather: agreement within two degrees, in either unit", async (t) => {
  const { result } = await buy(t, {
    intent: "WEATHER_CHECK",
    first: reply({ temperature_c: 10 }, { status: "partial" }),
    second: second({ temperature: 51.8, unit: "F" }),
  });
  assert.equal(result.status, "confirmed");
  assert.equal(result.value, 11);
});

test("search is bought once even when partial, and labelled", async (t) => {
  const { result, net } = await buy(t, { intent: "WEB_SEARCH", first: reply({ answer: "Some news" }, { status: "partial" }) });
  assert.equal(net.asks().length, 1);
  assert.equal(result.status, "partial");
  assert.match(describe(result, NOW), /PARTIAL|partial/);
});

test("an unavailable search answer is not used", async (t) => {
  const { result } = await buy(t, { intent: "QUESTION_ANSWERING", first: reply({ answer: "?" }, { status: "unavailable" }) });
  assert.equal(result.value, null);
});

test("numbers are read only from number fields, for the asked asset", () => {
  const task = config().tasks[0];
  assert.equal(readValue(task, { price: "90000.5" }).value, 90000.5);
  assert.equal(readValue(task, { data: { price_usd: 5 } }).value, 5);
  assert.equal(readValue(task, { symbol: "BTCUSDT", price: 5 }).value, 5);
  assert.match(readValue(task, { symbol: "ETH", price: 5 }).problem, /ETH/);
  assert.match(readValue(task, { price: 5, currency: "EUR" }).problem, /EUR/);
  assert.ok(readValue(task, "BTC is 90000").problem);
  assert.ok(readValue(task, { answer: "BTC is 90000" }).problem);
});

test("price tolerance is one percent unless set", () => {
  const task = config().tasks[0];
  assert.equal(agree(task, 100, 101), true);
  assert.equal(agree(task, 100, 102), false);
  assert.equal(agree({ ...task, tolerance: 5 }, 100, 102), true);
});

test("second miners exclude used ones, shared wallets, inactive and unscored ones", () => {
  const picked = chooseSecondMiners(
    [
      miner(11, 1),
      miner(12, 2, { wallet_address: "0x11" }),
      miner(13, 3, { activation_status: "paused" }),
      miner(14, 4, { scores: [] }),
      miner(16, 6),
      miner(15, 5),
    ],
    "CRYPTO_PRICE_USD",
    ["11"],
  );
  assert.deepEqual(picked.map((m) => m.id), ["15", "16"]);
});

test("a general-model fallback is thrown away and a miner is asked instead", async (t) => {
  const { result, net } = await buy(t, {
    intent: "WEATHER_CHECK",
    first: reply({ temperature_c: 15 }, { delivery: "last_resort", micros: 0 }),
    second: second({ temperature_c: 4 }),
  });
  assert.equal(net.asks().length, 2);
  assert.equal(result.status, "second_only");
  assert.equal(result.value, 4);
});

test("a fallback answer is never used for search, or as a second answer", async (t) => {
  const search = await buy(t, { intent: "WEB_SEARCH", first: reply({ answer: "guess" }, { delivery: "last_resort" }) });
  assert.equal(search.result.status, "unverified");
  assert.equal(search.result.value, null);
  const price = await buy(t, { first: reply({ price_usd: 5 }, { status: "partial" }), second: second({ price_usd: 5 }, { delivery: "last_resort" }) });
  assert.equal(price.result.status, "unverified");
  assert.equal(price.result.value, null);
});
