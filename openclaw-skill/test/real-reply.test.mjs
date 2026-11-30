import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readReply, chooseSecondMiners } from "../scripts/lib/telegraph.mjs";
import { assess } from "../scripts/lib/check.mjs";
import { config, miner } from "./helpers.mjs";

// A reply bought from the live network on 2026-11-27, with the long
// explanation fields and the payer address removed.
const live = () => JSON.parse(readFileSync(new URL("./fixtures/crypto-price.json", import.meta.url), "utf8"));

test("a real price reply is read: value, charge, miner and receipt", () => {
  const r = readReply(live());
  assert.equal(r.chargedMicros, 10_000);
  assert.equal(r.miner, "Kraken Spot Price");
  assert.deepEqual(r.minerIds, ["32003", "crypto-kraken"]);
  assert.match(r.receiptHash, /^0x3e6f9747/);
  assert.equal(r.status, "answered");
  const judged = assess(config().tasks[0], r);
  assert.equal(judged.clean, true);
  assert.equal(judged.value, 59784.9);
});

test("a field the node marks as not ok makes the answer partial", () => {
  const reply = live();
  reply.result.field_status.price_usd = "missing";
  assert.equal(readReply(reply).status, "partial");
});

test("several charges on one reply are added up", () => {
  const reply = live();
  reply.result.payments.push({ miner: "other", amount_uusdc: 20_000 });
  assert.equal(readReply(reply).chargedMicros, 30_000);
});

test("a used miner is skipped by its short name too", () => {
  const picked = chooseSecondMiners([miner(11, 1, { slug: "crypto-kraken" }), miner(22, 2)], "CRYPTO_PRICE_USD", ["crypto-kraken"]);
  assert.deepEqual(picked.map((m) => m.id), ["22"]);
});

// Also from 2026-11-27: the request used a parameter name the network does not
// take, and a general model answered in place of a miner.
test("a real fallback reply is recognised and not used", () => {
  const r = readReply(JSON.parse(readFileSync(new URL("./fixtures/weather-fallback.json", import.meta.url), "utf8")));
  assert.equal(r.fallback, true);
  assert.equal(r.chargedMicros, 0);
  assert.equal(assess(config({ intent: "WEATHER_CHECK" }).tasks[0], r).value, null);
});

test("an answer from the next ranked miner is a real answer", () => {
  const node = { miner_id: "20260828", miner_name: "PREFLIGHT Infrastructure Signals", delivery: "ranked_fallback", served_rank: 2, result: { price_usd: 58030.94 }, cost_usd: 0.01 };
  const r = readReply({ result: node });
  assert.equal(r.fallback, false);
  assert.deepEqual(r.answer, { price_usd: 58030.94 });
});
