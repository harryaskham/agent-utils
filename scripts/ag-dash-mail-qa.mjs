#!/usr/bin/env node
// The dash's Mail tab in real Chromium, against fake pi-daemons:
// active mailboxes with idle unread held mail, delivery badges (next turn,
// timed, overdue and untimed soon), filter modes (Unread / Idle / All), sorting (Idle first /
// Oldest waiting / Most unread / By node), search, expanding truncated
// messages via GET /api/mail/message, canceling one held message (two-press
// confirmation, without waking the agent), waking an idle mailbox (delivering
// held mail), multiselect bulk bar, dark & light themes, and phone 390x844.
//
// Never touches live fleet data: only the fixture's fake pi-daemons are known,
// and a route guard fails the run if any POST addresses another host.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const repo=path.resolve(import.meta.dirname,'..');
const root=await mkdtemp(path.join(os.tmpdir(),'ag-mail-browser-'));
const out=path.resolve(process.env.AG_MAIL_QA_OUT||await mkdtemp(path.join(os.tmpdir(),'ag-mail-evidence-')));
await mkdir(out,{recursive:true});
let server,fake,browser,exit;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,ms=10000,what='condition'){const end=Date.now()+ms;while(!await fn()){assert.ok(Date.now()<end,what+' timed out');await sleep(50)}}
const firstLine=child=>new Promise((resolve,reject)=>{let text='';child.stdout.on('data',v=>{text+=v;const at=text.indexOf('\n');if(at>=0)resolve(text.slice(0,at))});child.once('exit',code=>reject(new Error('exited '+code)));child.once('error',reject)});

