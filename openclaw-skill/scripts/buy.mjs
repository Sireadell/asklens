#!/usr/bin/env node
// Buys fresh answers from Telegraph for the tasks in HEARTBEAT.md, within a
// daily cap and a per-task budget. One command per job, Node 20+, no installs.

import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseTaskFile, ConfigError } from "./lib/config.mjs";
import { openLedger, spentOn, utcDay, dollars, LedgerError } from "./lib/ledger.mjs";
import { runTask, readLatest, describe, dueIn } from "./lib/run.mjs";
import { readKey, AUTO_HOLD_MICROS } from "./lib/telegraph.mjs";
import { evaluate } from "./lib/watch.mjs";

export const EXIT = { ok: 0, error: 1, usage: 2, refused: 3 };

const SCRIPT = fileURLToPath(import.meta.url);
const TEMPLATE = resolve(dirname(SCRIPT), "..", "HEARTBEAT.md");

const WATCH_TEMPLATE = resolve(dirname(SCRIPT), "..", "WATCH.md");

const HELP = `Telegraph buyer

  node buy.mjs init                      copy the task template to your data folder
      --watch                            start from the investment watch instead
  node buy.mjs run --task <name>         buy for one task if its interval has passed
  node buy.mjs run --due                 buy for every task that is due
      --force                            ignore the interval (limits still apply)
      --quiet                            print NO_REPLY when nothing needs attention
  node buy.mjs latest [<name>]           show the last answers, with age and warnings
  node buy.mjs status                    spend today against the cap and budgets
  node buy.mjs schedule                  print one OpenClaw automation command per task

  --file <path>   task file (default: ASKLENS_TASKS_FILE, else HEARTBEAT.md in the data folder)

Key: TELEGRAPH_API_KEY. Data folder: ASKLENS_BUYER_HOME (default ~/.openclaw/asklens-buyer).`;

class Usage extends Error {}

function parseArgs(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) words.push(a);
    else if (["--due", "--force", "--quiet", "--help", "--watch"].includes(a)) flags[a.slice(2)] = true;
    else if (["--task", "--file"].includes(a)) {
      if (argv[i + 1] === undefined) throw new Usage(`${a} needs a value.`);
      flags[a.slice(2)] = argv[++i];
    } else throw new Usage(`Unknown option ${a}.`);
  }
  return { flags, words };
}

