// Judging answers: can the value be read, is it in range, and do two answers
// agree. A value is only handed to the agent when these checks allow it.

export const DEFAULT_TOLERANCE = { price: 1, temperature: 2 }; // percent, degrees C
const DEFAULT_RANGE = { price: [Number.MIN_VALUE, Infinity], temperature: [-90, 60] };

const PRICE_FIELDS = ["price_usd", "priceUsd", "usd_price", "price", "current_price", "usd", "last_price", "value"];
const CELSIUS_FIELDS = ["temperature_c", "temp_c", "temperature_celsius", "current_temperature_c", "temperatureC"];
const PLAIN_TEMP_FIELDS = ["temperature", "temp", "current_temperature", "air_temperature", "value"];
const FAHRENHEIT_FIELDS = ["temperature_f", "temp_f", "temperature_fahrenheit"];
const NESTED = ["data", "result", "body", "payload", "current"];

function number(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  // Only a string that is nothing but a number. Numbers are never lifted out of prose.
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
}

function objects(answer) {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return [];
  return [answer, ...NESTED.map((k) => answer[k]).filter((v) => v && typeof v === "object" && !Array.isArray(v))];
}

function first(obj, fields) {
  for (const f of fields) {
    const n = number(obj[f]);
    if (n !== null) return n;
  }
  return null;
}

const toCelsius = (f) => Math.round(((f - 32) * 5 / 9) * 100) / 100;

// Returns { value } or { problem }.
export function readValue(task, answer) {
  for (const obj of objects(answer)) {
    if (task.kind === "price") {
      const symbol = String(obj.symbol ?? obj.asset ?? "").toUpperCase();
      // "BTC", "BTCUSDT" and "BTC-USD" are fine for BTC. Another asset is not.
      if (/^[A-Z0-9]{2,10}([-/_]?(USD|USDT|USDC))?$/.test(symbol) && !symbol.startsWith(task.params.symbol)) {
        return { problem: `the answer is about ${symbol}, not ${task.params.symbol}` };
      }
      const currency = String(obj.currency ?? obj.quote ?? "").toUpperCase();
      const value = first(obj, PRICE_FIELDS);
      if (value === null) continue;
      if (currency && !["USD", "USDT", "USDC", "$"].includes(currency)) return { problem: `the price is in ${currency}, not USD` };
      return { value };
    }
    const celsius = first(obj, CELSIUS_FIELDS);
    if (celsius !== null) return { value: celsius };
    const plain = first(obj, PLAIN_TEMP_FIELDS);
    if (plain !== null) {
      const unit = String(obj.unit ?? obj.units ?? obj.temperature_unit ?? "").trim().toUpperCase().replace("°", "");
      if (!unit || ["C", "CELSIUS", "METRIC"].includes(unit)) return { value: plain };
      if (["F", "FAHRENHEIT", "IMPERIAL"].includes(unit)) return { value: toCelsius(plain) };
      return { problem: `unknown temperature unit "${unit}"` };
    }
    const fahrenheit = first(obj, FAHRENHEIT_FIELDS);
    if (fahrenheit !== null) return { value: toCelsius(fahrenheit) };
  }
  return { problem: "no readable number in the answer" };
}

const TEXT_FIELDS = ["answer", "summary", "result", "response", "text", "message", "output", "signal"];

export function readText(answer) {
  if (typeof answer === "string") return answer.trim() || null;
  for (const obj of objects(answer)) {
    for (const f of TEXT_FIELDS) if (typeof obj[f] === "string" && obj[f].trim()) return obj[f].trim();
  }
  // Search answers often arrive as a list of results.
  if (answer && typeof answer === "object") {
    const list = Array.isArray(answer) ? answer : [answer.results, answer.items, answer.sources].find(Array.isArray);
    if (list ? list.length : Object.keys(answer).length) return JSON.stringify(answer).slice(0, 2000);
  }
  return null;
}

const BAD_STATUS = new Set(["unavailable", "unverifiable", "failed", "unsupported", "error"]);

