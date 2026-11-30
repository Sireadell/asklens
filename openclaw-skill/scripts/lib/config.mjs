// Reads the task file (HEARTBEAT.md). One file holds the daily cap and the tasks.
//
//   daily_cap_usd: 1.00
//
//   tasks:
//
//   - name: btc-price
//     interval: 1h
//     intent: CRYPTO_PRICE
//     daily_budget_usd: 0.60
//     symbol: BTC
//     prompt: "..."
//
// Only `- name:` and the indented lines under it are read, so ordinary notes
// can sit anywhere else in the file.

export const INTENTS = {
  WEB_SEARCH: { id: "WEB_SEARCH_GENERAL", kind: "text" },
  QUESTION_ANSWERING: { id: "QUESTION_ANSWERING_GENERAL", kind: "text" },
  WEATHER_CHECK: { id: "WEATHER_CHECK_TEMPERATURE", kind: "temperature", required: "city", param: "location" },
  CRYPTO_PRICE: { id: "CRYPTO_PRICE_USD", kind: "price", required: "symbol", param: "symbol" },
};

export const DEFAULT_DAILY_CAP_USD = 0.5;

export class ConfigError extends Error {}

const UNITS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseInterval(text) {
  const m = /^(\d+)\s*([smhd])$/.exec(String(text ?? "").trim());
  const ms = m ? Number(m[1]) * UNITS[m[2]] : 0;
  if (ms < 60_000) throw new ConfigError(`interval must be at least 1m, written like 30m, 2h or 1d: got "${text}".`);
  return ms;
}

// Money is kept as whole millionths of a dollar so sums never drift.
export function toMicros(value, what) {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim().replace(/^\$/, ""));
  if (String(value ?? "").trim() === "" || !Number.isFinite(n) || n < 0) {
    throw new ConfigError(`${what} must be a number of dollars, zero or more: got "${value}".`);
  }
  return Math.round(n * 1e6);
}

function unquote(text) {
  const t = text.trim();
  const quoted = /^"(.*)"$/.exec(t) || /^'(.*)'$/.exec(t);
  // A quoted value is taken whole. An unquoted one ends at a " #" comment.
  return quoted ? quoted[1] : t.replace(/\s+#.*$/, "").trim();
}

function optionalNumber(raw, key, task) {
  if (raw[key] === undefined) return undefined;
  const n = Number(raw[key]);
  if (!Number.isFinite(n)) throw new ConfigError(`Task "${task}": ${key} must be a number, got "${raw[key]}".`);
  return n;
}

function buildTask(raw) {
  const name = raw.name;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(name)) {
    throw new ConfigError(`Task name "${name}" must be 1 to 40 letters, digits, - or _.`);
  }
  const intentName = String(raw.intent ?? "").toUpperCase();
  const intent = INTENTS[intentName];
  if (!intent) throw new ConfigError(`Task "${name}": intent must be one of ${Object.keys(INTENTS).join(", ")}.`);
  if (raw.daily_budget_usd === undefined) throw new ConfigError(`Task "${name}": daily_budget_usd is required.`);

  const params = {};
  if (intent.required) {
    const value = String(raw[intent.required] ?? "").trim();
    if (!value) throw new ConfigError(`Task "${name}": ${intentName} needs "${intent.required}:".`);
    // The name the network expects can differ from the name in the task file.
    params[intent.param] = intent.required === "symbol" ? value.toUpperCase() : value;
  }
  let question = String(raw.question ?? "").trim();
  if (intent.kind === "price") question ||= `What is the current price of ${params.symbol} in US dollars?`;
  if (intent.kind === "temperature") question ||= `What is the current air temperature in ${params.location}, in degrees Celsius?`;
  if (!question) throw new ConfigError(`Task "${name}": ${intentName} needs "question:".`);

  const min = optionalNumber(raw, "min", name);
  const max = optionalNumber(raw, "max", name);
  if (min !== undefined && max !== undefined && min > max) throw new ConfigError(`Task "${name}": min is above max.`);
  const tolerance = optionalNumber(raw, intent.kind === "price" ? "tolerance_pct" : "tolerance_c", name);
  if (tolerance !== undefined && tolerance < 0) throw new ConfigError(`Task "${name}": tolerance cannot be negative.`);

  const isText = intent.kind === "text";
  const wrong = (isText ? ["alert_change_pct", "alert_above", "alert_below"] : ["alert_words", "must_mention", "require_source"]).find((k) => raw[k] !== undefined);
  if (wrong) throw new ConfigError(`Task "${name}": ${wrong} does not apply to ${intentName}.`);
  const alertChangePct = optionalNumber(raw, "alert_change_pct", name);
  if (alertChangePct !== undefined && !(alertChangePct > 0)) throw new ConfigError(`Task "${name}": alert_change_pct must be above zero.`);
  const alertWords = String(raw.alert_words ?? "").split(",").map((w) => w.trim()).filter(Boolean);
  if (raw.alert_words !== undefined && !alertWords.length) throw new ConfigError(`Task "${name}": alert_words is empty.`);
  const mustMention = String(raw.must_mention ?? "").split(",").map((w) => w.trim()).filter(Boolean);
  if (raw.must_mention !== undefined && !mustMention.length) throw new ConfigError(`Task "${name}": must_mention is empty.`);
  const source = String(raw.require_source ?? "no").toLowerCase();
  if (!["yes", "no"].includes(source)) throw new ConfigError(`Task "${name}": require_source must be yes or no.`);
  const only = String(raw.only_on_alert ?? "no").toLowerCase();
  if (!["yes", "no"].includes(only)) throw new ConfigError(`Task "${name}": only_on_alert must be yes or no.`);

  return {
    alertChangePct,
    alertAbove: optionalNumber(raw, "alert_above", name),
    alertBelow: optionalNumber(raw, "alert_below", name),
    alertWords,
    mustMention,
    requireSource: source === "yes",
    then: String(raw.then ?? "").trim() || undefined,
    onlyOnAlert: only === "yes",
    name,
    intentName,
    intentId: intent.id,
    kind: intent.kind,
    intervalMs: parseInterval(raw.interval),
    budgetMicros: toMicros(raw.daily_budget_usd, `Task "${name}": daily_budget_usd`),
    question,
    params,
    min,
    max,
    tolerance,
  };
}

