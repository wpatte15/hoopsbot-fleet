# hoopsbot-fleet

An autonomous [Puppeteer](https://pptr.dev/) fleet that plays the
[HoopsMatic 73-9 Game](https://hoopsmatic.com/73-9-game) around the clock,
hunting for a drafted squad whose simulated season **beats the 2015-16
Warriors' 73-9**.

The game: a wheel deals you random NBA team-seasons, you sign one player from
each under a $100M cap, and the site simulates an 82-game season for your five.
Most draws are hopeless. A jackpot draw — five elite-value cards landing in one
game — is a rare event. This project turns that rarity into a volume problem:
**~150-200 draws evaluated per second**, around **13 million per day** on a
midrange desktop.

Running this setup from scratch, it tied the Warriors (**73-9**, RTG 106.7)
within its first 24 hours.

## Quickstart

```
npm install          # one-time: also downloads Puppeteer's Chromium
node smoke.js        # optional 30s self-test: verifies the bot can play
node run.js 24       # 24 headless tabs hunting; Ctrl-C to stop
```

Windows: double-click `start.bat` (pass a tab count: `start.bat 24`) and
`stop.bat` to pause. Nothing is lost by stopping — every find is already on
disk, and each draw is an independent roll.

Watch it work:

```
fleet: 24/24 up  games=51  skips=1503754  errs=0  rate=156.5/s  best=73-9/106.7rtg  record=73w
```

- `skips` climbing with `games` near 0 is **correct** — the gate abandons any
  draw that can't reach jackpot pace before paying for the slow season sim.
- `best-lineups.md` — auto-updated top-10 completed lineups with share URLs.
- `records.log` — permanent log of every new record, with the share URL (open
  it in any browser: that page *is* the proof).
- A season at 70+ wins also saves a full-page screenshot (`snap_*.png`).

## How it works

**`run.js`** launches one Chromium with background-throttling disabled, opens N
tabs on the game, and injects `bot.js` into each. A monitor loop polls every
tab, revives crashes, logs records, maintains the leaderboard file, and
**recycles the oldest tab every cycle** — long-lived tabs slowly rot (renderer
garbage from thousands of game cycles measurably decays throughput from ~190
to ~20 draws/s over 10 hours), so every tab lives at most ~45 minutes.

**`bot.js`** (injected per tab) does the actual playing:

- **Speed.** The wheel spin is paced by a 2.7s CSS transition whose finish
  handler also accepts a `transitionend` event — the bot dispatches one
  synthetically and the spin ends instantly. Queued auto-spin timers are
  skipped by calling the game's own `spin()` directly, and `setTimeout` is
  clamped to 50ms. Net effect: ~25x more draws per tab than real-time play.
- **Valuation.** Each card is valued by the game's own per-season rating,
  minus a penalty for out-of-position fits, with an online-learned budget
  curve estimating what future slots can buy.
- **The gate.** After every sign, if even an optimistic completion can't reach
  `targetRtg`, the draw is abandoned via the game's own play-again — no time
  wasted simulating doomed seasons. Draws that reach the last slot still
  holding `finishRtg`+ play out and land on the leaderboard.

## Why the numbers are what they are

The interesting config values were **measured, not guessed** — by extracting
the game's full card universe (1,052 team-seasons, ~15k cards) and running
candidate squads through the game's own season simulator:

- `targetRtg: 104` — displayed total-RTG ~96 completes at only ~65 wins
  (P(70+) = 0%). Seventy wins needs ~104-106. Gate accordingly.
- `capSlot: 29.5` — the best single card in the universe is 29.2 (Embiid
  PHI|2024). A tighter cap silently abandons draws whose rescue is a 24-29
  finisher.
- **Winning squads are barbells.** At equal total RTG, one megastar season
  ($30-60M: prime LeBron/Jordan/Barkley/Robinson/Jokic tier) plus four cheap
  elites beats five balanced stars by ~+2.4 wins. There are only ~35 cards
  rated 19+ costing <=$15M — those cheap elites are the scarce resource, and
  every record squad this fleet has found contains 3-4 of them.

## Tuning

Tab count is the main knob. Per-tab draw rate is CPU-bound; on a 12-core
Ryzen 9 5900X total throughput saturates at ~210 draws/s around 24 tabs
(more tabs = same total, more RAM). Expect ~1-2GB RAM per tab under load.
The heartbeat's `rate=` field is your guide.

```
node run.js 24                 # tab count
HEADFUL=1 node run.js 2        # visible windows (debugging / spectating)
RECYCLE_MIN=45 node run.js 24  # per-tab reload period, minutes
```

Bot config lives in `bot.js` -> `B.cfg`: `targetRtg` (the hunt gate),
`finishRtg` (near-miss completion floor), `snapAtWins` (screenshot threshold),
`stopAtWins` (freeze-on-result threshold; the harness sets 99 = never freeze),
`flexPen`, `capSlot`, `minFirst`.

## Notes

- Everything runs locally against the game's client-side code; gameplay draws
  generate no network traffic beyond normal page loads. Still: it's someone's
  fun free browser game — be a good guest.
- One discovered-but-unused lever: the game's paid re-spin
  (`reSpinCurrentTeam()`, $10M) converts leftover budget into extra team
  draws. A re-spin-aware policy is the obvious next step beyond this repo.
- No affiliation with HoopsMatic. Records may fall; the Warriors only had to
  do it once.
