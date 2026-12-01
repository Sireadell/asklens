# AskLens

> **Live safety checks where you act.**

Live safety checks for the copied link, copied wallet address, or AI answer
you're about to trust. AskLens brings live Telegraph intelligence to those
moments without making you leave the workflow you are in.

It also works for agents that keep watch on their own. **AskLens Buyer** is an
OpenClaw skill that buys fresh Telegraph answers on a schedule, inside a daily
budget, checks them, and raises an alert when something changes enough to
matter.

## AskLens Buyer: an OpenClaw agent that keeps watch

Telegraph's use case #21 asks for an agent that keeps doing a useful job, buys
intelligence within a budget, checks what it bought, and speaks up when it
finds something significant. AskLens Buyer is built for exactly that, and it
lives in the [`openclaw-skill`](openclaw-skill) folder.

Here is how the investment watch it ships with behaves:

1. Every 30 minutes an OpenClaw job buys the Bitcoin price from Telegraph.
2. The answer is checked. It has to be a readable number, in a sensible range,
   from a real miner. If it is not, the skill buys a second answer from a
   different miner run from a different wallet, and the two have to agree
   within 1%. If they don't, the agent is told there is no usable price.
3. If the price has moved 3% since the last alert, the job prints an `ALERT`
   line and straight away buys a news search asking what explains the move.
   The question starts with what moved: the coin, the size of the move, and
   the old and new price.
4. The search answer is checked too. It is marked doubtful, "do not report as
   a finding", if it says it found nothing, never mentions Bitcoin or BTC, only
   describes a move in the opposite direction, or gives no ordinary web page
   about Bitcoin as a source. Links meant for programs, such as `/api/`
   addresses, don't count as sources. If the search fails or its answer is not
   accepted, the skill asks one other miner by name, within the same budget.
5. Every purchase has to fit two limits: a daily cap for the whole skill and a
   daily budget for each task. The money is set aside before the request goes
   out, so two jobs firing at once can't both spend the same room.
6. Each paid answer is written down with the miner, the price and the
   Telegraph receipt hash.

A second task in the same watch searches every 6 hours for exchange hacks,
withdrawal halts or insolvency, and alerts when the answer starts mentioning
one of those words.

Nothing is traded. The skill buys information and reports it. The scheduled
jobs run the script directly, so routine buying uses no AI model calls; the
agent only reads the results when someone asks.

### What ran live on 30 November 2026

Setup: OpenClaw 2026.11.12, Node 24, an Anjoman key with a test balance.
Telegraph runs its payments on test networks, so no real money moved.

To see an alert within minutes instead of waiting for a real 3% move, I used
faster test settings: the price job ran **every 2 minutes** and the alert
threshold was **0.02%**. The watch in the repository uses 30 minutes and 3%.

| What happened | Result |
|---|---|
| Installed with `openclaw skills install ./openclaw-skill --as asklens-buyer` | OpenClaw showed the skill as Ready |
| Scheduled jobs bought the Bitcoin price three times | $0.01 each, every answer passed its checks first time |
| On the third buy the price had fallen 0.09% | The alert fired and the follow-up search started by itself |
| That follow-up search | Timed out. Telegraph returned an error (504) and no answer came back |
| The same search, run by hand a few minutes later | Answered, $0.02 |
| Later scheduled buys | Refused by the daily cap, nothing bought |

Total spend across the whole test was at most $0.11 of test balance.

Receipts Telegraph returned for the paid answers:

| Purchase | Receipt hash |
|---|---|
| Bitcoin price, scheduled | `0x615720485386f3d2830b7a5352044aade07d073cba26711241782f718eb6b302` |
| Bitcoin price, scheduled | `0xba4b82e8be6b4829d8ce29104645ed62cbbe269fa81270852dc7bca49a77c2c5` |
| Bitcoin price, scheduled, the one that raised the alert | `0x50e006c265e0f54bd1ef4f073cb2311406e0f76bf54bc2f8168ff2c839c0bd5a` |
| News search, run by hand | `0xbc40e27b87ed3be2ceff24712fb8351696388aeea9810376044c34856c46fe02` |

