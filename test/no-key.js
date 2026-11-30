// Imported first by tests that exercise the x402 fallback, so a key in the
// environment or in .env cannot switch them to the key route.
process.env.TELEGRAPH_API_KEY = "";
