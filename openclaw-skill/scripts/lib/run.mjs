// One task, start to finish: reserve money, buy, judge, buy a second answer if
// needed, write down what was found.

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decide, decideText, assess, sourcesOf, oldSources } from "./check.mjs";
import { openLedger, writeAtomic, utcDay, dollars } from "./ledger.mjs";
import { askTelegraph, listMiners, chooseSecondMiners, AUTO_HOLD_MICROS } from "./telegraph.mjs";
import { reportSpend } from "./board.mjs";

// Schedulers fire a little early or late; this much is forgiven.
const EARLY_MS = 30_000;

export function dueIn(task, lastRun, now) {
  if (!lastRun) return 0;
  const left = Date.parse(lastRun) + task.intervalMs - now.getTime() - EARLY_MS;
  return Number.isFinite(left) && left > 0 ? left : 0;
}

export async function runTask(task, config, deps) {
  const { dir, key, env = process.env, fetchFn = fetch, clock = () => new Date(), force = false, context } = deps;
  // A follow-up tells the miner what set it off.
  const question = context ? `${context.text}. ${task.question}` : task.question;
  const ledger = openLedger(dir);
  const last = ledger.read().lastRun[task.name];
  if (!force && dueIn(task, last, clock())) return { task: task.name, outcome: "not_due" };
  if (!key) return { task: task.name, outcome: "error", note: "No key. Set TELEGRAPH_API_KEY to an Anjoman API key." };

  const purchases = [];
  const warnings = [];
  // Board reports on their way. Buying never waits for them.
  const reports = [];

  // Reserves, buys and settles one answer.
  async function buy(kind, holdMicros, miner) {
    const now = clock();
    const hold = await ledger.reserve({
      task: task.name, kind, intent: task.intentName, holdMicros,
      capMicros: config.capMicros, budgetMicros: task.budgetMicros, now,
    });
    if (!hold.ok) return { refused: hold.reason };
    let reply;
    try {
      reply = await askTelegraph({ query: question, intent: task.intentId, params: task.params, miner: miner?.id, key, fetchFn });
    } catch (err) {
      const status = err.billed === false ? "released" : "unconfirmed";
      await ledger.settle(hold.id, { status, miner: miner?.name });
      if (status === "unconfirmed") warnings.push(`Billing unknown for one request, so ${dollars(holdMicros)} stays counted against today's limits.`);
      return { error: err.message, released: status === "released" };
    }
    reply.miner ??= miner?.name ?? null;
    const known = reply.chargedMicros !== null;
    await ledger.settle(hold.id, { status: known ? "charged" : "unconfirmed", chargedMicros: reply.chargedMicros, miner: reply.miner, receiptHash: reply.receiptHash });
    if (!known) warnings.push(`The reply gave no price, so ${dollars(holdMicros)} stays counted against today's limits.`);
    purchases.push({ kind, miner: reply.miner, chargedMicros: reply.chargedMicros, receiptHash: reply.receiptHash });
    // Sent once, straight away. A failure is only ever a warning.
    for (const bill of reply.bills) {
      if (!(bill.micros > 0)) continue;
      reports.push(reportSpend({
        dir, env, fetchFn, task: task.name, intent: bill.intent ?? task.intentId, miner: bill.miner,
        chargedMicros: bill.micros, receiptHash: bill.receiptHash, at: now.toISOString(),
      }).then((sent) => {
        if (sent.error) warnings.push(`Spend board not updated: ${sent.error}.`);
      }));
    }
    return { reply };
  }

  // Asks other miners by name, within the same limits. A second one is tried
  // only when the first refused and billed nothing.
  async function buyOther(usedIds) {
    let why = "no other ranked miner is available";
    try {
      const candidates = chooseSecondMiners(await listMiners(fetchFn), task.intentId, usedIds);
      for (const miner of candidates.slice(0, 2)) {
        const got = await buy("second", miner.priceMicros, miner);
        if (got.reply) return { reply: got.reply };
        why = got.refused ? `refused by the ${got.refused}` : got.error;
        if (!got.released) break;
      }
    } catch (err) {
      why = err.message;
    }
    return { why };
  }

  const one = await buy("first", AUTO_HOLD_MICROS);
  if (one.refused) return { task: task.name, outcome: "refused", note: one.refused };
  if (task.kind === "text") return finishText();
  if (one.error) return finish({ status: "failed", value: null, note: one.error }, [], warnings);

  const answers = [one.reply];
  let verdict;
  if (assess(task, one.reply).clean || one.reply.conflict) verdict = decide(task, one.reply, null, "not needed");
  else {
    const { reply: second, why } = await buyOther(one.reply.minerIds);
    if (second) answers.push(second);
    verdict = decide(task, one.reply, second ?? null, why);
  }
  await Promise.all(reports);
  return finish(verdict, answers, warnings);

  // Search and question answers: if the routed request fails, or its answer
  // does not pass the checks, one other miner is asked by name.
  async function finishText() {
    const got = one.reply ? [one.reply] : [];
    let verdict = one.reply ? decideText(task, one.reply, context) : { status: "failed", value: null, note: one.error };
    let used = one.reply;
    if (!["single", "partial", "disagreement"].includes(verdict.status)) {
      const before = one.reply ? `the first answer was not accepted (${verdict.note})` : `the routed request failed (${verdict.note})`;
      const other = await buyOther(one.reply?.minerIds ?? []);
      if (!other.reply) verdict = { ...verdict, note: `${verdict.note}; no second answer: ${other.why}` };
      else {
        got.push(other.reply);
        const next = decideText(task, other.reply, context);
        if (["single", "partial"].includes(next.status)) {
          verdict = { ...next, note: `${before}; this answer is from a second miner` };
          used = other.reply;
        } else if (!one.reply) {
          verdict = { ...next, note: `${before}; second answer: ${next.note}` };
          used = other.reply;
        } else verdict = { ...verdict, note: `${verdict.note}; second answer also not accepted: ${next.note}` };
      }
    }
    if (verdict.value !== null && used) {
      verdict.sources = sourcesOf(used.answer, task.mustMention);
      verdict.sourceNote = oldSources(question, verdict.sources, clock());
    }
    await Promise.all(reports);
    return finish(verdict, got, warnings);
  }

  function finish(verdict, got, warned) {
    const result = {
      task: task.name,
      intent: task.intentName,
      question,
      sources: verdict.sources,
      source_note: verdict.sourceNote ?? undefined,
      status: verdict.status,
      value: verdict.value,
      unit: task.kind === "price" ? "USD" : task.kind === "temperature" ? "C" : undefined,
      note: verdict.note,
      at: clock().toISOString(),
      interval_ms: task.intervalMs,
      answers: got.map((r) => ({
        miner: r.miner,
        status: r.status,
        value: task.kind === "text" ? undefined : assess(task, r).value,
        receipt_hash: r.receiptHash,
        cost_usd: r.chargedMicros === null ? null : r.chargedMicros / 1e6,
      })),
    };
    saveLatest(dir, result);
    return { task: task.name, outcome: "bought", result, purchases, warnings: warned, day: utcDay(clock()) };
  }
}

