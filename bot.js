/* HoopsMatic 73-9 autonomous bot v5.1 — flex-aware selection + skip-doomed + fast mode.
 *
 * Selection: value every pickable card with the game's own per-season rating
 * (seasonProfile), minus a 3.5-rating penalty for out-of-position ("flexed")
 * cards (measured empirically: each flexed player costs ~2.75 win% in the sim).
 * Choose the card maximizing  val(card) + k * g((remaining - cost) / k)
 * where k = open slots after this pick and g(b) = expected best value a budget
 * of b buys in a future spin, learned online from every roster seen.
 * A $1.5M-per-open-slot floor prevents unfinishable rosters.
 *
 * Skip-doomed: after 2+ signs, if even an optimistic completion (+3 rating per
 * remaining slot) can't come within 5 RTG of the current record, abandon the
 * game via the game's own playAgain() and redraw. Chases records, not averages.
 *
 * Speed: window.setTimeout clamped to <=250ms (cosmetic transitions run at
 * logic speed). An audible 14Hz AudioContext keeps the hidden tab
 * un-throttled and un-discarded.
 * v5.1: the wheel is paced by a 2.7s CSS transition whose finish handler also
 * accepts a transitionend event — B.nudge() dispatches one synthetically to
 * end spins instantly, and B.kickSpin() starts the next spin directly instead
 * of waiting out the game's queued auto-spin timers. Board-ready checks use a
 * cheap [data-pick] selector instead of a full seasonProfile sweep per poll.
 */