In this first run the alert and the automatic start of the search worked, but
the follow-up itself timed out. An earlier scheduled search timed out the same
way.

### Later runs the same day

Both used the same test settings (every 2 minutes, 0.02%).

| Run | What happened | Receipts |
|---|---|---|
| Inside OpenClaw 2026.11.12 | A price alert fired and the automatic follow-up search was answered, $0.02. Its source links turned out to have nothing to do with the question. That is why the source checks were added; the link check was written after this run | `0x68896b058ab8b27c5d5827c213de76f28c43fb0a5c14b2d6e055b99eaaca1085` |
| The skill run directly with Node, not inside OpenClaw | A -0.03% alert fired. The first search answer was off the subject and was not accepted, so a second miner was asked and its answer was accepted, $0.01 each | `0x4cb410b578b90041f5ad4c644945a138eeb456a137f64be57e074cfc811fbe43`, `0xd728e3123b530f1d64c8b412e269655b818342489d3b47257cf41cace6647d0c` |
| Node again on 1 December, clean data folder | Price $61,271.90, then $61,230.19. A -0.07% alert fired. Both search miners' answers were off the subject and were refused, so the agent was told "doubtful, do not report as a finding". The 6-hourly exchange search came back with sources dated weeks earlier, and the answer now carries a warning saying so. About $0.07 in all | `0x02cb2ce0a253ca7d239d8e8dab23c866358bb83cb82fc6119643635cd7a58664`, `0x3a0ca9f6f9b93c155c4a30b274203a08687254048c71c514ebcf13fb2d8f2991`, `0x55a7c0a6e7d6fff55e86c20f140d5eceee84de3f25fcb8ee1b4079ddd8b62b53`, `0xb31c0417e560da0289087759af46fd98ae05d8977b6ac8aac71d0717648a2837`, `0x2ce7521d00c80342d049e2dbcd2e4b6040c1411e95e16fa6f0c5994ff163deb8` |

The accepted answer in the Node run said no news explained the move, and its
sources included an older prediction article and general pages. The rule that
marks a "found nothing" answer as doubtful was added after that run and has
only been checked by tests, not seen live.

### Try it

No key and no spending: the skill's tests run against a fake network.

```bash
cd openclaw-skill
node --test test/*.test.mjs
```

