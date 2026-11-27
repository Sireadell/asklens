// Telegraph's public record of paid calls.
//
// The node publishes one block per epoch (a few hours):
//   GET {node}/v1/blocks/{epochId}
//   body.window_to   when the epoch closed
//   body.deliveries  one row per billed call: receipt_hash, payer, miner_id,
//                    intent, usdc (millionths of a dollar), class
// Documented at https://anjoman.ai/docs/using/escrow-inference. The newest
// epoch number comes from GET {node}/v1/ledger/roots. A published block never
// changes, so each one is read once and kept in memory.

const TIMEOUT_MS = 15_000;
// A purchase time is reported by the buyer, so look a full day further back
// than it says before giving up.
export const LOOKBACK_SLACK_MS = 24 * 60 * 60 * 1000;
const MAX_BLOCKS_PER_SEARCH = 250;

export function createTelegraphRecord({ nodeUrl, fetchImpl = globalThis.fetch }) {
  const base = nodeUrl.replace(/\/$/, "");
  const blocks = new Map();

  async function getJson(path) {
    const res = await fetchImpl(`${base}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Telegraph answered ${res.status} for ${path}`);
    return res.json();
  }

  async function latestEpoch() {
    const roots = await getJson("/v1/ledger/roots");
    const ids = (Array.isArray(roots) ? roots : []).map((r) => Number(r?.epoch_id)).filter(Number.isInteger);
    if (ids.length === 0) throw new Error("Telegraph listed no epochs");
    return Math.max(...ids);
  }

  async function block(epoch) {
    if (blocks.has(epoch)) return blocks.get(epoch);
    const body = (await getJson(`/v1/blocks/${epoch}`))?.body;
    if (!body) return null;
    const closedAt = Date.parse(body.window_to);
    if (!Number.isFinite(closedAt) || !Array.isArray(body.deliveries)) {
      throw new Error(`Telegraph block ${epoch} was not in the expected shape`);
    }
    const deliveries = new Map();
    for (const d of body.deliveries) {
      if (typeof d?.receipt_hash === "string") deliveries.set(d.receipt_hash.toLowerCase(), d);
    }
    const value = { epoch, closedAt, deliveries };
    blocks.set(epoch, value);
    return value;
  }

  // wanted: [{ hash, boughtAt (ms) }]. Walks from the newest block backwards.
  // Returns the matches, plus the close time of the newest block read, so the
  // caller can tell "not published yet" from "not there". Throws if Telegraph
  // cannot be read, so a network fault is never mistaken for a missing receipt.
  async function find(wanted) {
    const found = new Map();
    const result = { found, newestClosedAt: null };
    if (wanted.length === 0) return result;
    const open = new Map(wanted.map((w) => [w.hash, w.boughtAt]));
    // One epoch past the newest listed one, in case its block is already out.
    const latest = (await latestEpoch()) + 1;
    const oldestNeeded = Math.min(...wanted.map((w) => w.boughtAt)) - LOOKBACK_SLACK_MS;

    for (let epoch = latest, read = 0; epoch >= 0 && open.size > 0 && read < MAX_BLOCKS_PER_SEARCH; epoch--, read++) {
      const b = await block(epoch);
      if (!b) continue;
      result.newestClosedAt ??= b.closedAt;
      for (const hash of open.keys()) {
        const delivery = b.deliveries.get(hash);
        if (delivery) {
          found.set(hash, { ...delivery, epoch, closedAt: b.closedAt });
          open.delete(hash);
        }
      }
      if (b.closedAt < oldestNeeded) break;
    }
    return result;
  }

  return { find };
}