export function readLatest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
  } catch {
    return {};
  }
}

function saveLatest(dir, result) {
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, "latest.json"), `${JSON.stringify({ ...readLatest(dir), [result.task]: result }, null, 2)}\n`);
}

const NO_VALUE_LABEL = {
  disagreement: "DISAGREEMENT, do not use",
  unverified: "UNVERIFIED, do not use",
  failed: "FAILED, no answer",
};
const DOUBT_LABEL = "DOUBTFUL, do not report as a finding";

// The text the agent reads. Answers come from outside, so they are flattened to
// one line each and marked as data.
export function describe(result, now = new Date()) {
  const ageMs = now.getTime() - Date.parse(result.at);
  const age = ageMs < 3_600_000 ? `${Math.max(0, Math.round(ageMs / 60_000))} min` : `${(ageMs / 3_600_000).toFixed(1)} h`;
  const stale = result.interval_ms && ageMs > result.interval_ms * 2 ? ", STALE" : "";
  const flat = (v) => String(v).replace(/\s+/g, " ").slice(0, 600);
  const head = `${result.task} (${result.intent}, ${age} old${stale})`;
  const said = () => (result.unit ? `${result.value} ${result.unit}` : `answer data: "${flat(result.value)}"`);
  let body = NO_VALUE_LABEL[result.status]
    ? `${NO_VALUE_LABEL[result.status]}: ${flat(result.note)}`
    : result.status === "doubtful"
      ? `${DOUBT_LABEL}: ${flat(result.note)}\n  ${said()}`
      : `${result.status}: ${said()}`;
  if (!result.unit && !NO_VALUE_LABEL[result.status]) {
    body += result.sources?.length ? `\n  sources: ${flat(result.sources.join(" "))}` : "\n  sources: none given";
    if (result.source_note) body += `\n  WARNING: ${flat(result.source_note)}`;
  }
  const proof = (result.answers ?? [])
    .map((a) => `${a.miner ?? "unknown miner"}${a.cost_usd === null ? "" : ` $${a.cost_usd}`}${a.receipt_hash ? ` receipt ${a.receipt_hash}` : ""}`)
    .join("; ");
  return `${head}\n  ${body}${proof ? `\n  bought from: ${flat(proof)}` : ""}`;
}
