// Draws the spend board. Every reported string goes in as text, never as HTML.
const CHECKS = {
  verified: "Verified",
  waiting: "Unverified: waiting for Telegraph's block",
  not_found: "Unverified: receipt not found",
  amount_mismatch: "Unverified: amount differs",
  intent_mismatch: "Unverified: intent differs",
  miner_mismatch: "Unverified: miner differs",
  reported_late: "Unverified: reported after the receipt was public",
  not_paid: "Unverified: not a paid purchase",
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null));
  return node;
}

function money(usd) {
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

function when(iso) {
  const d = new Date(iso);
  const text = d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return el("time", { datetime: iso }, `${text} UTC`);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// Lets a long intent name wrap after an underscore.
const wrappable = (name) => name.split(/(?<=_)/).flatMap((part) => [part, el("wbr")]);
const group = (label) => el("span", { class: `group ${label}` }, label);

function table(caption, headings, rows) {
  return el("table", {},
    el("caption", {}, caption),
    el("thead", {}, el("tr", {}, ...headings.map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, ...rows.map((cells) =>
      el("tr", {}, ...cells.map((c, i) => el("td", { "data-label": headings[i] }, el("div", {}, ...[c].flat())))))),
  );
}

function renderTotal(id, title, t) {
  document.getElementById(id).replaceChildren(
    el("h2", {}, title),
    el("p", { class: "figure" }, money(t.verified_usd)),
    el("p", { class: "sub" }, `verified spend, ${plural(t.verified_purchases, "purchase")} from ${plural(t.installs, "install")}`),
    el("p", { class: "sub" }, `${plural(t.unverified_purchases, "unverified purchase")}, not counted`),
  );
}

function render(data) {
  const state = document.getElementById("state");
  const board = document.getElementById("board");
  if (data.reports === 0) {
    state.textContent = "No purchases yet.";
    state.hidden = false;
    board.hidden = true;
    return;
  }
  state.hidden = true;
  board.hidden = false;

  renderTotal("total-outside", "Outside installs", data.totals.outside);
  renderTotal("total-ours", "Our installs", data.totals.ours);

  document.getElementById("installs").replaceChildren(table(
    "Installs ranked by verified spend",
    ["Rank", "Install", "Group", "Verified spend", "Verified", "Unverified", "Last purchase"],
    data.installs.map((i) => [
      i.rank === null ? "Not ranked" : String(i.rank),
      el("code", {}, i.install_id),
      group(i.label),
      el("strong", {}, money(i.verified_usd)),
      String(i.verified_purchases),
      String(i.unverified_purchases),
      when(i.last_bought_at),
    ]),
  ));

  document.getElementById("recent").replaceChildren(table(
    "Recent purchases, newest first",
    ["Bought", "Install", "Group", "Task", "Intent and miner", "Amount", "Check"],
    data.recent.map((r) => [
      when(r.bought_at),
      el("code", {}, r.install_id),
      group(r.label),
      el("span", { class: "task", dir: "auto" }, r.task),
      [el("span", { class: "intent" }, ...wrappable(r.intent)), el("span", { class: "minor", dir: "auto" }, r.miner)],
      money(r.amount_usd),
      [
        el("span", { class: r.verified ? "check yes" : "check" }, CHECKS[r.check] ?? "Unverified"),
        el("span", { class: "minor", title: r.receipt_hash },
          `Receipt ${r.receipt_hash.slice(0, 10)}${r.epoch === null ? "" : ", "}`,
          r.epoch === null ? null : el("a", {
            href: `https://devnode.telegraphprotocol.com/v1/blocks/${Number(r.epoch)}/deliveries/${encodeURIComponent(r.receipt_hash)}`,
            rel: "noopener",
          }, `block ${Number(r.epoch)}`)),
      ],
    ]),
  ));
}

let loaded = false;

async function load() {
  try {
    const res = await fetch("/api/spend");
    if (!res.ok) throw new Error(String(res.status));
    render(await res.json());
    loaded = true;
  } catch {
    // After a good load, keep showing it rather than blanking the board.
    if (loaded) return;
    const state = document.getElementById("state");
    state.textContent = "Could not load purchases. Trying again shortly.";
    state.hidden = false;
  }
}

load();
setInterval(load, 60_000);
