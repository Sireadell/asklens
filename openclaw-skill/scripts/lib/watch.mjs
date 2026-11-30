// Decides whether a new answer is worth telling the user about. Only answers
// that passed their checks are compared, and what was last seen is kept in the
// spend record, so each alert is raised once.

const USABLE = ["single", "confirmed", "second_only"];

const round = (n) => Number(n.toFixed(2));

// previous is what was remembered for this task, or undefined on the first run.
// Returns the reasons to alert (maybe none) and what to remember next.
export function evaluate(task, result, previous) {
  if (!USABLE.includes(result.status)) return { reasons: [], next: previous };
  return task.kind === "text" ? words(task, result, previous) : numbers(task, result, previous);
}

function numbers(task, result, previous) {
  const value = Number(result.value);
  if (!Number.isFinite(value)) return { reasons: [], next: previous };
  const unit = result.unit ?? "";
  const reasons = [];
  let direction;
  // The baseline only moves when an alert is raised, so slow drift adds up.
  let base = previous?.base;
  if (task.alertChangePct !== undefined && base !== undefined && base !== 0) {
    const pct = ((value - base) / Math.abs(base)) * 100;
    if (Math.abs(pct) >= task.alertChangePct) {
      reasons.push(`moved ${pct > 0 ? "+" : ""}${round(pct)}%, from ${base} to ${value} ${unit}`.trim());
      base = value;
      direction = pct > 0 ? "up" : "down";
    }
  }
  const above = task.alertAbove !== undefined && value > task.alertAbove;
  const below = task.alertBelow !== undefined && value < task.alertBelow;
  if (above && !previous?.above) reasons.push(`is above ${task.alertAbove}: ${value} ${unit}`.trim());
  if (below && !previous?.below) reasons.push(`is below ${task.alertBelow}: ${value} ${unit}`.trim());
  return { reasons, direction, next: { base: base ?? value, above, below } };
}

function words(task, result, previous) {
  if (!task.alertWords?.length) return { reasons: [], next: previous };
  const text = String(result.value ?? "").toLowerCase();
  const found = task.alertWords.filter((w) => {
    const escaped = w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(text);
  });
  const fresh = found.filter((w) => !previous?.words?.includes(w));
  // A word match is a prompt to read the answer, not a finding.
  const reasons = fresh.length ? [`answer now mentions: ${fresh.join(", ")}`] : [];
  return { reasons, next: { words: found } };
}
