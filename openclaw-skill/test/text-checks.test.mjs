import { test } from "node:test";
import assert from "node:assert/strict";
import { main, EXIT } from "../scripts/buy.mjs";
import { parseTaskFile, ConfigError } from "../scripts/lib/config.mjs";
import { decideText, sourcesOf, oldSources } from "../scripts/lib/check.mjs";
import { readLatest } from "../scripts/lib/run.mjs";
import { tempDir, reply, network, miner, ledgerOf, config } from "./helpers.mjs";

const answered = (text, extra = {}) => ({ answer: { answer: text, ...extra }, status: "answered" });
const searcher = (id, rank) => miner(id, rank, { scores: [{ intent_id: "WEB_SEARCH_GENERAL", epoch_id: 5, rank, score: 0.9 }] });
const miners = [searcher(11, 1), searcher(22, 2)];

test("a search answer is doubted when it is off the subject or runs against the move", () => {
  const task = { kind: "text", mustMention: ["bitcoin", "btc"] };
  const fell = { direction: "down" };
  assert.equal(decideText(task, answered("Gold was quiet today."), fell).status, "doubtful");
  assert.match(decideText(task, answered("Bitcoin's recent rise follows gains."), fell).note, /rise, but the value fell/);
  assert.match(decideText(task, answered("BTC slumped overnight."), { direction: "up" }).note, /fall, but the value rose/);
  assert.equal(decideText(task, answered("Bitcoin fell after an earlier rise."), fell).status, "single");
  assert.equal(decideText(task, answered("Bitcoin's recent rise follows gains.")).status, "single");
});

test("a source can be required, and links are collected", () => {
  const task = { kind: "text", requireSource: true };
  assert.equal(decideText(task, answered("Quiet.")).status, "doubtful");
  const withLink = answered("Quiet.", { sources: [{ url: "https://example.com/a" }, { url: "https://example.com/a" }] });
  assert.equal(decideText(task, withLink).status, "single");
  assert.deepEqual(sourcesOf(withLink.answer), ["https://example.com/a"]);
});

test("program links and results on another subject are not sources", () => {
  const record = (title, id) => ({
    metadata: { title, related_identifiers: [{ identifier: `https://journal.example/${id}` }] },
    links: {
      self: `https://zenodo.org/api/records/${id}`,
      access: `https://zenodo.org/records/${id}/access/request`,
      html: `https://zenodo.org/records/${id}`,
    },
  });
  const task = { kind: "text", mustMention: ["bitcoin"], requireSource: true };
  const answer = { answer: "Bitcoin rose.", results: [record("Stock prediction with candlesticks", 1)] };
  assert.deepEqual(sourcesOf(answer, ["bitcoin"]), []);
  assert.equal(decideText(task, { answer, status: "answered" }).status, "doubtful");
  answer.results.push(record("Bitcoin after the sell-off", 2));
  assert.deepEqual(sourcesOf(answer, ["bitcoin"]), ["https://journal.example/2", "https://zenodo.org/records/2"]);
  assert.deepEqual(sourcesOf({ answer: "See https://example.com/news." }, ["bitcoin"]), ["https://example.com/news"]);
});

test("an answer that found nothing is not a finding, but a plain no is", () => {
  const task = { kind: "text" };
  const status = (text) => decideText(task, answered(text)).status;
  assert.equal(status("No news from the last 24 hours explains the latest Bitcoin price move, as the provided sources contain no information."), "doubtful");
  assert.equal(status("The search results do not mention any recent Bitcoin news."), "doubtful");
  assert.equal(status("I couldn't find a reason for the move."), "doubtful");
  assert.equal(status("No major exchange reported a hack or withdrawal halt in the last 24 hours."), "single");
  assert.equal(status("Bitcoin fell after large sales, though analysts could not identify one seller."), "single");
});

test("the new checks are refused on a price task and read from a search task", () => {
  assert.throws(() => config({ extra: "  must_mention: bitcoin\n" }), ConfigError);
  assert.throws(() => config({ intent: "WEB_SEARCH", extra: "  require_source: maybe\n" }), ConfigError);
  const [task] = config({ intent: "WEB_SEARCH", extra: "  must_mention: bitcoin, btc\n  require_source: yes\n" }).tasks;
  assert.deepEqual(task.mustMention, ["bitcoin", "btc"]);
  assert.equal(task.requireSource, true);
});