With an Anjoman API key in `TELEGRAPH_API_KEY` (from
[anjoman.ai](https://anjoman.ai/dashboard/api-keys)), from a copy of this
repository:

```bash
openclaw skills install ./openclaw-skill --as asklens-buyer
cd openclaw-skill
node scripts/buy.mjs init --watch   # writes the investment watch to ~/.openclaw/asklens-buyer
node scripts/buy.mjs run --due      # buys once for each scheduled task
node scripts/buy.mjs latest         # what was bought, checked, and from whom
node scripts/buy.mjs status         # spend today against the cap and each budget
node scripts/buy.mjs schedule       # prints the OpenClaw job commands to run
```

`run --due` buys the price and the exchange-incidents search. The first price
sets the starting point, so an alert needs a later run. Each request can hold
up to $0.26 while it runs; in the live runs the paid answers were billed $0.01
and $0.02. [`openclaw-skill/SKILL.md`](openclaw-skill/SKILL.md) has the full
setup, the alert rules and every limit.

### Spend board

The skill can report each paid call to a public spend board. It is off unless
you set `BOARD_URL`. A report holds a random install ID, the task name, the
intent, the miner, the amount, the receipt hash and the time. Questions,
answers and the key are never sent.

The board only counts a purchase once Telegraph's public record of paid calls
confirms the receipt, the amount and the intent, and only if the report arrived
before Telegraph published that record. My own test runs are marked **ours**
and counted apart from everyone else.

The board is live at
[asklens-zoox.onrender.com/spend.html](https://asklens-zoox.onrender.com/spend.html).
It does not yet keep its rows permanently, and it held no reports when it first
went up.

### What is not done yet

- **The search checks cannot tell whether an answer is true.** They catch an
  answer that says it found nothing, is off the subject, runs against the
  move, or has no web page about the subject. When a question asks about
  "the last 24 hours" and every source link carries a date weeks old, the
  result is marked with a warning. Beyond that they cannot tell whether a
  source is recent or really supports the answer.
- **Alerts have not reached a chat yet.** OpenClaw can send a job's output to
  a chat, but only once a chat channel is set up. None was connected in the
  test, so alerts were seen in OpenClaw's run history.
- **A second price answer has not been accepted live.** One was bought 8
  times in an early run, after a bug of mine rejected good first answers. None
  was usable, so no price was reported. The bug is fixed. A second search
  answer was accepted once, in a Node run.
- **Search answers are not cross-checked.** One accepted answer is used; two
  answers are never compared with each other.
- **Word alerts can't read negation.** "No exchange was hacked" still matches
  "hacked". The skill tells the agent a word match is a reason to read the
  answer, not proof.
- **One timeout holds $0.26 for the rest of the day.** If billing is unknown
  the full hold stays counted, so with a cap near $0.50 a single timeout stops
  all buying until the next UTC day.
- **A refused purchase shows as a failed job in OpenClaw**, because the script
  exits with code 3 when a limit says no.
- **Only tested with OpenClaw's automation jobs and by running the script
  directly with Node.** Not tried on Hermes or on
  OpenClaw's older heartbeat tasks. Not listed on ClawHub, and nobody outside
  has used it yet.
- **Testnet only**, like all Telegraph payments today.

## Watch AskLens work

- [ClipGuard on Windows: copy a link and receive a live Telegraph safety result](https://x.com/Sireadell/status/2097041436650676576?s=20)
- [AskLens MCP: bring live Telegraph intelligence into Claude and ChatGPT](https://x.com/Sireadell/status/2096357846019346633?s=20)

| Start here | Link |
|---|---|
| ClipGuard 1.2.7 for Windows | [Download the current installer](https://github.com/Sireadell/asklens/releases/tag/v1.2.7-clipguard) |
| ClipGuard for Windows | [See how it works](https://asklens-zoox.onrender.com/pc.html) |
| Wallet safety in MetaMask | [Open the Snap guide](https://asklens-zoox.onrender.com/metamask.html) |
| Use from Claude or Cursor | [Open the MCP setup guide](https://asklens-zoox.onrender.com/connect.html) |
| Keep watch from OpenClaw | [AskLens Buyer skill](openclaw-skill/SKILL.md) |
| Source code | [github.com/Sireadell/asklens](https://github.com/Sireadell/asklens) |
| Hackathon | Entered in Telegraph Season I, Track 3 Applications. The AskLens Buyer add-on is being entered in Season II, use case #21 (apps and agents) |

**AskLens is not another search website.** It puts live Telegraph intelligence
in the clipboard, wallet, AI tools and agents where decisions about trust
already happen.

## The dangerous moment is the copy

Copying an address is often the last pause before money moves. Clipboard
hijacking can replace a copied address, and address-poisoning scams use a
lookalike address to tempt someone into copying the wrong one. A copied link
has the same problem: by the time a person thinks to check it, they may already
have opened it.

ClipGuard can check a complete web link or `0x` wallet address in two ways:
the user can paste it into the app manually, or they can turn on automatic
clipboard checks.

### Background protection

ClipGuard starts with Windows and runs quietly in the system tray. Closing the
status window does not stop it. On first open, the user chooses whether AskLens
may watch exact copied links and wallet addresses, or whether it should only
check items pasted into the app manually.

The status window now has three tabs: Check, Activity, and Settings. Check lets
the user paste a link or address manually. Settings lets the user turn clipboard
checks on or off at any time. Activity keeps recent results and evidence
receipts on the PC. Rapid repeated rechecks are collapsed so one copied item
cannot trigger several paid checks at the same time.

Every completed check stays in the local activity view with its time, miner
names, and any returned Telegraph proof reference. A failed check stays there
too, so the person can use **Check again** rather than losing the result.

If a different wallet address is copied shortly after another one, ClipGuard
warns the person to verify the recipient before sending. It does not claim the
computer has malware. It checks the final copied address through Telegraph.

In an idle Windows Task Manager check on September 9, 2026, the three ClipGuard
background processes used 9.6 MB combined. That is an observed test result, not
a guaranteed amount for every computer.

## One copied link, routed by Telegraph

For a copied web link, ClipGuard now asks Telegraph's automatic router to pick
the URL safety miner. AskLens saves which miner answered, the intent Telegraph
chose, and any returned proof reference. If the router does not choose
`URL_SCAN`, or the answer is unclear, ClipGuard shows caution rather than a
confident safe label.

## The right check for a copied address

A copied `0x` address gets checked one of two ways, chosen automatically. A
wallet address and a token contract address are the same text shape, so
ClipGuard asks the chain itself which one it is (a free, instant
`eth_getCode` read, not a Telegraph call) before deciding what to do with it:

- **Wallet** gets a live Telegraph fraud check for sanctions, scam clusters,
  and funding patterns.
- **Token contract** gets a different question: is there a real, distributed
  token here, or a shell nobody holds. ClipGuard combines a live holder-count
  check with a fraud signal into one SAFE / CAUTION / DANGEROUS verdict. Zero
  holders is treated as dangerous outright, a healthy holder count with a
  clean fraud signal is safe, and anything thin or partially unreadable is
  caution rather than a false safe.

Only an item that is exactly a web link or `0x` address is sent for checking.
Other copied text is ignored and never sent anywhere. If clipboard checks are
off, AskLens does not read the clipboard for checks, and the manual box remains
available.

## Why some checks go straight to a miner, and some let Telegraph choose

Telegraph can pick the miner for you. You describe what you need and its router
sends the request to whichever miner currently ranks best for that job. That is
the network working as intended, and it is what I want to use wherever I can.

The copied-link check now uses it. Wallet and token safety still do not, and
the reason is measured rather than preferred. On 2026-09-04 I sent ten wallet-fraud requests through Telegraph's
automatic routing and all ten failed before a miner was chosen. The same ten
addresses, asked of Telegraph Sentinel by ID, returned ten answers. A day
earlier, when routing did complete, fraud questions reached a documentation
miner and a prompt-injection detector, neither of which can assess a wallet.

So the rule is simple. A signal the safety verdict rests on goes to a miner I
know answers it. A signal that adds context around that verdict goes through
Telegraph's router.

| Signal | How it is called | Why |
|---|---|---|
| Copied link safety | Telegraph's router (`URL_SCAN`) | The router can choose the currently preferred URL safety miner, and AskLens can watch whether results improve. |
| Fraud check, wallet and token | Direct to Telegraph Sentinel | Automatic routing returned nothing on all ten of my test requests. This is the signal a dangerous verdict rests on. |
| Holder count | Direct to TxLens | The same category of risk. I did not move a safety-critical signal onto a path I had not proven. |
| Token price | Telegraph's router (`CRYPTO_PRICE`) | Context only, never changes the verdict, so the router's own reliability is an acceptable risk here. |

I also looked at another signal a token check could use, and it did not make
it in.

**Total value locked, dropped.** I asked the router for USDC's TVL by contract
address on 2026-09-08. It answered with confidence 1 and no visible error, and
the number it returned was Ethereum's TVL, labelled `token_symbol: "ETH"`, not
USDC's. A router that fails is a nuisance. A router that answers the wrong
question with full confidence is worse, since it looks exactly like a correct
answer. I am not shipping a signal that can do that.

**The router itself, retested same-day.** On 2026-09-08 I ran the price and
TVL calls above seven times through automatic routing. Two succeeded quickly.
Five failed, four of them timing out at 61 to 62 seconds before returning
HTTP 504. That is the real number worth knowing if you are building on
Telegraph: a path that can take over a minute to fail cannot sit anywhere on
a product that has to answer before someone finishes pasting, no matter how
good the eventual answer is. This is why the new price signal above is capped
at 6 seconds client-side and simply omitted if it does not make it back in
time, rather than left to run its full course.

The fix I would suggest is to let a request declare the evidence it needs, such
as a sanctions lookup or a funding-pattern check, so the router can drop miners
that cannot provide it before ranking the rest. Competition stays exactly as it
is, and a wallet investigation stops landing on a miner that reads text for
prompt injection or one whose endpoint no longer exists.

## Telegraph team feedback

Before shipping ClipGuard, I asked the Telegraph team how a multi-miner URL
safety check should use the network. Their guidance was to keep miner selection
organic, rather than hardcoding a script to keep calling the same miners. The
screenshots below are the original conversation.

![Telegraph team feedback on ClipGuard, part one](evidence/telegraph-team-confirmation-1.png)

![Telegraph team feedback on ClipGuard, part two](evidence/telegraph-team-confirmation-2.png)

## Four places, one intelligence layer

| Where you are | What AskLens does |
|---|---|
| Windows clipboard | ClipGuard checks a copied link or wallet address. |
| Claude, Cursor, or another MCP tool | AskLens brings live, source-backed information into the answer. |
| MetaMask | The AskLens Snap shows a live wallet-risk warning before approval. |
| An OpenClaw agent | AskLens Buyer buys checked answers on a schedule, within a budget, and raises an alert. |

The person still decides what to do. AskLens supplies the live signal and its
reason.

## What a reviewer can verify

- ClipGuard routes a link safety question through Telegraph's automatic router.
- ClipGuard tells a copied `0x` wallet address from a token contract address
  with a direct on-chain read, then sends it to Telegraph for the matching
  check: a fraud request for a wallet, or a holder-count and fraud check for
  a contract.
- AskLens ships a Windows client, MetaMask Snap, MCP setup flow and an
  OpenClaw skill.
- AskLens MCP has a simple `check_this` action for a link, wallet address, or
  transaction hash. The specialist link, wallet, and token-contract actions
  remain available when an AI needs a specific check.
- AskLens Buyer's seven receipt hashes from the 30 November live runs are
  listed above. They have not yet been matched against Telegraph's public
  record of paid calls.
- The builder of AskLens also runs two Telegraph miners, TxLens (ID 9002) and
  Telegraph Sentinel (ID 94217603). ClipGuard calls them by ID for wallet and
  token checks, as explained above. AskLens Buyer's code does not name,
  prefer or exclude either of them: Telegraph's router picks the first miner,
  and a second answer goes to the best-ranked eligible miner on Telegraph's
  public list, which could be one of these two like any other.
- The app's 157 tests pass with `npm test`, and the skill's 78 tests pass
  with `node --test test/*.test.mjs` in `openclaw-skill`.

## Run it locally

AskLens needs Node.js 20 or later. To run the tests on Windows, use Node.js 22
or later.

```bash
npm ci
cp .env.example .env
# Add your Anjoman key to .env as TELEGRAPH_API_KEY
npm start
```

On Windows PowerShell, use `Copy-Item .env.example .env` instead of `cp`.

Run the app's tests with:

```bash
npm test
```

Run the OpenClaw skill's tests (no key needed, nothing is bought) with:

```bash
cd openclaw-skill
node --test test/*.test.mjs
```

To run ClipGuard from source:

```bash
cd clipguard-client
npm install
npm run watch
```

## Current focus

For ClipGuard, the Snap and the MCP, the priority is clear results, complete
supporting proof, fast rechecks, and honest caution whenever Telegraph does not
return enough evidence to call something safe.

For AskLens Buyer, the next step is alerts delivered to a chat.

## Network

AskLens pays for Telegraph answers with an Anjoman API key
(`TELEGRAPH_API_KEY`) from a test balance, and keeps each paid miner, amount
and receipt hash. Without a key it falls back to x402 payments in Base Sepolia
testnet USDC. It does not move real money.

AskLens Buyer pays only with an Anjoman key, from the same kind of test
balance.

## Honest limits

- **AskLens informs decisions.** It does not block a browser, wallet, or AI
  action on its own.
- **Telegraph is the intelligence layer.** AskLens presents the live result
  returned by Telegraph, together with the supporting reason. It does not add
  certainty beyond the network response.
- **The Windows prototype is not code-signed yet.** Windows may warn about it,
  and Smart App Control can block it.

## License

[MIT](LICENSE)
