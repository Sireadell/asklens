import { test } from "node:test";
import assert from "node:assert/strict";
import { truvianPreflight, describePreflight, validatePreflightInput } from "../src/truvian-preflight.js";

const good = {
  token: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  pool: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
  tradeUsd: 1000,
};

function reply(status, json) {
  return async () => ({ status, ok: status >= 200 && status < 300, json: async () => json });
}

test("rejects a bad address before any request is made", async () => {
  let called = false;
  const r = await truvianPreflight({ ...good, token: "nope" }, { fetchImpl: async () => { called = true; } });
  assert.equal(r.ok, false);
  assert.equal(called, false);
});

test("rejects an unsupported chain and a bad trade size", () => {
  assert.match(validatePreflightInput({ ...good, chain: "solana" }), /chain/);
  assert.match(validatePreflightInput({ ...good, tradeUsd: 0 }), /tradeUsd/);
  assert.equal(validatePreflightInput(good), null);
});

test("HOLD clears a trade", async () => {
  const r = await truvianPreflight(good, {
    fetchImpl: reply(200, { id: "abc", memo: { decision: "HOLD", findings: [{ severity: "pass", title: "ok" }], cost: { telegraphUsd: 0.04 } } }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.cleared, true);
  assert.equal(r.memoUrl, "https://truvian.xyz/preflight?m=abc");
});

test("REVIEW and REJECT do not clear a trade", async () => {
  for (const decision of ["REVIEW", "REJECT"]) {
    const r = await truvianPreflight(good, { fetchImpl: reply(200, { memo: { decision } }) });
    assert.equal(r.cleared, false);
    assert.match(describePreflight(r), /not cleared/);
  }
});

test("fails closed when the free allowance is used up, on a bad body and on a network error", async () => {
  const limited = await truvianPreflight(good, { fetchImpl: reply(402, {}) });
  assert.equal(limited.ok, false);
  assert.match(describePreflight(limited), /Not cleared/);

  const noDecision = await truvianPreflight(good, { fetchImpl: reply(200, { memo: {} }) });
  assert.equal(noDecision.ok, false);

  const down = await truvianPreflight(good, { fetchImpl: async () => { throw new Error("boom"); } });
  assert.equal(down.ok, false);
});

test("the output always names the source and says AskLens did not decide", async () => {
  const r = await truvianPreflight(good, { fetchImpl: reply(200, { memo: { decision: "HOLD" } }) });
  assert.match(describePreflight(r), /AskLens did not produce this decision/);
});

test("every shown result carries the disclosure line", async () => {
  const line = /Truvian Shield, an independent Season II entry, disclosed/;
  const ok = await truvianPreflight(good, { fetchImpl: reply(200, { memo: { decision: "HOLD" } }) });
  const failed = await truvianPreflight(good, { fetchImpl: reply(402, {}) });
  assert.match(describePreflight(ok), line);
  assert.match(describePreflight(failed), line);
});
