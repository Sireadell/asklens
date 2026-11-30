// HTTP handlers for the spend board, plus its own settings and rate limit.
import express from "express";
import { createTelegraphRecord } from "./spend-record.js";
import { createSpendBoard, SpendError, validateReport } from "./spend.js";

const list = (value) => String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function spendSettings(env = process.env) {
  const limit = Number(env.SPEND_RATE_LIMIT);
  return {
    file: env.SPEND_FILE || "data/spend.json",
    nodeUrl: env.TELEGRAPH_NODE_URL || "https://devnode.telegraphprotocol.com",
    ourInstallIds: list(env.SPEND_OUR_INSTALL_IDS),
    ourWallets: list(env.SPEND_OUR_WALLETS),
    rateLimit: Number.isInteger(limit) && limit > 0 ? limit : 60,
    rateWindowMs: 10 * 60 * 1000,
  };
}

export function createRateLimit({ limit, windowMs, now = Date.now }) {
  const seen = new Map();
  return (client) => {
    const t = now();
    if (seen.size > 10_000) {
      for (const [k, v] of seen) if (t >= v.resetAt) seen.delete(k);
    }
    let entry = seen.get(client);
    if (!entry || t >= entry.resetAt) {
      entry = { count: 0, resetAt: t + windowMs };
      seen.set(client, entry);
    }
    entry.count++;
    return entry.count <= limit ? 0 : Math.ceil((entry.resetAt - t) / 1000);
  };
}

export function createSpendRouter({ board, rateLimit }) {
  const router = express.Router();

  router.post("/", (req, res) => {
    const wait = rateLimit(req.ip);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({ error: "RATE_LIMITED", message: "Too many reports. Try again shortly." });
    }
    if (!req.is("application/json")) {
      return res.status(415).json({ error: "JSON_REQUIRED", message: "Send the report as application/json." });
    }
    const { value, fields } = validateReport(req.body);
    if (fields) {
      return res.status(400).json({ error: "INVALID_REPORT", message: "Some fields were not accepted.", fields });
    }
    try {
      const row = board.add(value);
      board.sweep();
      return res.status(201).json({ ok: true, row: board.describe(row) });
    } catch (err) {
      if (err instanceof SpendError) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error("[spend] unexpected error:", err);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Something went wrong on our side." });
    }
  });

  router.get("/", async (_req, res) => {
    // Never keep the page waiting on Telegraph. A slow check finishes behind.
    let timer;
    await Promise.race([board.sweep(), new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
    clearTimeout(timer);
    res.set("Cache-Control", "no-store");
    res.json(board.view());
  });

  return router;
}

// A body that is not valid JSON, or too large, is refused by the app's JSON
// reader before any route runs, so this has to sit on the app itself.
function refuseBadBody(err, _req, res, next) {
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: "REPORT_TOO_LARGE", message: "The report is too large." });
  }
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: "INVALID_JSON", message: "The report was not valid JSON." });
  }
  return next(err);
}

export function mountSpendApi(app, options) {
  app.use("/api/spend", createSpendRouter(options), refuseBadBody);
}

// The one call server.js needs.
export function mountSpendBoard(app, { ourWallets = [], settings = spendSettings() } = {}) {
  const board = createSpendBoard({
    file: settings.file,
    record: createTelegraphRecord({ nodeUrl: settings.nodeUrl }),
    ourInstallIds: settings.ourInstallIds,
    ourWallets: [...settings.ourWallets, ...ourWallets.filter(Boolean)],
  });
  mountSpendApi(app, {
    board,
    rateLimit: createRateLimit({ limit: settings.rateLimit, windowMs: settings.rateWindowMs }),
  });
  board.sweep();
  setInterval(() => board.sweep(), 5 * 60 * 1000).unref();
  return board;
}
