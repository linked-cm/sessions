import {writeFile,mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHmac} from 'node:crypto';
import assert from 'node:assert/strict';
export async function buildBrowser(run){
 const {build}=await import('esbuild');const dir=join(run.root,'browser');await mkdir(dir);
 const source=`
import React,{useState,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {Calendar} from '@linked.cm/calendar';
import {toCalendarEvent} from '@linked.cm/sessions/calendar';
import {createSessionEventClient,createSessionDtoRefresher,browserSessionRefreshEnvironment} from '@linked.cm/sessions/client';
window.fixtureStats={reads:0,streams:0,errors:[],applied:0,clears:0,timers:0,timerDelays:[]};
let client;function View(){const [overview,setOverview]=useState(null);useEffect(()=>{
 const browserEnvironment=browserSessionRefreshEnvironment(),timers=new Set();
 const environment={...browserEnvironment,setTimer(callback,ms){window.fixtureStats.timerDelays.push(ms);const handle=browserEnvironment.setTimer(()=>{timers.delete(handle);window.fixtureStats.timers=timers.size;callback();},ms);timers.add(handle);window.fixtureStats.timers=timers.size;return handle;},clearTimer(handle){timers.delete(handle);window.fixtureStats.timers=timers.size;browserEnvironment.clearTimer(handle);}};
 client=createSessionEventClient({environment,reconnectDelayMs:100,maxFrameChars:64000,onError:error=>window.fixtureStats.errors.push(String(error))});
 const scope=(key='fixture-organizer-main',auth={})=>{
  const read=async(path,body,signal)=>{const text=JSON.stringify(body);const headers=await window.fixtureHeaders(path,text,auth);return fetch(path,{method:'POST',headers,body:text,signal});};
  const dto=createSessionDtoRefresher({read:async signal=>{window.fixtureStats.reads++;const r=await read('/sessions/runtime/organizer/overview',{},signal);if(!r.ok)throw Error('Overview refused');return r.json();},apply:value=>{window.fixtureStats.applied++;setOverview(value);},clear:()=>{window.fixtureStats.clears++;setOverview(null);}});
  return {key,connect:signal=>{window.fixtureStats.streams++;return read('/sessions/runtime/events',{mode:'collection'},signal);},refreshers:[dto]};
 };
 window.fixtureSwitch=(key,auth)=>client.setScope(scope(key,auth));window.fixtureDisable=()=>client.setScope(null);window.fixtureEnable=()=>client.setScope(scope());window.fixtureDispose=()=>client.dispose();window.fixtureRefresh=()=>client.refreshNow();client.setScope(scope());return ()=>client.dispose();
 },[]);
 const events=(overview?.sessions??[]).flatMap(s=>s.occurrences.map(o=>toCalendarEvent({...o,syncState:s.syncState},{baseUrl:location.origin},key=>key)));
 return React.createElement('main',null,React.createElement('output',{'data-testid':'revision'},events.map(e=>e.meta.revision).join(',')),React.createElement('output',{'data-testid':'times'},events.map(e=>e.start.toISOString()).join(',')),React.createElement(Calendar,{events,view:'day',cursor:new Date('2026-12-01T12:00:00Z'),timeZone:'UTC',onView:()=>{},onCursor:()=>{}}));}
createRoot(document.getElementById('root')).render(React.createElement(View));`;
 await build({stdin:{contents:source,resolveDir:process.env.LINKED_IS_CONSUMER,loader:'jsx'},bundle:true,platform:'browser',format:'esm',outfile:join(dir,'bundle.js'),loader:{'.css':'local-css'},define:{'process.env.NODE_ENV':'"production"'}});
 await writeFile(join(dir,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');return dir;
}
export async function browserProof(run,app){
 const bundle=await readFile(join(run.root,'browser','bundle.js'),'utf8');for(const secret of [app.config.codecKey,app.config.webhookSecret,app.config.storage.private.credentials.password,app.config.storage.public.credentials.password,'private-token-sentinel'])assert.ok(!bundle.includes(secret),'Private fixture material entered browser bundle');
 const {chromium}=await import('playwright');
 const browser=await chromium.launch({headless:true});const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1280,height:900}});
 const page=await context.newPage(),errors=[],network=[];
 page.on('pageerror',error=>errors.push(String(error)));
 page.on('response',async response=>{if(response.url().includes('/organizer/'))try{network.push(await response.text());}catch{}});
 await page.exposeFunction('fixtureHeaders',async(path,text,options)=>(await app.prepare(path,JSON.parse(text),options)).headers);
 const wait=async predicate=>{const until=Date.now()+10000;while(Date.now()<until){if(await predicate())return;await new Promise(r=>setTimeout(r,50));}throw Error('Fixture condition deadline');};
 const webhook=async({valid=true,account='fixture-account'}={})=>{
  const raw=JSON.stringify({event:'meeting.updated',event_ts:Date.now(),payload:{account_id:account,object:{id:'123456789'}}}),timestamp=String(Math.floor(Date.now()/1000));
  const signature='v0='+createHmac('sha256',app.config.webhookSecret).update('v0:'+timestamp+':'+raw).digest('hex');
  return app.fetchLocal('/sessions/zoom/webhook',{headers:{'content-type':'application/json','x-zm-request-timestamp':timestamp,'x-zm-signature':valid?signature:'v0'+'0'.repeat(64)},body:raw});
 };
 try{
  await run.check('mounted-empty-collection-learns-real-Main-webhook-session',async()=>{
   await page.goto('https://127.0.0.1:49382');await wait(()=>page.evaluate(()=>window.fixtureStats?.applied>0));
   assert.equal(await page.locator('[data-testid=times]').textContent(),'');
   const bad=await webhook({valid:false});assert.equal(bad.status,403);
   const wrong=await webhook({account:'foreign'});assert.equal(wrong.status,403);
   assert.equal((await webhook()).status,204);await wait(async()=>String(await page.locator('[data-testid=times]').textContent()).includes('18:00:00'));
   assert.ok(await page.getByText('Fixture session',{exact:true}).count()>0);assert.equal(errors.length,0,errors.join('\n'));
  });
  await run.check('real-private-graph-SSE-DTO-mounted-Calendar-reschedule-no-poll',async()=>{
   const beforeReads=await page.evaluate(()=>window.fixtureStats.reads);assert.equal(await page.evaluate(()=>window.fixtureStats.timers),0);const beforeTimers=await page.evaluate(()=>window.fixtureStats.timerDelays.length);await new Promise(r=>setTimeout(r,350));assert.equal(await page.evaluate(()=>window.fixtureStats.timerDelays.length),beforeTimers);assert.equal(await page.evaluate(()=>window.fixtureStats.reads),beforeReads,'Unexpected polling');
   await app.control('provider',{start_time:'2026-12-01T19:00:00Z'});assert.equal((await webhook()).status,204);
   await wait(async()=>String(await page.locator('[data-testid=times]').textContent()).includes('19:00:00'));
   const rows=await app.control('graph'),dto=await app.control('overview');assert.equal(new Date(rows[0].startUtc).toISOString(),'2026-12-01T19:00:00.000Z');assert.equal(dto.sessions[0].occurrences[0].revision,rows[0].revision);assert.equal(await page.locator('[data-testid=revision]').textContent(),rows[0].revision);
   assert.ok(await page.getByText('Fixture session',{exact:true}).count()>0);assert.ok(!network.join('').includes('private-token-sentinel'));
   const event=page.getByText('Fixture session',{exact:true}).first();await event.scrollIntoViewIfNeeded();assert.ok(await event.isVisible());const bounds=await event.boundingBox();assert.ok(bounds&&bounds.width>0&&bounds.height>0&&bounds.y>=0&&bounds.y<900);await page.screenshot({path:join(run.root,'calendar-1900.png')});
  });
  await run.check('mounted-burst-coalesces-hints-into-current-safe-read',async()=>{
   const dto=await app.control('overview'),id=dto.sessions[0].id,before=await page.evaluate(()=>window.fixtureStats.reads);
   await app.control('publishBurst',{type:'session-updated',id});
   await wait(()=>page.evaluate(n=>window.fixtureStats.reads>n,before));await new Promise(r=>setTimeout(r,200));
   const delta=(await page.evaluate(()=>window.fixtureStats.reads))-before;assert.ok(delta>=1&&delta<=3,'Burst refetch count '+delta);
   assert.equal(await page.locator('[data-testid=revision]').textContent(),dto.sessions[0].occurrences[0].revision);
  });
  await run.check('mounted-context-replacement-clears-and-current-authority-controls-reads',async()=>{
   const streams=await page.evaluate(()=>window.fixtureStats.streams);
   await page.evaluate(()=>window.fixtureSwitch('participant-context',{actor:'participant'}));
   await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent===''));
   await wait(()=>page.evaluate(n=>window.fixtureStats.streams>n,streams));
   const applied=await page.evaluate(()=>window.fixtureStats.applied);await new Promise(r=>setTimeout(r,250));
   assert.equal(await page.evaluate(()=>window.fixtureStats.applied),applied);assert.equal(await page.locator('[data-testid=times]').textContent(),'');
   await page.evaluate(()=>window.fixtureSwitch('organizer-replacement',{}));
   await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   const replacement=await page.evaluate(()=>window.fixtureStats.streams);
   await page.evaluate(()=>window.fixtureSwitch('organizer-replacement',{}));
   await wait(()=>page.evaluate(n=>window.fixtureStats.streams>n,replacement));
   await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   assert.equal(await page.evaluate(()=>window.fixtureStats.timers),0);
  });
  await run.check('mounted-offline-and-pageshow-resume-without-polling',async()=>{
   await context.setOffline(true);await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent===''));
   const reads=await page.evaluate(()=>window.fixtureStats.reads);await new Promise(r=>setTimeout(r,250));assert.equal(await page.evaluate(()=>window.fixtureStats.reads),reads);assert.equal(await page.evaluate(()=>window.fixtureStats.timers),0);
   await context.setOffline(false);await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   const resumed=await page.evaluate(()=>window.fixtureStats.reads);await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));await wait(()=>page.evaluate(n=>window.fixtureStats.reads>n,resumed));assert.equal(await page.evaluate(()=>window.fixtureStats.timers),0);
  });
  await run.check('mounted-finite-authority-expiry-reconnects-with-fresh-proof',async()=>{
   await page.evaluate(()=>window.fixtureSwitch('short-authority',{ttl:2}));
   await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   const before=await page.evaluate(()=>({streams:window.fixtureStats.streams,clears:window.fixtureStats.clears}));
   await wait(()=>page.evaluate(v=>window.fixtureStats.streams>v.streams&&window.fixtureStats.clears>v.clears,before));
   await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   await page.evaluate(()=>window.fixtureEnable());await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));assert.equal(await page.evaluate(()=>window.fixtureStats.timers),0);
  });
  await run.check('focus-reconnect-revocation-disable-dispose-browser-lifecycle',async()=>{
   const before=await page.evaluate(()=>window.fixtureStats.reads);await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await wait(()=>page.evaluate(n=>window.fixtureStats.reads>n,before));
   const streams=await page.evaluate(()=>window.fixtureStats.streams);await app.control('allow',false);await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent===''));
   await app.control('allow',true);await wait(()=>page.evaluate(n=>window.fixtureStats.streams>n,streams));await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   await page.evaluate(()=>window.fixtureDisable());await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent===''));
   const reads=await page.evaluate(()=>window.fixtureStats.reads);await new Promise(r=>setTimeout(r,250));assert.equal(await page.evaluate(()=>window.fixtureStats.reads),reads);
   await page.evaluate(()=>window.fixtureEnable());await wait(()=>page.evaluate(()=>document.querySelector('[data-testid=times]').textContent.includes('19:00:00')));
   await page.evaluate(()=>window.fixtureDispose());await wait(async()=>(await app.control('status')).active===0);assert.equal(await page.evaluate(()=>window.fixtureStats.timers),0);const disposedReads=await page.evaluate(()=>window.fixtureStats.reads);await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await new Promise(r=>setTimeout(r,250));assert.equal(await page.evaluate(()=>window.fixtureStats.reads),disposedReads);
   assert.equal(errors.length,0,errors.join('\n'));
  });
  await run.check('actual-exact-ID-stream-foreign-filter-and-finite-expiry',async()=>{
   const dto=await app.control('overview'),id=dto.sessions[0].id;
   assert.equal((await app.authenticated('/sessions/runtime/events',{mode:'sessions',sessionIds:['https://fixture.example/foreign-session']})).status,403);
   const started=Date.now(),r=await app.authenticated('/sessions/runtime/events',{mode:'sessions',sessionIds:[id]},{ttl:2});assert.equal(r.status,200);
   const reader=r.body.getReader(),next=reader.read();
   await app.control('publishForeign',{type:'session-updated',id,revision:'foreign-app'});
   await app.control('publish',{type:'session-updated',id:'https://fixture.example/other-session',revision:'foreign-id'});
   await app.control('publish',{type:'session-updated',id,revision:'exact-positive'});
   const chunk=await next,text=new TextDecoder().decode(chunk.value);assert.ok(text.includes('exact-positive'));assert.ok(!text.includes('foreign'));
   assert.equal((await reader.read()).done,true);assert.ok(Date.now()-started<4000);await reader.cancel();
   await wait(async()=>(await app.control('status')).active===0);
  });
  run.manifest.browserLifecycle=await page.evaluate(()=>window.fixtureStats);await run.save();
 }finally{await context.close();await browser.close();}
 return {webhook};
}