// One answer on its own. usable: has an in-range value from a status that can
// be relied on. clean: usable and complete, so no second answer is needed.
export function assess(task, reply) {
  const out = { value: null, usable: false, clean: false, problems: [] };
  if (reply.status === "partial") out.problems.push("the answer is partial");
  if (BAD_STATUS.has(reply.status)) out.problems.push(`the answer is ${reply.status}`);
  if (reply.conflict) out.problems.push("the miners behind this answer disagree");
  if (reply.fallback) {
    // Nothing from a fallback answer is kept, not even to compare against.
    out.problems.push("no miner answered; the network fell back to a general model");
    return out;
  }
  if (task.kind === "text") {
    out.value = readText(reply.answer);
    if (out.value === null) out.problems.push("the answer is empty");
    out.usable = out.value !== null && !BAD_STATUS.has(reply.status);
  } else {
    const read = readValue(task, reply.answer);
    if (read.problem) out.problems.push(read.problem);
    else {
      out.value = read.value;
      const [lo, hi] = DEFAULT_RANGE[task.kind];
      const min = task.min ?? lo;
      const max = task.max ?? hi;
      const inRange = read.value >= min && read.value <= max;
      if (!inRange) {
        const shown = (n) => (n === Number.MIN_VALUE ? "above 0" : String(n));
        out.problems.push(`${read.value} is out of range (${shown(min)} to ${max === Infinity ? "any" : max})`);
      }
      out.usable = inRange && !BAD_STATUS.has(reply.status);
    }
  }
  out.clean = out.usable && reply.status !== "partial" && !reply.conflict;
  return out;
}

export function agree(task, a, b) {
  const tolerance = task.tolerance ?? DEFAULT_TOLERANCE[task.kind];
  if (task.kind === "temperature") return Math.abs(a - b) <= tolerance;
  const base = Math.max(Math.abs(a), Math.abs(b));
  return base === 0 || (Math.abs(a - b) / base) * 100 <= tolerance;
}

// Price and weather only. `second` is null when no second answer was obtained.
// Statuses with a value: single, confirmed, second_only.
// Statuses without one: disagreement, unverified.
export function decide(task, firstAnswer, second, whyNoSecond) {
  const a = assess(task, firstAnswer);
  if (a.clean) return { status: "single", value: a.value, note: "one complete answer, in range" };
  if (firstAnswer.conflict) return { status: "disagreement", value: null, note: a.problems.join("; ") };
  const why = a.problems.join("; ");
  if (!second) return { status: "unverified", value: null, note: `${why}; no second answer: ${whyNoSecond}` };
  const b = assess(task, second);
  if (second.conflict) return { status: "disagreement", value: null, note: `${why}; the second answer: ${b.problems.join("; ")}` };
  // Any readable pair that differs is a disagreement, even if one is out of range.
  if (a.value !== null && b.value !== null && !agree(task, a.value, b.value)) {
    return { status: "disagreement", value: null, note: `first answer ${a.value}, second answer ${b.value}` };
  }
  if (!b.usable) return { status: "unverified", value: null, note: `${why}; second answer not usable: ${b.problems.join("; ")}` };
  if (a.value !== null) return { status: "confirmed", value: b.value, note: `first answer (${why}) agrees with the second` };
  if (!b.clean) return { status: "unverified", value: null, note: `${why}; second answer not complete: ${b.problems.join("; ")}` };
  return { status: "second_only", value: b.value, note: `first answer unusable (${why}); value is from the second answer alone` };
}

const UP = /\b(rise|rises|rising|rose|rally|rallies|rallied|gain|gains|gained|surge|surges|surged|climb|climbs|climbed|jump|jumps|jumped)\b/i;
const DOWN = /\b(fall|falls|falling|fell|drop|drops|dropped|decline|declines|declined|slide|slides|slid|slump|slumped|plunge|plunged|sink|sinks|sank)\b/i;

export function hasWord(text, word) {
  const escaped = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(String(text).toLowerCase());
}