(function(){
const B = window.BOT = {};
const POS=['PG','SG','SF','PF','C'];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
if(!window.__stClamped){
  window.__stOrig=window.setTimeout.bind(window);
  window.setTimeout=function(fn,ms){
    var a=[].slice.call(arguments,2);
    return window.__stOrig.apply(null,[fn,(typeof ms==='number'&&ms>250)?250:ms].concat(a));
  };
  window.__stClamped=true;
}
B.keepAwake=()=>{try{
  if(!B._audio){const AC=window.AudioContext||window.webkitAudioContext;if(!AC)return;
    const ctx=new AC();const osc=ctx.createOscillator();const g=ctx.createGain();
    g.gain.value=0.05;osc.frequency.value=14;osc.connect(g);g.connect(ctx.destination);osc.start();
    B._audio={ctx,osc,g};}
  if(B._audio.ctx.state==='suspended')B._audio.ctx.resume();
  return B._audio.ctx.state;
}catch(e){return 'err';}};
// WebRTC loopback keepalive — exempts a hidden tab from timer throttling
// WITHOUT a user gesture (AudioContext needs one in fresh tabs; this doesn't).
B.rtcAlive=()=>{if(B._rtc)return 'on';try{
  const pc1=new RTCPeerConnection(),pc2=new RTCPeerConnection();
  pc1.onicecandidate=e=>{if(e.candidate)pc2.addIceCandidate(e.candidate);};
  pc2.onicecandidate=e=>{if(e.candidate)pc1.addIceCandidate(e.candidate);};
  const dc=pc1.createDataChannel('keepalive');
  pc1.createOffer().then(o=>pc1.setLocalDescription(o).then(()=>pc2.setRemoteDescription(o)))
    .then(()=>pc2.createAnswer()).then(a=>pc2.setLocalDescription(a).then(()=>pc1.setRemoteDescription(a)));
  setInterval(()=>{try{if(dc.readyState==='open')dc.send('ka');}catch(e){}},4000);
  B._rtc={pc1,pc2,dc};return 'started';
}catch(e){return 'err';}};
B.POS=POS;B.sleep=sleep;B.trace=[];
const tr=m=>{B.trace.push(m);if(B.trace.length>60)B.trace=B.trace.slice(-60);};

// ---- page readers ----
B.parseMoney=t=>{const m=String(t).match(/\$([\d.]+)\s*M/i);return m?Math.round(parseFloat(m[1])*1e6):null;};
B.remaining=()=>{const p=document.querySelector('.cap-pill');return p?B.parseMoney(p.textContent):null;};
B.slots=()=>[...document.querySelectorAll('.strip .slot')].map(s=>s.classList.contains('filled'));
B.landedInfo=()=>{
  const key=[...document.querySelectorAll('.pick-card')].map(c=>c.dataset.key).find(Boolean);
  let sy=null,abbr=null;
  if(key){const p=key.split('|');abbr=p[0];sy=parseInt(p[1])+1;}
  return {sy,abbr,key};
};
B.cards=()=>{
  const cols=[...document.querySelectorAll('.pm-col')];
  const sy=B.landedInfo().sy;
  return [...document.querySelectorAll('.pick-card')].map(c=>{
    const name=(c.querySelector('.pc-name')?.textContent||'').trim();
    const pos=cols.indexOf(c.closest('.pm-col'));
    const locked=c.classList.contains('locked'),tooFar=c.classList.contains('tooFar'),flexed=c.classList.contains('flexed');
    const cost=B.parseMoney(c.textContent);
    const ppg=parseFloat((c.textContent.match(/([\d.]+)\s*PPG/)||[])[1]||'0');
    let rating=null;try{if(name&&sy)rating=window.seasonProfile(name,sy).rating;}catch(e){}
    return {el:c,name,pos,cost,ppg,locked,tooFar,flexed,rating,pickable:!locked&&!tooFar&&pos>=0};
  });
};

// ---- selection ----
B.cfg={floor:1.5e6,minOffers:8,flexPen:3.5,skipMargin:6,optBonus:5,
  targetRtg:104,   // calibrated vs the game's own sim 2026-07-14: raw RTG 96 -> ~65 wins
                   // (can NEVER jackpot); 70 wins needs ~104-106 with star concentration
  capSlot:29.5,    // true universe max is 29.2 (Embiid'24); old 23 falsely skipped draws
                   // whose rescue was a 24-29 finisher
  minFirst:12,     // roll-1 floor: best pick below this can't anchor the 104 path
  finishRtg:100,   // near-miss band: a draw that reaches the LAST slot still holding
                   // >=100 plays out — the tier our 70-12s came from (100.4-100.7);
                   // raised from 96 on 2026-07-15 to stop simming sub-record seasons
  snapAtWins:70,   // hold the result page (photo-op) so the harness can screenshot
  effW:0,          // efficiency weight: reward for rating-above-market (rookie-scale steals); 0=off
  stopAtWins:70};  // freeze on the result page when a season hits this many wins
B.offers=[];
B.gcurve=b=>{
  if(!(b>0))return 0;
  if(B.offers.length>=B.cfg.minOffers){
    let s=0;
    for(const sp of B.offers){let m=0;for(const o of sp){if(o.c<=b&&o.r>m)m=o.r;}s+=m;}
    return s/B.offers.length;
  }
  const pts=[[0,0],[1.5,5],[5,8],[12,11],[25,13.5],[45,16.5],[60,18.5]];
  const x=b/1e6;
  for(let i=1;i<pts.length;i++){
    if(x<=pts[i][0]){const a=pts[i-1],c=pts[i];return a[1]+(c[1]-a[1])*(x-a[0])/(c[0]-a[0]);}
  }
  return 18.5;
};
B.rawVal=c=>(c.rating!=null?c.rating:c.ppg*0.6);
B.val=c=>(B.rawVal(c)-(c.flexed?B.cfg.flexPen:0));
B.choose=()=>{
  const rem=B.remaining()??0;
  const open=B.slots().map(f=>!f);
  const k=open.filter(Boolean).length-1;
  const cards=B.cards().filter(c=>c.pickable&&open[c.pos]);
  if(!cards.length)return{stuck:true};
  try{
    const off=cards.filter(c=>c.cost!=null).map(c=>({r:+B.val(c).toFixed(1),c:c.cost}));
    if(off.length){B.offers.push(off);if(B.offers.length>300)B.offers=B.offers.slice(-300);}
  }catch(e){}
  const feas=cards.filter(c=>{const cost=c.cost==null?rem:c.cost;return k<=0||(rem-cost)>=k*B.cfg.floor;});
  if(!feas.length){
    const cs=cards.slice().sort((a,b)=>(a.cost??9e15)-(b.cost??9e15));
    return {pick:cs[0]};
  }
  let bc=null,bs=-1e9;
  for(const c of feas){
    const cost=c.cost==null?rem:c.cost;
    const fwd=k>0?k*B.gcurve((rem-cost)/k):0;
    // SURPLUS: rating above what its price normally buys on the market curve.
    // A rookie-scale elite (high rating, floor-ish cost) is a big positive outlier;
    // grabbing it banks budget WITHOUT sacrificing rating -> free room for a 2nd star.
    // effW=0 reproduces the original score exactly (live hunt tabs unchanged).
    const surplus=B.val(c)-B.gcurve(cost);
    const s=B.val(c)+fwd+(B.cfg.effW||0)*Math.max(0,surplus);
    if(s>bs){bs=s;bc=c;}
  }
  return {pick:bc};
};

// ---- result readers ----
B.readResult=()=>{
  const txt=document.body.innerText;
  const g=re=>{const m=txt.match(re);return m?m.slice(1):null;};
  const winPct=g(/([\d.]+)\s*%\s*OF GAMES WON/i),margin=g(/avg margin\s*(-?[\d.]+)/i),
        best=g(/Best squad[^%\d]*([\d.]+)\s*%/i),rec=g(/YOUR SEASON\s*(\d+)\s*[-–]\s*(\d+)/i),
        totRtg=g(/total RTG\s*([\d.]+)/i),spent=g(/spent\s*\$([\d.]+)M/i);
  return {winPct:winPct?+winPct[0]:null,margin:margin?+margin[0]:null,bestPct:best?+best[0]:null,
    wins:rec?+rec[0]:null,losses:rec?+rec[1]:null,totalRtg:totRtg?+totRtg[0]:null,spent:spent?+spent[0]:null};
};
B.readSquad=()=>[...document.querySelectorAll('.strip .slot.filled')].map(s=>({
  slot:(s.querySelector('.pos')?.textContent||'').trim(),
  name:(s.querySelector('.nm')?.textContent||'').trim(),
  team:((s.querySelector('.tm')?.textContent||'').split('·')[0]||'').trim(),
  season:(s.innerText.match(/(\d{4})-\d{2}/)||[])[0]||null,
  cost:B.parseMoney(s.querySelector('.cost')?.textContent||s.innerText),
  rtg:parseFloat((s.innerText.match(/RTG\s*([\d.]+)/)||[])[1]||'')||null
}));
B.shareURL=()=>{try{const u=window.buildShareURL&&window.buildShareURL();return (typeof u==='string'&&u.length<900)?u:null;}catch(e){return null;}};
B.snapResult=()=>{try{
  let els=[...document.querySelectorAll('div,section,main')]
    .filter(el=>/of games won/i.test(el.textContent)&&/your squad/i.test(el.textContent));
  els.sort((a,b)=>a.textContent.length-b.textContent.length);
  const p=els[0];
  return {html:p?p.outerHTML.slice(0,60000):null,text:p?p.innerText.slice(0,1500):null};
}catch(e){return {html:null,text:null};}};

// ---- flow helpers ----
B.until=async(fn,to=5000,iv=120)=>{const t=Date.now();while(Date.now()-t<to){try{if(fn())return true;}catch(e){}await sleep(iv);}return false;};
// force-finish a running wheel spin: the game's finish handler listens (once)
// for transitionend on the reel; a synthetic event ends the 2.7s ride now.
// No listener pending -> harmless no-op.
B.nudge=()=>{try{const t=document.getElementById('reelTrack');if(t)t.dispatchEvent(new Event('transitionend'));}catch(e){}};
// start the next spin immediately instead of waiting for the game's queued
// auto-spin timer (spin() self-guards against double entry / full roster).
B.kickSpin=()=>{try{if(typeof window.spin==='function')window.spin();}catch(e){}B.nudge();};
B.waitReady=async(to=9000)=>B.until(()=>{B.nudge();return !!document.querySelector('#landed:not(.hidden) .pick-card[data-pick]');},to);
B.btn=re=>[...document.querySelectorAll('button')].find(b=>re.test(b.textContent)&&b.offsetParent);
B.ensureRoster=async(to=9000)=>{
  if(document.querySelector('.pick-card'))return await B.waitReady(to);
  try{ if(typeof window.spin==='function') window.spin();
       else {const sp=B.btn(/^\s*spin\s*$/i); if(sp&&!sp.disabled) sp.click();} }catch(e){tr('spin err');}
  B.nudge();
  return await B.waitReady(to);
};

B.playGame=async()=>{
  if(!await B.ensureRoster())return{err:'no roster start'};
  let guard=0,sum=0;
  while(B.slots().filter(Boolean).length<5){
    if(++guard>10)return{err:'sign loop'};
    const before=B.slots().filter(Boolean).length;
    // pace test BEFORE signing: even best pick here + near-max future slots
    // must be able to reach targetRtg (74-8 pace), else discard the roll now.
    {
      const open=B.slots().map(f=>!f);
      const cands=B.cards().filter(c=>c.pickable&&open[c.pos]);
      if(cands.length){
        const bestHere=Math.max(...cands.map(c=>B.val(c)));
        const slotsAfter=5-before-1;
        if(sum+bestHere+slotsAfter*B.cfg.capSlot<B.cfg.targetRtg){
          // near-miss band: at the final slot, play out anything still >= finishRtg
          if(!(slotsAfter===0&&B.cfg.finishRtg&&sum+bestHere>=B.cfg.finishRtg))
            return{skip:true,ceil:sum+bestHere+slotsAfter*B.cfg.capSlot,at:before};
        }
        if(before===0&&bestHere<B.cfg.minFirst)return{skip:true,ceil:bestHere,at:0};
      }
    }
    const keyBefore=B.landedInfo().key;
    let picked=null;
    for(let att=0;att<4;att++){
      if(!await B.ensureRoster(6000)){picked=false;break;}
      const ch=B.choose();
      if(ch.stuck)return{stuck:true};
      ch.pick.el.click();
      if(await B.until(()=>B.slots().filter(Boolean).length>before,1300,40)){
        tr('sign '+before+' '+ch.pick.name);picked=ch.pick;break;
      }
      await sleep(250);
    }
    if(!picked)return{err:'sign fail @'+before};
    sum+=B.rawVal(picked)-(picked.flexed?B.cfg.flexPen:0);   // effective scale
    const filled=B.slots().filter(Boolean).length;
    if(filled>=3&&filled<5&&B.best&&B.best.rtg){
      // compare flex-adjusted ceiling against the record's flex-adjusted rtg
      const flexCt=(B.best.squad||[]).filter(p=>/!/.test(p.slot||'')).length;
      const recEff=B.best.rtg-B.cfg.flexPen*flexCt;
      const k=5-filled,rem=B.remaining()??0;
      const ceiling=sum+k*(B.gcurve(rem/k)+B.cfg.optBonus);
      if(ceiling<recEff-B.cfg.skipMargin)return{skip:true,ceil:ceiling};
    }
    if(filled<5){
      B.kickSpin();   // don't wait out the game's 700ms auto-spin timer
      await B.until(()=>{B.nudge();const k2=B.landedInfo().key;return (k2&&k2!==keyBefore)||!document.querySelector('.pick-card');},6000);
    }
  }
  if(!await B.until(()=>!!B.btn(/simulate season/i),12000))return{err:'no sim btn'};
  B.btn(/simulate season/i).click();
  tr('simulate');
  if(!await B.until(()=>B.readResult().winPct!=null,12000))return{err:'no result'};
  await sleep(250);
  const r=B.readResult();
  r.squad=B.readSquad();r.share=B.shareURL();r.snap=B.snapResult();
  return r;
};
B.nextGame=async()=>{
  // freeze on the result page if the season just hit the jackpot (74-8+)
  const last=B.results[B.results.length-1];
  if(last&&last.rec&&parseInt(last.rec)>=(B.cfg.stopAtWins||74)){
    B.jackpot=true;B.stop=true;
    tr('JACKPOT '+last.rec+' — frozen on result page');B.save();
    return true;
  }
  // photo-op: hold the result page so the harness can screenshot near-records
  if(last&&last.rec&&B.cfg.snapAtWins&&parseInt(last.rec)>=B.cfg.snapAtWins&&!last.snapped){
    last.snapped=true;B.snapReq={rec:last.rec,rtg:last.rtg};
    tr('SNAP hold '+last.rec);
    const t0=Date.now();
    while(B.snapReq&&Date.now()-t0<25000)await sleep(250);
  }
  const pa=B.btn(/play again/i);if(pa){pa.click();await sleep(400);return true;}return false;};
B.resetGame=async()=>{
  try{ if(typeof window.playAgain==='function') window.playAgain();
       else if(typeof window.startGame==='function') window.startGame(); }catch(e){tr('reset err');}
  B.kickSpin();   // playAgain queues its own spin 350ms out; start it now
  await sleep(30);
  if(!document.querySelector('.pick-card'))await B.bootstrap();
  return !!document.querySelector('.pick-card');
};

// ---- state ----
B.games=0;B.results=[];B.best=null;B.top=[];B.bestPossibleSeen=0;
B.stuckGames=0;B.sumWin=0;B.errCount=0;B.startTs=null;B.skips=0;
B.recordTop=entry=>{
  const key=s=>(s.squad||[]).map(p=>p.name).join('|');
  if(B.top.some(e=>key(e)===key(entry)))return;
  B.top.push(entry);
  B.top.sort((a,b)=>(b.w-a.w)||((b.rtg||0)-(a.rtg||0)));
  if(B.top.length>10)B.top=B.top.slice(0,10);
};
B.saveKey=B.saveKey||'hoopsbot';
B.save=()=>{try{localStorage.setItem(B.saveKey,JSON.stringify({games:B.games,best:B.best,top:B.top,
  bestPossibleSeen:B.bestPossibleSeen,stuckGames:B.stuckGames,sumWin:B.sumWin,startTs:B.startTs,skips:B.skips,
  results:B.results.slice(-200),offers:B.offers.slice(-300),cfg:B.cfg}))}catch(e){}};
B.load=()=>{try{const s=JSON.parse(localStorage.getItem(B.saveKey)||'null');if(s){
  B.games=s.games||0;B.best=s.best||null;B.top=s.top||[];B.bestPossibleSeen=s.bestPossibleSeen||0;
  B.stuckGames=s.stuckGames||0;B.sumWin=s.sumWin||0;B.startTs=s.startTs||null;B.skips=s.skips||0;
  B.results=s.results||[];B.offers=s.offers||[];if(s.cfg)B.cfg=Object.assign(B.cfg,s.cfg);
  return true;}}catch(e){}return false;};
B.stats=()=>({games:B.games,running:B.running,skips:B.skips,
  gph:B.startTs&&B.games?+(B.games/((Date.now()-B.startTs)/3600000)).toFixed(0):0,
  avgWin:B.games?+(B.sumWin/B.games).toFixed(2):0,
  best:B.best?{w:B.best.w,rec:B.best.rec,rtg:B.best.rtg,g:B.best.g}:null,
  bestPossibleSeen:B.bestPossibleSeen,topN:B.top.length,
  stuck:B.stuckGames,errs:B.errCount,lastErr:B.lastErr,
  mins:B.startTs?+((Date.now()-B.startTs)/60000).toFixed(1):0,
  tail:B.trace.slice(-6)});
B.leaderboard=()=>B.top.map((e,i)=>({rank:i+1,w:e.w,rec:e.rec,rtg:e.rtg,margin:e.m,share:e.share,
  squad:(e.squad||[]).map(p=>p.slot+':'+p.name+' ('+(p.team||'')+' '+(p.season||'')+')'+(p.cost!=null?' $'+(p.cost/1e6).toFixed(1)+'M':''))}));

// ---- lifecycle ----
B.bootstrap=async()=>{
  try{
    const sim=B.btn(/simulate season/i);
    if(sim){sim.click();await B.until(()=>B.readResult().winPct!=null,9000);await sleep(300);}
    const pa=B.btn(/play again/i);
    if(pa){pa.click();await sleep(600);}
    const start=B.btn(/start the wheel/i);
    if(start){start.click();await sleep(800);}
    await B.ensureRoster();
  }catch(e){tr('boot err');}
};
B.run=async()=>{
  if(B.running)return;B.running=true;B.stop=false;
  if(B.startTs==null)B.startTs=Date.now();
  B.keepAwake();B.rtcAlive();
  await B.bootstrap();
  let fails=0;
  while(!B.stop){
    B.keepAwake();
    let res;try{res=await B.playGame();}catch(e){res={err:''+e.message};}
    if(res&&res.winPct!=null){
      fails=0;B.games++;B.sumWin+=res.winPct;
      const entry={g:B.games,w:res.winPct,m:res.margin,rtg:res.totalRtg,best:res.bestPct,
        rec:res.wins+'-'+res.losses,spent:res.spent,squad:res.squad,share:res.share,ts:Date.now()};
      B.results.push(entry);
      if(B.results.length>250)B.results=B.results.slice(-250);
      B.recordTop(entry);
      if(!B.best||res.winPct>B.best.w){
        B.best=Object.assign({},entry,{resultText:res.snap&&res.snap.text,resultHTML:res.snap&&res.snap.html});
      }
      B.bestPossibleSeen=Math.max(B.bestPossibleSeen,res.bestPct||0);
      tr('GAME '+B.games+' w='+res.winPct+' rtg='+res.totalRtg);
      B.save();
      if(!await B.nextGame()){ if(!await B.resetGame()){fails++;} }
    } else if(res&&res.skip){
      B.skips++;tr('SKIP ceil '+(res.ceil&&res.ceil.toFixed(1)));
      if(!await B.resetGame()){fails++;}
    } else if(res&&res.stuck){
      B.stuckGames++;B.lastErr='stuck';tr('STUCK');B.save();
      if(!await B.resetGame()){fails++;}
    } else {
      B.errCount++;B.lastErr=(res&&res.err)||'err';tr('ERR '+B.lastErr);
      if(!await B.resetGame()){fails++;}
    }
    if(fails>=8){tr('RELOAD last-resort');B.save();await sleep(300);location.reload();return;}
  }
  B.running=false;
};
/* To revive after a reload: inject this file, then  BOT.load(); BOT.run();  */
return 'bot v5 defined';
})();