const FILE = `daily_cap_usd: 0.60

tasks:

- name: btc-watch
  interval: 2m
  intent: CRYPTO_PRICE
  daily_budget_usd: 0.60
  symbol: BTC
  alert_change_pct: 1
  then: btc-reason

- name: btc-reason
  interval: 1h
  intent: WEB_SEARCH
  daily_budget_usd: 0.35
  only_on_alert: yes
  must_mention: bitcoin, btc
  question: "What news explains the latest Bitcoin price move?"
`;

async function alertRun(t, { search, second }) {
  const dir = tempDir(t);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${dir}/HEARTBEAT.md`, FILE);
  const lines = [];
  let time = Date.parse("2026-11-30T10:00:00Z");
  const env = { ASKLENS_BUYER_HOME: dir, TELEGRAPH_API_KEY: "k" };
  const run = async (price) => {
    const net = network({ first: reply({ price_usd: price }), second, miners });
    // The routed search gets its own reply.
    const fetchFn = async (url, init) => {
      if (url.endsWith("/engine/ask") && JSON.parse(init.body).intent === "WEB_SEARCH_GENERAL") {
        await net(url, init);
        if (search instanceof Error) throw search;
        return new Response(JSON.stringify(search.body ?? search), { status: search.http ?? 200 });
      }
      return net(url, init);
    };
    const code = await main(["run", "--task", "btc-watch"], { env, fetchFn, clock: () => new Date(time), out: (s) => lines.push(s) });
    time += 180_000;
    return { code, net };
  };
  await run(100_000);
  lines.length = 0;
  const { code, net } = await run(95_000);
  return { dir, code, net, text: lines.join("\n"), result: readLatest(dir)["btc-reason"] };
}

test("the follow-up tells the miner what moved", async (t) => {
  const { net, result } = await alertRun(t, { search: reply({ answer: "Bitcoin fell on heavy selling." }, { micros: 20_000 }) });
  const asked = net.asks().at(-1).body.query;
  assert.match(asked, /^Context: BTC moved -5%, from 100000 to 95000 USD\. What news/);
  assert.equal(result.status, "single");
  assert.equal(result.answers.length, 1);
});

test("a follow-up that times out is bought from a named miner inside the same budget", async (t) => {
  const { dir, code, text, result } = await alertRun(t, {
    search: { http: 504, body: {} },
    second: reply({ answer: "Bitcoin dropped after large sales." }, { miner: 22 }),
  });
  assert.equal(code, EXIT.ok);
  assert.equal(result.status, "single");
  assert.match(result.note, /routed request failed.*second miner/);
  assert.match(text, /Bitcoin dropped/);
  const search = ledgerOf(dir).entries.filter((e) => e.task === "btc-reason");
  assert.deepEqual(search.map((e) => e.status), ["unconfirmed", "charged"]);
});

test("a follow-up that runs against the move is replaced by a second miner's answer", async (t) => {
  const { result } = await alertRun(t, {
    search: reply({ answer: "Bitcoin's rise continues." }),
    second: reply({ answer: "Bitcoin fell with the wider market." }, { miner: 22 }),
  });
  assert.equal(result.status, "single");
  assert.match(result.value, /fell/);
  assert.match(result.note, /not accepted.*rise, but the value fell/);
});

test("when both answers fail the checks the agent is told not to report it", async (t) => {
  const { text, result } = await alertRun(t, {
    search: reply({ answer: "Bitcoin's rise continues." }),
    second: reply({ answer: "Gold is steady." }, { miner: 22 }),
  });
  assert.equal(result.status, "doubtful");
  assert.match(text, /DOUBTFUL, do not report as a finding/);
});

test("a question about the last 24 hours warns when every dated source is old", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const ask = "Have any exchanges reported a hack in the last 24 hours?";
  const old = ["https://a.com/news/2026-09-24/bitget-breach", "https://b.com/2026/11/07/mercado-attack"];
  assert.match(oldSources(ask, old, now), /dated 2026-09-24 and 2026-11-07/);
  // A recent page, an undated page only, or a question with no time window: no warning.
  assert.equal(oldSources(ask, [...old, "https://c.com/2026/11/30/fresh"], now), null);
  assert.equal(oldSources(ask, ["https://c.com/story"], now), null);
  assert.equal(oldSources("What is bitcoin?", old, now), null);
});
