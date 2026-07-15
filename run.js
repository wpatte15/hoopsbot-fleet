/* HoopsMatic 73-9 autonomous fleet harness (Node + Puppeteer).
 *
 * Launches ONE Chromium with background-throttling DISABLED via launch flags,
 * opens N pages to the game, injects bot.js into each, and runs them full-speed.
 * Unlike the Chrome-extension setup this needs NO MessageChannel busy-poll to
 * beat tab throttling (the flags do it), so each tab uses far less CPU and more
 * tabs fit per core = more draws/sec = faster to the rare jackpot draw.
 *
 * A monitor loop polls every tab; any new season-win record or jackpot is
 * appended to records.log (with the share URL + squad) and, on jackpot, a
 * full-page screenshot jackpot_tabN.png is saved. The bot freezes that tab on
 * the result page (cfg.stopAtWins) so the winning squad stays on screen.
 *
 *   node run.js [tabs]        e.g.  node run.js 16
 *   TABS=16 node run.js
 *   HEADFUL=1 node run.js 2   (visible windows, for debugging)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer');

const URL = 'https://hoopsmatic.com/73-9-game';
const TABS = parseInt(process.env.TABS || process.argv[2] || '', 10) || Math.max(2, os.cpus().length - 1);
const HEADFUL = !!process.env.HEADFUL;
const SHELL = process.env.CHROME === 'shell';  // measured slower + heavier than full Chrome; opt-in only
// Long-lived tabs rot: measured ~190 draws/s fresh -> ~20/s after 10h (renderer
// garbage accumulates across thousands of playAgain cycles). Recycle each tab
// on a rolling schedule; localStorage keeps its counters/learned state.
const RECYCLE_MS = (parseInt(process.env.RECYCLE_MIN || '45', 10)) * 60000;
const POLL_MS = 15000;
const BOT_SRC = fs.readFileSync(path.join(__dirname, 'bot.js'), 'utf8');
const LOG = path.join(__dirname, 'records.log');
// season wins already achieved: floor 67 (Mac era), raised by anything in
// records.log so restarts never re-announce an already-beaten record
let RECORD_BASELINE = 67;
try {
  const txt = fs.readFileSync(LOG, 'utf8');
  for (const m of txt.matchAll(/(?:NEW RECORD|JACKPOT) tab \d+: (\d+)-\d+/g))
    RECORD_BASELINE = Math.max(RECORD_BASELINE, parseInt(m[1], 10));
} catch (e) {}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function log(msg) { console.log(`[${stamp()}] ${msg}`); }
function record(msg) {
  const line = `[${stamp()}] ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch (e) {}
  console.log('\x07================ ' + msg + ' ================'); // \x07 = terminal bell
}

async function injectAndRun(page, id) {
  await page.evaluate(BOT_SRC);                       // defines window.BOT (IIFE)
  await page.evaluate((tid) => {
    const B = window.BOT;
    B.saveKey = 'hoopsbot_t' + tid;                   // isolate persisted state per tab
    B.cfg.stopAtWins = 99;                            // never freeze: every 70+ is logged with its
                                                      // share URL + screenshot, then the hunt continues
    try { B.load && B.load(); } catch (e) {}
    B.run();
  }, id);
}

async function pollTab(page, id) {
  return page.evaluate(() => {
    if (typeof window.BOT === 'undefined') return { noBot: true };
    const B = window.BOT;
    let mx = null;
    for (const r of (B.results || [])) {
      const w = parseInt(r.rec, 10) || 0;
      if (!mx || w > mx.w) mx = { w, rec: r.rec, rtg: r.rtg, share: r.share, squad: r.squad };
    }
    const tops = (B.results || []).slice()
      .sort((a, b) => ((parseInt(b.rec, 10) || 0) - (parseInt(a.rec, 10) || 0)) || ((b.rtg || 0) - (a.rtg || 0)))
      .slice(0, 3)
      .map(r => ({ w: parseInt(r.rec, 10) || 0, rec: r.rec, rtg: r.rtg, spent: r.spent, share: r.share, squad: r.squad }));
    return {
      games: B.games || 0, skips: B.skips || 0, errs: B.errCount || 0,
      running: !!B.running, jackpot: !!B.jackpot,
      maxW: mx ? mx.w : 0, rec: mx ? mx.rec : null, rtg: mx ? mx.rtg : null,
      share: mx ? mx.share : null,
      squad: mx ? mx.squad : null,
      tops,
      snapReq: B.snapReq || null,
    };
  });
}

function squadLine(squad) {
  if (!Array.isArray(squad)) return '';
  return squad.map(p => `${p.slot}:${p.name} (${p.team || ''} ${p.season || ''}` +
    (p.cost != null ? ` $${(p.cost / 1e6).toFixed(1)}M` : '') + ')').join('  ');
}

// ---- fleet-wide best-completed-lineups leaderboard (best-lineups.md) ----
const LEADERBOARD = path.join(__dirname, 'best-lineups.md');
const bestLineups = []; // {key, w, rec, rtg, spent, share, squad, tab, ts}
function noteFinish(tab, e) {
  if (!e || !e.w) return false;
  const key = (e.squad || []).map(p => p.name).join('|');
  if (!key || bestLineups.some(b => b.key === key)) return false;
  bestLineups.push({ ...e, key, tab, ts: stamp() });
  bestLineups.sort((a, b) => (b.w - a.w) || ((b.rtg || 0) - (a.rtg || 0)));
  if (bestLineups.length > 10) bestLineups.length = 10;
  return bestLineups.some(b => b.key === key); // true if it made the top 10
}
function writeLeaderboard() {
  const b0 = bestLineups[0];
  let md = `# Best completed lineups (auto-updated by run.js)\n\n` +
    `Updated: ${stamp()} — fleet best: ${b0 ? `${b0.rec} (RTG ${b0.rtg})` : 'none yet'}\n` +
    `Gate: hunt target RTG 104 (~70+ wins); near-miss band >=96 plays out and lands here.\n`;
  bestLineups.forEach((b, i) => {
    md += `\n## ${i + 1}. ${b.rec} — RTG ${b.rtg}` +
      (b.spent != null ? ` — $${b.spent}M spent` : '') + ` — tab ${b.tab} — ${b.ts}\n`;
    if (b.share) md += `Share: ${b.share}\n`;
    for (const p of (b.squad || []))
      md += `- ${p.slot}: ${p.name} (${p.team || ''} ${p.season || ''}` +
        (p.cost != null ? ` $${(p.cost / 1e6).toFixed(1)}M` : '') +
        (p.rtg != null ? ` RTG ${p.rtg}` : '') + `)\n`;
  });
  try { fs.writeFileSync(LEADERBOARD, md); } catch (e) {}
}

(async () => {
  log(`Launching Chromium — ${TABS} tabs, headless=${!HEADFUL}. Game: ${URL}`);
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: HEADFUL ? false : (SHELL ? 'shell' : true),
      args: [
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
        '--no-sandbox',
        '--disable-gpu',
        '--mute-audio',
      ],
    });
  } catch (e) {
    log('FATAL: could not launch Chromium: ' + e.message);
    log('If this is a missing-browser error, run:  npx puppeteer browsers install chrome');
    process.exit(1);
  }

  let bestSeen = RECORD_BASELINE;

  const pages = [];
  const bornAt = [];
  for (let i = 0; i < TABS; i++) {
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 900, height: 700 });
      await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await injectAndRun(page, i);
      pages.push(page);
      // spread initial ages across the recycle period so refreshes stay staggered
      bornAt.push(Date.now() - Math.floor(i * RECYCLE_MS / TABS));
      log(`tab ${i}: launched`);
    } catch (e) {
      log(`tab ${i}: launch error — ${e.message}`);
    }
    await sleep(800); // stagger so they don't all hit the site at once
  }
  if (!pages.length) { log('No tabs launched. Exiting.'); process.exit(1); }
  log(`${pages.length} tabs hunting. Baseline to beat: ${RECORD_BASELINE} season wins. Monitoring every ${POLL_MS / 1000}s...`);

  const reported = new Set();
  let lastTot = 0, lastTs = 0;   // for draws/sec in the heartbeat

  while (true) {
    let up = 0, games = 0, skips = 0, errs = 0, fleetMax = 0;
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      let s;
      try { s = await pollTab(page, i); }
      catch (e) {
        // page crashed or navigated away from our injected context — revive it
        try {
          await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await injectAndRun(page, i);
          bornAt[i] = Date.now();
          log(`tab ${i}: revived (${e.message.split('\n')[0]})`);
        } catch (e2) { log(`tab ${i}: revive FAILED — ${e2.message.split('\n')[0]}`); }
        continue;
      }
      if (s.noBot) { // self-reloaded (bot's last-resort) — re-inject
        try { await injectAndRun(page, i); log(`tab ${i}: re-injected after reload`); } catch (e) {}
        continue;
      }
      if (s.running) up++;
      games += s.games; skips += s.skips; errs += s.errs;
      if (s.maxW > fleetMax) fleetMax = s.maxW;

      if (s.jackpot) {
        const key = 'jp' + i + (s.rec || '');
        if (!reported.has(key)) {
          reported.add(key);
          record(`*** JACKPOT tab ${i}: ${s.rec}  rtg=${s.rtg}  ${s.share || '(no share url)'}`);
          record(`    SQUAD: ${squadLine(s.squad)}`);
          try { await page.screenshot({ path: path.join(__dirname, `jackpot_tab${i}.png`), fullPage: true }); log(`tab ${i}: screenshot saved jackpot_tab${i}.png`); } catch (e) {}
          if (s.maxW > bestSeen) bestSeen = s.maxW;
        }
      } else if (s.maxW > bestSeen) {
        bestSeen = s.maxW;
        record(`NEW RECORD tab ${i}: ${s.rec}  rtg=${s.rtg}  ${s.share || '(no share url)'}`);
        record(`    SQUAD: ${squadLine(s.squad)}`);
      }
      // merge this tab's best finishes into the fleet leaderboard
      let lbChanged = false;
      for (const e of (s.tops || [])) if (noteFinish(i, e)) lbChanged = true;
      if (lbChanged) {
        writeLeaderboard();
        const b0 = bestLineups[0];
        log(`leaderboard updated — fleet best completed: ${b0.rec} rtg=${b0.rtg} (best-lineups.md)`);
      }
      // photo-op hold: bot is waiting on a >=snapAtWins result page — screenshot, then release
      if (s.snapReq) {
        const fname = `snap_tab${i}_${(s.snapReq.rec || 'x').replace(/[^0-9-]/g, '')}_${stamp().replace(/[ :]/g, '-')}.png`;
        try {
          await page.screenshot({ path: path.join(__dirname, fname), fullPage: true });
          log(`tab ${i}: near-record ${s.snapReq.rec} — screenshot saved ${fname}`);
        } catch (e) { log(`tab ${i}: snap failed — ${e.message.split('\n')[0]}`); }
        try { await page.evaluate(() => { window.BOT.snapReq = null; }); } catch (e) {}
        bornAt[i] = Date.now() - RECYCLE_MS; // just finished a big season: refresh it next
      }
    }
    // rolling recycle: reload the single oldest over-age tab per cycle to keep
    // renderers in their fast window (state survives via localStorage)
    {
      let oldest = -1;
      for (let i = 0; i < pages.length; i++)
        if (Date.now() - bornAt[i] > RECYCLE_MS && (oldest < 0 || bornAt[i] < bornAt[oldest])) oldest = i;
      if (oldest >= 0) {
        try {
          await pages[oldest].goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await injectAndRun(pages[oldest], oldest);
          bornAt[oldest] = Date.now();
          log(`tab ${oldest}: recycled (age refresh)`);
        } catch (e) { log(`tab ${oldest}: recycle failed — ${e.message.split('\n')[0]}`); bornAt[oldest] = Date.now(); }
      }
    }
    const tot = games + skips, now = Date.now();
    const rate = lastTs ? Math.max(0, (tot - lastTot) / ((now - lastTs) / 1000)) : 0;
    lastTot = tot; lastTs = now;
    const b0 = bestLineups[0];
    log(`fleet: ${up}/${pages.length} up  games=${games}  skips=${skips}  errs=${errs}  rate=${rate.toFixed(1)}/s` +
      `  best=${b0 ? `${b0.rec}/${b0.rtg}rtg` : 'none'}  record=${Math.max(bestSeen, fleetMax)}w`);
    await sleep(POLL_MS);
  }
})();