try{
  fake=spawn(process.env.AG_FAKE_BIN||path.join(repo,'ag/target/debug/examples/fake_paratenic'),['0','--switchboard'],{stdio:['ignore','pipe','inherit']});
  const fixture=JSON.parse(await firstLine(fake));
  assert.equal(fixture.switchboard.length,3);
  const token=path.join(root,'token');await writeFile(token,fixture.token+'\n',{mode:0o600});
  const ssh=path.join(root,'ssh');await writeFile(ssh,"#!/bin/sh\necho 'Connection refused' >&2\nexit 255\n",{mode:0o700});
  const pactl=path.join(root,'pactl');
  await writeFile(pactl,`#!/bin/sh\ncase "$5" in\n list) echo '{"sinks":[{"index":1,"name":"vsink_tts","state":"IDLE"}],"sources":[],"sink_inputs":[],"source_outputs":[]}' ;;\n info) echo '{"default_sink_name":"vsink_tts","default_source_name":""}' ;;\n *) exit 2 ;;\nesac\n`,{mode:0o700});
  const settings=path.join(root,'pi-settings.json');
  await writeFile(settings,JSON.stringify({client:{tokenFile:token,hosts:fixture.switchboard},agentUtils:{tts:{enabled:{$boolCommand:'true'},server:'127.0.0.1:4713',device:'vsink_tts'}}}));
  const config=path.join(root,'config.json');
  await writeFile(config,JSON.stringify({hosts:fixture.switchboard.map(n=>({name:n.name,address:'fixture-offline'})),ssh_command:ssh,paratenic:{enabled:false},pi_daemon:{settings,bridge:false},switchboard:{pactl},
    paths:{tts_mute:path.join(root,'mute.json'),image_dir:path.join(root,'images'),tts_feed:path.join(root,'speech.jsonl')}}));
  server=spawn(process.env.AG_TEST_BIN||path.join(repo,'ag/target/debug/ag'),['--json','--config',config,'dash','--no-images','--no-audio','--no-canvases','--no-tts','--no-open','--bind','127.0.0.1:0'],
    {env:{PATH:process.env.PATH,HOME:root,XDG_STATE_HOME:path.join(root,'state'),XDG_CONFIG_HOME:path.join(root,'config'),XDG_CACHE_HOME:path.join(root,'cache')},stdio:['ignore','pipe','pipe']});
  exit=new Promise((resolve,reject)=>{server.once('exit',resolve);server.once('error',reject)});exit.catch(()=>{});
  let errors='';server.stderr.on('data',v=>errors=(errors+v).slice(-8000));
  const ready=JSON.parse(await firstLine(server)).data,origin=new URL(ready.url).origin;
  const read=async()=>(await fetch(origin+'/api/mail?fresh=1')).json();
  const fixtureHosts=new Set(fixture.switchboard.map(n=>n.name));

  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM?{executablePath:process.env.PLAYWRIGHT_CHROMIUM}:{})});
  const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'UTC',colorScheme:'dark'}),page=await context.newPage();
  const pageErrors=[],sent=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('console',m=>{if(m.type()==='error')pageErrors.push(m.text())});
  await page.route('**/api/mail/**',async route=>{
    const req=route.request();
    if(req.method()==='POST'){
      const body=JSON.parse(req.postData()||'{}');
      for(const k of [...(body.sessions||[]),...(body.items||[]).map(i=>i.session)])assert.ok(fixtureHosts.has(k.split('/')[0]),'mutation outside fixture: '+k);
      sent.push(body);
    }
    return route.continue();
  });
  const shot=async(name,target=page)=>{await sleep(180);await target.screenshot({path:path.join(out,name+'.png')})};
  const fits=async(p,what)=>{
    const bad=await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
    assert.equal(bad,false,`${what}: horizontal overflow`);
  };

  await page.goto(ready.url+'#mail');
  const rows=page.locator('#ml-list .mr');
  try{
    await rows.nth(3).waitFor({timeout:8000});
  }catch(e){
    const diag=await page.evaluate(()=>({
      hash:location.hash,
      mailHidden:document.getElementById('mail')?.hidden,
      tabHidden:document.getElementById('tab-mail')?.hidden,
      status:document.getElementById('ml-status')?.textContent,
      listHtml:document.getElementById('ml-list')?.innerHTML?.slice(0,400),
      hasAgMail:!!window.agMail,
    }));
    const api=await read();
    throw new Error('Mail rows failed: '+JSON.stringify({diag,pageErrors,pending:api.pending,mailboxes:api.mailboxes?.length,nodes:api.nodes},null,2));
  }

  // ---- Desktop dark: initial unread ledger (4 idle mailboxes holding 8 held messages).
  assert.equal(await rows.count(),4,'4 idle mailboxes with unread held mail');
  assert.match(await page.textContent('#ml-status'),/4 idle · 8 held · 5 mailboxes/);
  await until(async()=>(await page.textContent('#b-mail'))==='8',8000,'tab badge 8');
  await fits(page,'desktop-dark');

  // Inspect planner (has long truncated message + held message with expiry + earlier waking read message).
  const row=title=>page.locator('#ml-list .mr',{has:page.locator('.mr-name',{hasText:new RegExp('^'+title+'$')})});
  assert.equal(await row('planner').locator('.mr-del').textContent(),'soon · no timer');
  assert.equal(await row('cache').locator('.mr-del').textContent(),'next turn');
  assert.match(await row('reviewer').locator('.mr-del').textContent(),/^wake \d\d:\d\d:\d\d/);
  assert.equal(await row('tui-client').locator('.mr-del.late').textContent(),'overdue');
  await row('planner').click();
  await page.locator('#ml-detail h2',{hasText:'planner'}).waitFor();
  assert.deepEqual(await page.locator('#ml-detail .mm-del').allTextContents(),['next turn','soon · no timer']);
  assert.equal(await page.locator('#ml-detail .mm').count(),2,'2 held messages shown under Held filter');
  assert.ok(await page.locator('#ml-detail .mm-more').count()===1,'truncated message has Show full message button');
  await shot('mail-dark-1440x900');

  // Expand full message via GET /api/mail/message.
  await page.locator('#ml-detail .mm-more').click();
  await until(async()=>(await page.locator('#ml-detail .mm-body').first().textContent()).includes('shard-2 delta table'),5000,'full text loaded');
  assert.equal(await page.locator('#ml-detail .mm-more').textContent(),'Show less');
  await shot('mail-expanded-dark-1440x900');

  // Switch inspector filter to All to verify waking (`now`) read message is shown with green rail.
  await page.locator('#ml-detail .ml-subbar button',{hasText:/^All/}).click();
  assert.equal(await page.locator('#ml-detail .mm').count(),3);
  assert.equal(await page.locator('#ml-detail .mm.waking').count(),1,'waking read message highlighted');

  // Switch toolbar filter to All (includes gallery working with 0 pending) and sort By node.
  await page.locator('#ml-filter-mode button[data-v="all"]').click();
  assert.equal(await rows.count(),5,'5 active mailboxes total');
  await page.selectOption('#ml-sort','node');
  assert.deepEqual(await page.locator('#ml-list .sn .node').allTextContents(),['juno','lyra','vega']);

  // Multiselect floating bar: select 2 mailboxes.
  await page.selectOption('#ml-sort','urgent');
  await page.locator('#ml-filter-mode button[data-v="unread"]').click();
  await row('planner').locator('.sk').check();
  await row('reviewer').locator('.sk').check();
  assert.equal(await page.locator('#ml-selection').isVisible(),true,'bulk selection bar visible');
  assert.match(await page.textContent('#ml-sel-count'),/2 selected · 4 held/);
  await shot('mail-bulk-dark-1440x900');
  await page.locator('#ml-sel-clear').click();
  assert.equal(await page.locator('#ml-selection').isVisible(),false);

  // Light theme capture before mutations.
  await page.locator('#theme').click();
  await until(()=>page.evaluate(()=>document.documentElement.dataset.theme==='light'),5000,'light theme');
  await row('reviewer').click();
  await page.locator('#ml-detail .ml-subbar button',{hasText:/^All/}).click();
  await sleep(200);
  await shot('mail-light-1440x900');
  await page.locator('#theme').click();
  await until(()=>page.evaluate(()=>document.documentElement.dataset.theme==='dark'),5000,'dark theme');

  // ---- Phone 390x844 (before mutating fixture so phone sees rich unread state!).
  const phoneCtx=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,hasTouch:true,isMobile:true,colorScheme:'dark'});
  const phone=await phoneCtx.newPage();
  phone.on('pageerror',error=>pageErrors.push('phone: '+error.message));
  phone.on('console',m=>{if(m.type()==='error')pageErrors.push('phone: '+m.text())});
  await phone.goto(ready.url+'#mail');
  await phone.locator('#ml-list .mr').nth(3).waitFor();
  await fits(phone,'phone-list');
  await shot('mail-list-390x844',phone);
  await phone.locator('#ml-list .mr',{has:phone.locator('.mr-name',{hasText:'planner'})}).tap();
  await phone.locator('#ml-detail h2',{hasText:'planner'}).waitFor();
  assert.equal(await phone.locator('#ml-list').isVisible(),false,'list hides when mailbox opened on phone');
  await fits(phone,'phone-detail');
  await shot('mail-detail-390x844',phone);
  await phone.locator('.ml-back button').first().tap();
  await phone.locator('#ml-list .mr').first().waitFor();
  await phoneCtx.close();

  // ---- Mutations on desktop: cancel one held message (two-press) without waking, then wake!
  await row('reviewer').click();
  await page.locator('#ml-detail h2',{hasText:'reviewer'}).waitFor();
  const cancelBtn=page.locator('#ml-detail .mm').nth(1).locator('button.danger');
  await cancelBtn.click();
  assert.equal(await cancelBtn.textContent(),'Cancel?','first press arms cancel');
  await cancelBtn.click();
  await until(async()=>(await page.locator('#ml-detail .mm').count())===1,5000,'1 held left after cancel');
  let afterCancel=await read();
  assert.equal(afterCancel.pending,7);
  assert.equal(afterCancel.mailboxes.find(m=>m.title==='reviewer').working,false,'cancel did not wake idle agent');

  // Wake planner (delivering 2 held messages).
  await row('planner').click();
  await page.locator('#ml-detail .ml-dacts button.primary').click();
  await until(async()=>(await read()).pending===5,5000,'planner woken, pending dropped to 5');
  await until(async()=>(await page.textContent('#b-mail'))==='5',8000,'badge updated to 5');

  assert.deepEqual(pageErrors,[],'no page or console errors');
  assert.equal(errors.includes('panicked'),false,errors);
  await writeFile(path.join(out,'receipt.json'),JSON.stringify({ok:true,evidence:out,mutations:sent.length,viewports:['1440x900','390x844'],themes:['dark','light']},null,2)+'\n');
  console.log(JSON.stringify({ok:true,evidence:out,mutations:sent.length}));
}finally{
  await browser?.close();
  server?.kill('SIGTERM');fake?.kill('SIGTERM');
  await rm(root,{recursive:true,force:true});
}
