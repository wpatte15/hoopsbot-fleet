/* Self-terminating smoke test: launch 1 headless tab, inject the bot, watch 30s,
 * confirm it draws/evaluates, then exit. PASS if games+skips > 0. */
const fs = require('fs'), path = require('path'), puppeteer = require('puppeteer');
const URL = 'https://hoopsmatic.com/73-9-game';
const BOT_SRC = fs.readFileSync(path.join(__dirname, 'bot.js'), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  console.log('SMOKE: launching headless Chromium...');
  let browser;
  try {
    browser = await puppeteer.launch({ headless: true, args: [
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding', '--no-sandbox', '--disable-gpu', '--mute-audio'] });
  } catch (e) { console.log('SMOKE FAIL launch: ' + e.message); process.exit(2); }
  console.log('SMOKE: launched. opening game...');
  const page = await browser.newPage();
  try { await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 }); }
  catch (e) { console.log('SMOKE FAIL goto: ' + e.message); await browser.close(); process.exit(3); }
  console.log('SMOKE: page loaded, title="' + (await page.title()) + '"');
  await page.evaluate(BOT_SRC);
  const hasBot = await page.evaluate(() => typeof window.BOT);
  const hasProfile = await page.evaluate(() => typeof window.seasonProfile);
  console.log('SMOKE: window.BOT=' + hasBot + '  window.seasonProfile=' + hasProfile);
  await page.evaluate(() => { window.BOT.saveKey = 'hoopsbot_smoke'; window.BOT.cfg.stopAtWins = 70; window.BOT.run(); });
  console.log('SMOKE: bot started, watching 30s...');
  for (let i = 0; i < 6; i++) {
    await sleep(5000);
    const s = await page.evaluate(() => ({ g: window.BOT.games, sk: window.BOT.skips,
      run: window.BOT.running, err: window.BOT.errCount, tail: window.BOT.trace.slice(-2) }));
    console.log(`SMOKE t+${(i + 1) * 5}s: games=${s.g} skips=${s.sk} running=${s.run} errs=${s.err} tail=${JSON.stringify(s.tail)}`);
  }
  const fin = await page.evaluate(() => ({ g: window.BOT.games, sk: window.BOT.skips }));
  const ok = (fin.g + fin.sk) > 0;
  console.log('SMOKE RESULT: ' + (ok ? `PASS — drawing/evaluating (games+skips=${fin.g + fin.sk})` : 'FAIL — no progress'));
  await browser.close();
  process.exit(ok ? 0 : 1);
})();