const LINK = /https?:\/\/[^\s"'\\<>()[\]{}]+/g;
// Addresses meant for programs or buttons, which a reader cannot use as a source.
const NOT_A_PAGE = /^\/api(\/|$)|\/access\/request|\/request-deletion|\/requests\/?$|\.(png|jpe?g|gif|svg|ico|webp|css|js|zip)$/i;
const ABOUT_FIELDS = ["title", "description", "snippet", "summary", "content"];

function isPage(link) {
  try {
    const url = new URL(link);
    return !url.hostname.startsWith("api.") && !NOT_A_PAGE.test(url.pathname);
  } catch {
    return false;
  }
}

// What a result says about itself, if it has a title.
function about(node) {
  const parts = [node, node.metadata].filter((p) => p && typeof p === "object");
  if (!parts.some((p) => typeof p.title === "string" && p.title.trim())) return null;
  return parts.flatMap((p) => ABOUT_FIELDS.map((f) => p[f]).filter((v) => typeof v === "string")).join(" ");
}

// Web pages anywhere in the reply, so the reader can open what it rests on. When
// subject words are given, a link inside a titled result that never mentions them
// is left out.
export function sourcesOf(answer, words) {
  const found = new Set();
  const walk = (node, heading) => {
    if (typeof node === "string") {
      if (words?.length && heading !== null && !words.some((w) => hasWord(heading, w))) return;
      for (const raw of node.match(LINK) ?? []) {
        const link = raw.replace(/[.,;:]+$/, "");
        if (isPage(link)) found.add(link);
      }
    } else if (node && typeof node === "object") {
      const own = Array.isArray(node) ? null : about(node);
      for (const child of Object.values(node)) walk(child, own ?? heading);
    }
  };
  walk(answer, null);
  return [...found].slice(0, 3);
}

// A question about "the last 24 hours" or "today" answered from pages dated
// weeks ago. Only dates written in the address itself are read, and a page with
// no date in its address is never judged. Returns a plain warning or null.
const RECENT_ASK = /\b(last|past) (24|48|72) hours?\b|\btoday\b|\bthis (morning|week)\b|\bright now\b|\blatest\b/i;
const DAY_MS = 86_400_000;

export function oldSources(question, links, now = new Date()) {
  if (!RECENT_ASK.test(String(question))) return null;
  const dated = [];
  for (const link of links ?? []) {
    const m = String(link).match(/(20\d\d)[/-](\d\d)[/-](\d\d)/);
    const when = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
    if (Number.isFinite(when)) dated.push({ day: `${m[1]}-${m[2]}-${m[3]}`, when });
  }
  if (!dated.length || dated.some((d) => now.getTime() - d.when <= 3 * DAY_MS)) return null;
  const days = [...new Set(dated.map((d) => d.day))].sort().join(" and ");
  return `its sources are dated ${days}, older than the period the question asked about`;
}

// An answer that says it found nothing. "No exchange reported a hack" is a real
// answer to a question and is not matched.
const FOUND_NOTHING = [
  /^\W*no (news|information|sources?|results?)\b[^.]{0,100}\bexplains?\b/i,
  /\b(sources|results|articles|context)\b[^.]{0,80}\b(contains?|includes?|provides?|offers?|gives?|mentions?) no\b/i,
  /\b(sources|results|articles|context)\b[^.]{0,80}\b(do|does) not (contain|include|provide|mention|explain)\b/i,
  /^\W*(i |we )?(could not|couldn't|cannot|can't|unable to) (find|determine|identify)\b/i,
];

// Plain checks on a search or question answer. They catch an answer that says it
// found nothing, is off the subject, runs against the move that raised the
// alert, or names no source when one is required. They cannot tell whether the
// answer is true.
export function doubts(task, reply, text, context) {
  const out = [];
  if (FOUND_NOTHING.some((p) => p.test(text))) out.push("it says it found nothing");
  if (task.mustMention?.length && !task.mustMention.some((w) => hasWord(text, w))) {
    out.push(`it never mentions ${task.mustMention.join(" or ")}`);
  }
  if (context?.direction) {
    const [same, opposite] = context.direction === "up" ? [UP, DOWN] : [DOWN, UP];
    if (opposite.test(text) && !same.test(text)) {
      out.push(context.direction === "up" ? "it describes a fall, but the value rose" : "it describes a rise, but the value fell");
    }
  }
  if (task.requireSource && !sourcesOf(reply.answer, task.mustMention).length) {
    out.push("it gives no source link about the subject");
  }
  return out;
}

export function decideText(task, reply, context) {
  const a = assess(task, reply);
  if (reply.conflict) return { status: "disagreement", value: null, note: a.problems.join("; ") };
  if (!a.usable) return { status: "unverified", value: null, note: a.problems.join("; ") };
  const found = doubts(task, reply, a.value, context);
  if (found.length) return { status: "doubtful", value: a.value, note: found.join("; ") };
  if (!a.clean) return { status: "partial", value: a.value, note: "PARTIAL: only part of the question was answered" };
  return { status: "single", value: a.value, note: "one complete answer" };
}
