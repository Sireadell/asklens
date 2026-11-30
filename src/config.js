// Configuration, read once at startup.
//
// Asks are paid with an Anjoman API key when TELEGRAPH_API_KEY is set: the
// Anjoman account pays from its own test balance. Without it, the older x402
// route on the Engine base URL is used, where every call is signed by
// EVM_PRIVATE_KEY. That is a TESTNET key holding testnet USDC on Base Sepolia.
// Never put a mainnet key with real funds here.
// Loaded by explicit path, not "dotenv/config", because that resolves .env
// against process.cwd() — which is wrong when this file is imported by a
// process launched from elsewhere (e.g. the MCP server, started by an editor
// with its own working directory).
import dotenv from "dotenv";
dotenv.config({ path: new URL("../.env", import.meta.url) });

function int(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function enabled(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

export const config = {
  port: int(process.env.PORT, 3000),
  engineBaseUrl: (process.env.TELEGRAPH_ENGINE_URL ?? "https://devnode.telegraphprotocol.com/engine").replace(/\/$/, ""),
  apiKey: process.env.TELEGRAPH_API_KEY?.trim() ?? "",
  backendUrl: (process.env.TELEGRAPH_API_URL ?? "https://backend.telegraphprotocol.com").replace(/\/$/, ""),
  paymentsFile: process.env.PAYMENTS_FILE ?? "data/payments.jsonl",
  // Used only to tell a contract address from a wallet address (eth_getCode).
  // A free public endpoint is enough for that single read; no key needed.
  rpcUrls: {
    eth: process.env.RPC_URL_ETH ?? "https://ethereum-rpc.publicnode.com",
    base: process.env.RPC_URL_BASE ?? "https://base-rpc.publicnode.com",
  },
  discoveryUrl: process.env.TELEGRAPH_DISCOVERY_URL ?? "https://devnode.telegraphprotocol.com/miner-dispatcher/integrations",
  sentinelDirectUrl: (process.env.SENTINEL_DIRECT_URL ?? "https://telegraph-sentinel-40vp.onrender.com").replace(/\/$/, ""),
  askTimeoutMs: int(process.env.ASK_TIMEOUT_MS, 90000),
  snapAskTimeoutMs: Math.min(int(process.env.SNAP_ASK_TIMEOUT_MS, 12_000), 12_000),
  snapPublicDemoEnabled: enabled(process.env.SNAP_PUBLIC_DEMO_ENABLED),
  privateKey: process.env.EVM_PRIVATE_KEY?.trim() ?? "",
  statsFile: process.env.STATS_FILE ?? "data/stats.json",
  askLogFile: process.env.ASK_LOG_FILE ?? "data/asks.jsonl",
  compareFile: process.env.COMPARE_FILE ?? "data/comparisons.jsonl",
  snapUsageFile: process.env.SNAP_USAGE_FILE ?? "data/snap-usage.json",
  snapRateLimit: int(process.env.SNAP_RATE_LIMIT, 5),
  snapRateWindowMs: int(process.env.SNAP_RATE_WINDOW_MS, 10 * 60 * 1000),
  snapDailyPaidLimit: int(process.env.SNAP_DAILY_PAID_LIMIT, 100),
  clipguardUsageFile: process.env.CLIPGUARD_USAGE_FILE ?? "data/clipguard-usage.json",
  clipguardRateLimit: int(process.env.CLIPGUARD_RATE_LIMIT, 10),
  clipguardRateWindowMs: int(process.env.CLIPGUARD_RATE_WINDOW_MS, 10 * 60 * 1000),
  clipguardDailyPaidLimit: int(process.env.CLIPGUARD_DAILY_PAID_LIMIT, 60),
  // Our own miners, used for the "second opinion" panel and for labelling
  // answers that came from a miner this project also operates.
  ownMiners: {
    txlens: { id: "9002", name: "TxLens" },
    sentinel: { id: "94217603", name: "Telegraph Sentinel" },
  },
};
