# Telegraph buying tasks

<!--
Edit the limits and tasks below. Amounts are US dollars per day (UTC).

A purchase starts only when both limits have room for the most it could cost:
$0.26 for a routed request (usually billed far less), or the miner's price for
a second answer. So each task budget must be at least 0.26, and a budget of
0.60 stops after about $0.34 of real spend. A request that times out keeps its
full $0.26 counted for the rest of the day, because its cost is unknown.

Each task: name, interval (30m, 2h, 1d), intent, daily_budget_usd, then
  CRYPTO_PRICE        symbol, optional min, max, tolerance_pct (default 1)
  WEATHER_CHECK       city,   optional min, max, tolerance_c (default 2)
  WEB_SEARCH          question
  QUESTION_ANSWERING  question
Task names are sent to the spend board if you turn it on, so keep personal
details out of them.
-->

daily_cap_usd: 1.00

tasks:

- name: btc-price
  interval: 1h
  intent: CRYPTO_PRICE
  daily_budget_usd: 0.60
  symbol: BTC
  min: 1000
  max: 1000000
  prompt: "Run `node buy.mjs run --task btc-price` from the asklens-buyer skill and report only warnings."

- name: london-weather
  interval: 3h
  intent: WEATHER_CHECK
  daily_budget_usd: 0.40
  city: London
  prompt: "Run `node buy.mjs run --task london-weather` from the asklens-buyer skill and report only warnings."

- name: ai-agent-news
  interval: 6h
  intent: WEB_SEARCH
  daily_budget_usd: 0.35
  question: "What are the latest news items about AI agents?"
  prompt: "Run `node buy.mjs run --task ai-agent-news` from the asklens-buyer skill and report only warnings."

- name: node-release
  interval: 12h
  intent: QUESTION_ANSWERING
  daily_budget_usd: 0.30
  question: "What is the latest long term support release of Node.js?"
  prompt: "Run `node buy.mjs run --task node-release` from the asklens-buyer skill and report only warnings."
