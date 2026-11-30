# Investment watch

<!--
Watches a price. When it moves enough, the skill prints an ALERT line and buys
a search for the reason, within the limits below. Nothing is traded. To get
alerts in a chat, set up a chat channel for the OpenClaw job; otherwise they
stay in the job's run history.

The first price sets the starting point. A request that times out keeps its
full $0.26 counted for the rest of the UTC day.

Alert rules:
  prices and temperatures   alert_change_pct, alert_above, alert_below
  search and questions      alert_words (comma separated)
then: names the task to buy when a rule fires. Its question starts with what
moved. only_on_alert: yes keeps that task off the schedule. A word match means
"read this answer", not that anything is confirmed.

Search checks:
  must_mention       an answer that mentions none of these words is doubtful
  require_source     yes: an answer with no ordinary web page about the
                     subject is doubtful
An answer that says it found nothing is doubtful too, and so is a follow-up
that only describes the opposite direction to the move. If an answer is not accepted, one other
miner is asked, within the same limits. These checks cannot tell whether an
answer is true or whether a source really supports it.
-->

daily_cap_usd: 1.50

tasks:

- name: btc-watch
  interval: 30m
  intent: CRYPTO_PRICE
  daily_budget_usd: 0.80
  symbol: BTC
  min: 1000
  max: 1000000
  alert_change_pct: 3
  then: btc-reason

- name: btc-reason
  interval: 1h
  intent: WEB_SEARCH
  daily_budget_usd: 0.35
  only_on_alert: yes
  must_mention: bitcoin, btc
  require_source: yes
  question: "What news in the last 24 hours explains the latest Bitcoin price move?"

- name: exchange-incidents
  interval: 6h
  intent: WEB_SEARCH
  daily_budget_usd: 0.35
  question: "Have any major crypto exchanges reported a hack, withdrawal halt or insolvency in the last 24 hours?"
  alert_words: hacked, halted, suspended, insolvency, exploit
