// The record of what has been spent, kept in one local file. A purchase is
// written down as "reserved" before any request is sent, at the most it could
// cost, so two runs at once or a crash halfway can never slip past a limit.

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 15_000;

export class LedgerError extends Error {}

export const utcDay = (date) => date.toISOString().slice(0, 10);
export const dollars = (micros) => `$${(micros / 1e6).toFixed(micros % 10_000 === 0 ? 2 : 4)}`;

function load(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { entries: [], lastRun: {} };
    throw new LedgerError(`Cannot read the spend record ${file}: ${err.message}`);
  }
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data.entries) && data.lastRun && typeof data.lastRun === "object") return data;
  } catch {
    // Reported below.
  }
  // Starting again from zero would forget today's spend, so nothing is bought.
  throw new LedgerError(`The spend record ${file} is damaged. Nothing will be bought until it is repaired or moved away.`);
}

export function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

export function openLedger(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "ledger.json");
  const lock = join(dir, "ledger.lock");

  async function locked(change) {
    const until = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (err) {
        // Windows reports EPERM while another run is removing the folder.
        if (err.code !== "EEXIST" && err.code !== "EPERM") throw err;
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
        } catch {
          // The other run released it in between.
        }
        if (Date.now() > until) throw new LedgerError("The spend record is busy. Nothing was bought.");
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    try {
      const data = load(file);
      const result = change(data);
      writeAtomic(file, `${JSON.stringify(data, null, 1)}\n`);
      return result;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  return {
    read: () => load(file),

    // Checks both limits and writes the reservation in one locked step.
    reserve({ task, kind, intent, holdMicros, capMicros, budgetMicros, now }) {
      return locked((data) => {
        const day = utcDay(now);
        const { total, byTask } = spentOn(data, day);
        const taskSpent = byTask[task] ?? 0;
        if (total + holdMicros > capMicros) {
          return {
            ok: false,
            reason: `daily cap: ${dollars(total)} of ${dollars(capMicros)} used today, and this purchase could cost up to ${dollars(holdMicros)}`,
          };
        }
        if (taskSpent + holdMicros > budgetMicros) {
          return {
            ok: false,
            reason: `task budget: ${dollars(taskSpent)} of ${dollars(budgetMicros)} used today by "${task}", and this purchase could cost up to ${dollars(holdMicros)}`,
          };
        }
        const entry = { id: randomUUID(), day, at: now.toISOString(), task, intent, kind, status: "reserved", reservedMicros: holdMicros };
        data.entries.push(entry);
        if (kind === "first") data.lastRun[task] = now.toISOString();
        return { ok: true, id: entry.id };
      });
    },

    // Compares with what was last seen and saves the new state in one locked step.
    watch(task, change) {
      return locked((data) => {
        data.watch ??= {};
        const { reasons, next } = change(data.watch[task]);
        if (next !== undefined) data.watch[task] = next;
        return reasons;
      });
    },

    // status: "charged" (amount known), "released" (refused, nothing billed) or
    // "unconfirmed" (billing unknown, so the full reservation stays counted).
    settle(id, { status, chargedMicros, miner, receiptHash }) {
      return locked((data) => {
        const entry = data.entries.find((e) => e.id === id);
        if (!entry) throw new LedgerError(`No reservation ${id} in the spend record.`);
        entry.status = status;
        if (status === "charged") entry.chargedMicros = chargedMicros;
        if (miner) entry.miner = miner;
        if (receiptHash) entry.receiptHash = receiptHash;
        return entry;
      });
    },
  };
}

export const countedMicros = (e) => (e.status === "released" ? 0 : e.status === "charged" ? e.chargedMicros : e.reservedMicros);

export function spentOn(data, day) {
  let total = 0;
  const byTask = {};
  for (const e of data.entries) {
    if (e.day !== day) continue;
    const m = countedMicros(e);
    total += m;
    byTask[e.task] = (byTask[e.task] ?? 0) + m;
  }
  return { total, byTask };
}
