// Optional partner check: asks Truvian Shield (an independent Season II entry,
// https://truvian.xyz) whether a token may be traded through a given pool.
//
// This is a plain call to their public endpoint. AskLens does not run, host or
// pay for it, and the answer is passed on with its source named. Their free
// allowance is 5 runs a day per address and a run takes 30 to 60 seconds, so
// this file fails closed: no decision is ever invented, and anything other
// than a clean HOLD is reported as "not cleared".
const DEFAULT_URL = "https://truvian.xyz/api/preflight";
const TIMEOUT_MS = 120_000;
const CHAINS = new Set(["ethereum", "base", "arbitrum", "optimism", "polygon", "bsc", "avalanche"]);
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

export const TRUVIAN_DISCLOSURE = "Truvian Shield, an independent Season II entry, disclosed";
export const TRUVIAN_SOURCE = `${TRUVIAN_DISCLOSURE} (truvian.xyz)`;

export function validatePreflightInput({ token, pool, chain, tradeUsd }) {
  if (typeof token !== "string" || !ADDRESS_RE.test(token.trim())) {
    return "token must be an EVM address (0x followed by 40 hex characters).";
  }
  if (typeof pool !== "string" || !ADDRESS_RE.test(pool.trim())) {
    return "pool must be an EVM address (0x followed by 40 hex characters).";
  }
  if (!CHAINS.has(String(chain ?? "ethereum").toLowerCase())) {
    return `chain must be one of: ${[...CHAINS].join(", ")}.`;
  }
  if (!(Number(tradeUsd) > 0) || !Number.isFinite(Number(tradeUsd))) {
    return "tradeUsd must be a positive number.";
  }
  return null;
}

// Returns { ok, cleared, decision, rule, findings, memoUrl, costUsd, source }
// or { ok: false, reason }. `cleared` is true only for a HOLD.
export async function truvianPreflight(input, { fetchImpl = fetch, url = DEFAULT_URL, timeoutMs = TIMEOUT_MS } = {}) {
  const problem = validatePreflightInput(input);
  if (problem) return { ok: false, reason: problem, source: TRUVIAN_SOURCE };

  const body = {
    mode: "trade",
    chain: String(input.chain ?? "ethereum").toLowerCase(),
    token: input.token.trim(),
    pool: input.pool.trim(),
    tradeUsd: Number(input.tradeUsd),
  };

  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { ok: false, reason: `Truvian could not be reached (${err.name === "TimeoutError" ? "timed out" : err.message}).`, source: TRUVIAN_SOURCE };
  }

  if (res.status === 402 || res.status === 429) {
    return {
      ok: false,
      reason: "Truvian's free allowance (5 runs a day per address) is used up, so no decision was made.",
      source: TRUVIAN_SOURCE,
    };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: `Truvian sent an answer that could not be read (HTTP ${res.status}).`, source: TRUVIAN_SOURCE };
  }
  const memo = data?.memo;
  if (!res.ok || !memo?.decision) {
    return { ok: false, reason: `Truvian gave no decision (${data?.error ?? `HTTP ${res.status}`}).`, source: TRUVIAN_SOURCE };
  }

  const id = data.id ?? null;
  return {
    ok: true,
    cleared: memo.decision === "HOLD",
    decision: memo.decision,
    rule: memo.decisionRule ?? null,
    findings: (memo.findings ?? []).map((f) => ({ severity: f.severity, title: f.title })),
    memoUrl: id ? `https://truvian.xyz/preflight?m=${id}` : null,
    costUsd: memo.cost?.telegraphUsd ?? null,
    source: TRUVIAN_SOURCE,
  };
}

export function describePreflight(result) {
  if (!result.ok) {
    return `No trade decision. ${result.reason}\nNot cleared. Source: ${result.source}`;
  }
  const lines = [
    `Trade preflight: ${result.decision}${result.cleared ? " (cleared)" : " (not cleared: only HOLD clears a trade)"}`,
    result.rule ? `Rule: ${result.rule}` : null,
    ...result.findings.map((f) => `- ${f.severity}: ${f.title}`),
    result.memoUrl ? `Signed memo: ${result.memoUrl}` : null,
    `Answered by: ${result.source}. AskLens did not produce this decision.`,
  ];
  return lines.filter(Boolean).join("\n");
}