export function parseTaskFile(content, env = process.env) {
  const lines = String(content).replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  let capText;
  let inTasks = false;
  let current = null;
  const raws = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const cap = /^daily_cap_usd:\s*(.*)$/.exec(line);
    if (cap) {
      if (capText !== undefined) throw new ConfigError("daily_cap_usd is written twice.");
      capText = unquote(cap[1]);
      current = null;
      continue;
    }
    if (trimmed === "tasks:") {
      inTasks = true;
      continue;
    }
    if (!inTasks || !trimmed) continue;
    const start = /^-\s+name:\s*(.*)$/.exec(line);
    if (start) {
      current = { name: unquote(start[1]) };
      raws.push(current);
      continue;
    }
    const field = /^\s+([a-z_]+):\s*(.*)$/.exec(line);
    if (field && current) {
      current[field[1]] = unquote(field[2]);
      continue;
    }
    // Any other unindented line ends the tasks block.
    if (!/^\s/.test(line)) {
      inTasks = false;
      current = null;
    }
  }

  let capMicros = toMicros(capText ?? DEFAULT_DAILY_CAP_USD, "daily_cap_usd");
  const envCap = env.ASKLENS_DAILY_CAP_USD;
  // The environment can only lower the cap, never raise it.
  if (envCap !== undefined && envCap !== "") capMicros = Math.min(capMicros, toMicros(envCap, "ASKLENS_DAILY_CAP_USD"));

  const tasks = raws.map(buildTask);
  const names = new Set();
  for (const t of tasks) {
    if (names.has(t.name)) throw new ConfigError(`Two tasks are named "${t.name}".`);
    names.add(t.name);
  }
  const hasRule = (t) => t.alertChangePct !== undefined || t.alertAbove !== undefined || t.alertBelow !== undefined || t.alertWords.length > 0;
  for (const t of tasks) {
    if (t.then === undefined) continue;
    if (!hasRule(t)) throw new ConfigError(`Task "${t.name}": "then" needs an alert rule on the same task.`);
    if (t.then === t.name || !names.has(t.then)) throw new ConfigError(`Task "${t.name}": "then" must name another task, got "${t.then}".`);
  }
  return { capMicros, tasks };
}