export async function main(argv, { env = process.env, fetchFn = fetch, clock = () => new Date(), out = console.log } = {}) {
  const { flags, words } = parseArgs(argv);
  const [command, name] = words;
  if (!command || command === "help" || flags.help) {
    out(HELP);
    return EXIT.ok;
  }
  const dir = env.ASKLENS_BUYER_HOME || join(homedir(), ".openclaw", "asklens-buyer");
  const file = resolve(flags.file || env.ASKLENS_TASKS_FILE || join(dir, "HEARTBEAT.md"));

  if (command === "init") {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) out(`Already there, left as it is: ${file}`);
    else {
      copyFileSync(flags.watch ? WATCH_TEMPLATE : TEMPLATE, file);
      out(`Task file written: ${file}\nEdit the tasks and limits, then run: node "${SCRIPT}" run --due`);
    }
    if (!readKey(env)) out("Warning: no key found. Set TELEGRAPH_API_KEY to an Anjoman API key before the first scheduled run, or nothing can be bought.");
    return EXIT.ok;
  }
  if (command === "latest") {
    const all = readLatest(dir);
    const wanted = name ? [all[name]].filter(Boolean) : Object.values(all);
    out(wanted.length ? wanted.map((r) => describe(r, clock())).join("\n") : "Nothing bought yet.");
    return EXIT.ok;
  }
  if (!["run", "status", "schedule"].includes(command)) throw new Usage(`Unknown command "${command}".`);

  if (!existsSync(file)) throw new ConfigError(`No task file at ${file}. Run: node buy.mjs init`);
  const config = parseTaskFile(readFileSync(file, "utf8"), env);

  if (command === "status") {
    const data = openLedger(dir).read();
    const day = utcDay(clock());
    const spent = spentOn(data, day);
    out(`Today (${day}, UTC): ${dollars(spent.total)} of ${dollars(config.capMicros)} daily cap.`);
    for (const t of config.tasks) {
      const wait = dueIn(t, data.lastRun[t.name], clock());
      const when = t.onlyOnAlert ? "runs only after an alert" : wait ? `due in ${Math.ceil(wait / 60_000)} min` : "due now";
      out(`  ${t.name}: ${dollars(spent.byTask[t.name] ?? 0)} of ${dollars(t.budgetMicros)}, ${when}`);
    }
    if (!readKey(env)) out("No key found. Set TELEGRAPH_API_KEY to an Anjoman API key, or nothing can be bought.");
    const unsure = data.entries.filter((e) => e.day === day && (e.status === "unconfirmed" || e.status === "reserved")).length;
    if (unsure) out(`${unsure} request(s) with unknown or pending billing are counted at their full hold.`);
    return EXIT.ok;
  }

  if (command === "schedule") {
    const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
    for (const t of config.tasks.filter((x) => !x.onlyOnAlert)) {
      const argvJson = JSON.stringify(["node", SCRIPT, "run", "--task", t.name, "--quiet", "--file", file]);
      const every = t.intervalMs % 60_000 ? `${t.intervalMs / 1_000}s` : `${t.intervalMs / 60_000}m`;
      out(`openclaw automations add --name asklens-${t.name} --every ${every} --command-argv ${quote(argvJson)}`);
    }
    out("These lines are for a macOS or Linux shell. See SKILL.md for the key and for Windows.");
    return EXIT.ok;
  }

  const only = flags.task ?? name;
  if (!only && !flags.due) throw new Usage("Say which task (--task <name>) or --due.");
  if (only && flags.due) throw new Usage("Use --task or --due, not both.");
  const tasks = only ? config.tasks.filter((t) => t.name === only) : config.tasks.filter((t) => !t.onlyOnAlert);
  if (!tasks.length) throw new Usage(only ? `No task named "${only}" in ${file}.` : `No tasks in ${file}.`);
  for (const t of tasks) {
    const most = Math.min(t.budgetMicros, config.capMicros);
    if (most < AUTO_HOLD_MICROS) out(`Note: "${t.name}" can never buy: its limit ${dollars(most)} is below the ${dollars(AUTO_HOLD_MICROS)} one request can cost.`);
  }

  const key = readKey(env);
  // One clear line when nothing can be bought, naming every task that is waiting.
  if (!key) {
    const lastRun = openLedger(dir).read().lastRun;
    const waiting = tasks.filter((t) => flags.force || only || dueIn(t, lastRun[t.name], clock()) === 0).map((t) => t.name);
    if (waiting.length) {
      out(`ERROR No key. Set TELEGRAPH_API_KEY to an Anjoman API key. Nothing was bought. Waiting: ${waiting.join(", ")}.`);
      return EXIT.error;
    }
  }
  let code = EXIT.ok;
  let said = false;
  // A follow-up buys at once, inside the same limits, and never starts another.
  async function handle(task, { force, followUp = false, context }) {
    const run = await runTask(task, config, { dir, key, env, fetchFn, clock, force, context });
    if (run.outcome === "not_due") {
      if (!flags.quiet) out(`${task.name}: not due yet.`);
      return;
    }
    if (run.outcome === "refused") {
      out(`REFUSED ${task.name}: ${run.note}. Nothing was bought.`);
      code = Math.max(code, EXIT.refused);
      said = true;
      return;
    }
    if (run.outcome === "error") {
      out(`ERROR ${task.name}: ${run.note}`);
      code = EXIT.error;
      said = true;
      return false;
    }
    const { reasons = [], direction } = followUp ? {} : await openLedger(dir).watch(task.name, (previous) => evaluate(task, run.result, previous));
    const attention = run.warnings.length || !["single", "confirmed", "second_only"].includes(run.result.status);
    if (!flags.quiet || attention || reasons.length || followUp) {
      for (const r of reasons) out(`ALERT ${task.name}: ${r}`);
      out(describe(run.result, clock()));
      for (const w of run.warnings) out(`  warning: ${w}`);
      said = true;
    }
    if (run.result.status === "failed" && code === EXIT.ok) code = EXIT.error;
    if (reasons.length && task.then) {
      out(`FOLLOW-UP bought because of the alert on ${task.name}:`);
      const subject = task.params.symbol ?? task.params.location ?? task.name;
      const context = { text: `Context: ${subject} ${reasons.join("; ")}`, direction };
      return handle(config.tasks.find((t) => t.name === task.then), { force: true, followUp: true, context });
    }
  }
  for (const task of tasks) {
    if ((await handle(task, { force: flags.force })) === false) break;
  }
  if (flags.quiet && !said) out("NO_REPLY");
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const known = err instanceof Usage || err instanceof ConfigError || err instanceof LedgerError;
      console.error(known ? err.message : `Unexpected error: ${err.message}`);
      process.exitCode = err instanceof Usage ? EXIT.usage : EXIT.error;
    });
}
