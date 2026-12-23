#!/usr/bin/env node
// The dash's Sessions tab and the Loops view's controls in real Chromium,
// against fake pi-daemons: the agents that stopped short (why, their last
// words, Continue, Reply, Leave), selection, a change to one session and to many
// (model, thinking, context limit, visual thoughts, compact), registering
// sessions with Cacophony and deregistering them, the second press a large
// change wants, a message for the selection, stop, rename and archive, the
// filter and a rule in it, Undo, stopping a loop and resuming a goal, and the phone layout.
//
// Never touches live fleet data: the only daemons the dash knows are the
// fixture's, and a route handler fails the run if a change would address
// anything else. Requires Playwright (PLAYWRIGHT_MODULE / NODE_PATH; optional
// PLAYWRIGHT_CHROMIUM executable), `cargo build --example fake_paratenic`,
// and a built ag (AG_TEST_BIN, AG_FAKE_BIN override the debug binaries).
// Screenshots go to AG_SESSIONS_QA_OUT.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const repo=path.resolve(import.meta.dirname,'..');
const root=await mkdtemp(path.join(os.tmpdir(),'ag-sessions-browser-'));
const out=path.resolve(process.env.AG_SESSIONS_QA_OUT||await mkdtemp(path.join(os.tmpdir(),'ag-sessions-evidence-')));await mkdir(out,{recursive:true});
let server,fake,browser,exit;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,ms=10000,what='condition'){const end=Date.now()+ms;while(!await fn()){assert.ok(Date.now()<end,what+' timed out');await sleep(50)}}
const firstLine=child=>new Promise((resolve,reject)=>{let text='';child.stdout.on('data',v=>{text+=v;const at=text.indexOf('\n');if(at>=0)resolve(text.slice(0,at))});child.once('exit',code=>reject(new Error('exited '+code)));child.once('error',reject)});
try{
  // Three fake pi-daemons whose sessions have models, context use, visual thoughts and loops.
  fake=spawn(process.env.AG_FAKE_BIN||path.join(repo,'ag/target/debug/examples/fake_paratenic'),['0','--switchboard'],{stdio:['ignore','pipe','inherit']});
  const fixture=JSON.parse(await firstLine(fake));
  assert.equal(fixture.switchboard.length,3);
  const token=path.join(root,'token');await writeFile(token,fixture.token+'\n',{mode:0o600});
  const ssh=path.join(root,'ssh');await writeFile(ssh,"#!/bin/sh\necho 'Connection refused' >&2\nexit 255\n",{mode:0o700});
  // The Switchboard is served too (every tab of the dash is on show): a quiet Pulse server.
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
  const read=async()=>(await fetch(origin+'/api/sessions?fresh=1')).json();
  const of=(b,title)=>b.sessions.find(s=>s.title===title);
  const fixtureHosts=new Set(fixture.switchboard.map(n=>n.name));

  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM?{executablePath:process.env.PLAYWRIGHT_CHROMIUM}:{})});
  const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'UTC',colorScheme:'dark'}),page=await context.newPage();
  const pageErrors=[],sent=[];page.on('pageerror',error=>pageErrors.push(error.message));
  // (A rule half typed is answered with a 400 that says what is missing.)
  page.on('console',m=>{if(m.type()==='error'&&!m.location().url.includes('/api/sessions/match?'))pageErrors.push(m.text())});
  // Every change, before it leaves the browser: only the fixture's sessions.
  const guard=async route=>{
    const request=route.request();if(request.method()!=='POST')return route.continue();
    const body=JSON.parse(request.postData()||'{}');
    for(const key of [...(body.sessions||[]),...(body.agent?[body.agent]:[])])assert.ok(fixtureHosts.has(key.split('/')[0]),'a change for a session outside the fixture: '+key);
    sent.push({path:new URL(request.url()).pathname,...body});
    return route.continue();
  };
  await page.route('**/api/sessions/**',guard);await page.route('**/api/loops/**',guard);
  const shot=async(name,target=page)=>{await sleep(180);await target.screenshot({path:path.join(out,name+'.png')})};
  // The bare address opens on Sessions.
  await page.goto(ready.url);
  const rows=page.locator('#ss-list .sr');
  await rows.nth(14).waitFor();
  const row=title=>page.locator('#ss-list .sr',{has:page.locator('.st b',{hasText:new RegExp('^'+title+'$')})});
  const picked=()=>page.evaluate(()=>[...document.querySelectorAll('#ss-list .sr[aria-selected="true"] .st b')].map(b=>b.textContent));
  const result=()=>page.locator('#ss-edit .se-res b').textContent();
  const done=async text=>{await page.waitForFunction(t=>document.querySelector('#ss-edit .se-res b')?.textContent===t,text).catch(async()=>assert.fail(`expected "${text}": ${await page.locator('#ss-edit').innerText()}`));await sleep(120)};
  const seg=(group,value)=>page.locator(`#ss-edit .seg[aria-label="${group}"] button[data-v="${value}"]`);
  const apply=page.locator('#ss-edit .se-apply .primary');

  // ---- the list: every live session, by node, with what it runs on.
  assert.equal(await rows.count(),15);
  assert.match(await page.textContent('#ss-status'),/^15 sessions · 6 working$/);
  await row('scheduler').locator('.sk').click();
  await page.click('#ss-recent');
  assert.equal(await rows.count(),14);
  assert.equal(await row('scheduler').count(),0);
  assert.equal(await page.textContent('#ss-status'),'14 of 15 sessions');
  assert.ok(await page.locator('#ss-edit').isHidden(),'a hidden selection is cleared');
  await page.click('#ss-all');
  assert.equal(await rows.count(),15);
  assert.equal(await row('scheduler').count(),1);
  assert.deepEqual(await page.locator('#ss-list .sn .node').allTextContents(),['juno','lyra','vega']);
  assert.equal((await row('gallery').locator('.smd').textContent()).trim(),'claude-fable-5.2','one provider: its name is left out');
  assert.equal(await row('gallery').locator('.sth').textContent(),'xhigh');
  assert.equal(await row('gallery').locator('.cn').textContent(),'412k of 500k');
  assert.equal(await row('gallery').locator('.stt').textContent(),'on · ink and wash on warm paper');
  assert.equal(await row('web-client').locator('.cn .own').textContent(),'300k','its own limit is marked');
  assert.equal(await row('cache').locator('.cn').textContent(),'– of 500k','just compacted');
  assert.equal(await row('gallery').locator('.sca').textContent(),'gallery · 7c1e52d09ab4','a visitor: its project and id');
  assert.equal(await row('gallery').locator('.sca').getAttribute('title'),'visiting-7c1e52d09ab4 in gallery');
  assert.equal(await row('vega-ctrl').locator('.sca').textContent(),'fleet · managed',"Cacophony's own agent");
  assert.equal(await row('transcriber').locator('.sca').textContent(),'deregistered');
  assert.equal(await row('notes').locator('.sca').textContent(),'–');
  assert.ok(await row('gallery').locator('.st.working').count(),'working is marked');
  assert.equal(await page.locator('#ss-edit').isHidden(),true,'no panel until something is selected');
  for(const cell of await page.locator('#ss-list .sr > :not(.sx), #ss-list .sx > *').all()){const box=await cell.boundingBox();assert.ok(box&&box.x+box.width<=1440,'a cell is off the page')}
  const tops=await rows.evaluateAll(list=>list.map(r=>[...r.querySelectorAll('.sk,.st,.sv,.sc')].map(c=>Math.round(c.getBoundingClientRect().top+c.getBoundingClientRect().height/2-r.getBoundingClientRect().top-r.getBoundingClientRect().height/2))));
  assert.ok(tops.every(row=>row.every(dy=>Math.abs(dy)<=3)),'a row is one line: '+JSON.stringify(tops[0]));
  await shot('sessions-dark-1440x900');

  // ---- the agents that stopped short, above the table.
  const stops=page.locator('#ss-list .zr'),stop=title=>page.locator('#ss-list .zr',{has:page.locator('.zt b',{hasText:new RegExp('^'+title+'$')})});
  const groups=async()=>(await page.locator('#ss-list .zh').allTextContents()).map(t=>t.trim());
  assert.deepEqual(await stops.locator('.zt b').allTextContents(),['transcriber','cache','synth','notes','tui-client'],'failed runs, one stopped part-way, then those that asked; the latest first');
  assert.deepEqual(await groups(),['Stopped3Continue 2','Asked you2']);
  assert.equal(await stop('transcriber').locator('.zy').textContent(),"It couldn't renew its sign-in");
  assert.match(await stop('transcriber').locator('.zy').getAttribute('title'),/Lock file is already being held/);
  assert.equal(await stop('synth').locator('q').textContent(),'Halfway through the rename: 14 of 31 files are done.');
  assert.equal(await stop('notes').locator('q').textContent(),'Which one do you prefer for the phone?');
  const before=sent.length;
  await stop('cache').getByRole('button',{name:'Choose model'}).click();
  assert.deepEqual(await picked(),['cache']);
  assert.ok(await page.locator('#ss-edit select').evaluate(e=>e===document.activeElement),'its model is chosen in the panel');
  await stop('notes').getByRole('button',{name:'Reply'}).click();
  assert.deepEqual(await picked(),['notes']);
  assert.ok(await page.locator('#ss-edit textarea').evaluate(e=>e===document.activeElement),'the answer is typed in the panel');
  assert.equal(sent.length,before,'neither told an agent anything');
  await page.locator('#ss-edit .se-close').click();
  await stop('tui-client').getByRole('button',{name:'Leave'}).click();
  await stop('tui-client').waitFor({state:'detached'});
  assert.equal(await page.textContent('#toast'),'Left tui-client');
  await stop('transcriber').getByRole('button',{name:'Continue'}).click();
  await stop('transcriber').waitFor({state:'detached'});
  assert.deepEqual([sent.at(-1).action,sent.at(-1).sessions],['continue',['lyra/chord-d3']]);
  assert.ok(await row('transcriber').locator('.st.working').count(),'it goes on');
  assert.deepEqual(await groups(),['Stopped2','Asked you1'],'one left that needs a push: its own button is enough');
  assert.equal(sent.length,before+2);

  // ---- one session: a model and a thinking level.
  await row('planner').locator('.st').click();
  assert.deepEqual(await picked(),['planner']);
  assert.equal(await page.locator('#ss-edit .se-head b').textContent(),'planner');
  assert.equal(await apply.isDisabled(),true,'nothing to apply yet');
  assert.deepEqual(await page.locator('#ss-edit .seg[aria-label="Thinking level"] button').allTextContents(),['off','low','med','high','xhigh','max'],'the levels its model has');
  assert.ok(await seg('Thinking level','high').evaluate(b=>b.classList.contains('cur')),'what it has now is marked');
  await page.selectOption('#ss-edit select','github-copilot/gpt-6.1-terra');
  assert.deepEqual(await page.locator('#ss-edit .seg[aria-label="Thinking level"] button').allTextContents(),['off','min','low','med','high','xhigh'],'the levels the chosen model has');
  await seg('Thinking level','low').click();
  assert.equal((await row('planner').locator('.smd').textContent()).trim(),'gpt-6.1-terra','the row shows what it will be');
  assert.ok(await row('planner').locator('.smd.next').count());
  assert.equal(await apply.textContent(),'Apply');
  await apply.click();await done('Changed planner');
  let board=await read();
  assert.deepEqual([of(board,'planner').model,of(board,'planner').thinking],['github-copilot/gpt-6.1-terra','low']);
  assert.equal(await row('planner').locator('.sth').textContent(),'low');
  assert.equal(await apply.isDisabled(),true,'the change is done with');
  assert.deepEqual(await picked(),['planner'],'the selection stays');

  // ---- a node's sessions: visual thoughts and a limit, some refused.
  await page.locator('#ss-list .sn',{hasText:'lyra'}).locator('.sk').check();
  assert.equal((await picked()).length,9);
  await row('planner').locator('.sk').uncheck();
  assert.equal(await page.locator('#ss-edit .se-head b').textContent(),'8 sessions');
  assert.equal(await page.locator('#ss-edit .se-head span').textContent(),'lyra');
  await seg('Visual thoughts','off').click();
  await page.fill('#ss-edit input[aria-label="Context limit"]','12');
  assert.equal(await apply.isDisabled(),true);assert.equal(await result(),'A limit is at least 20k');
  await page.fill('#ss-edit input[aria-label="Context limit"]','450k');
  assert.equal(await row('renderer').locator('.cn').textContent(),'450k');
  assert.equal(await row('renderer').locator('.stt').textContent(),'off');
  await shot('sessions-edit-dark-1440x900');
  assert.equal(await apply.textContent(),'Apply to 8 sessions');
  await apply.click();
  // Three of them run a model whose window is 400k or less: said, per session.
  await done('4 of 16 refused');
  assert.match(await page.locator('#ss-edit .se-res div').first().textContent(),/^lyra-health-0 · \/context 450000: A context limit for /);
  board=await read();
  assert.equal(of(board,'renderer').context.limit,450000);
  assert.equal(of(board,'renderer').thoughts.choice,'off');
  assert.equal(of(board,'transcriber').context.limit,undefined);
  assert.equal(await apply.isDisabled(),false,'a change that was partly refused is kept');
  await shot('sessions-refused-dark-1440x900');
  await page.locator('#ss-edit .se-apply .ghost').click();
  assert.equal(await apply.isDisabled(),true);

  // ---- Cacophony: who is an agent, registering the ones that are not, and deregistering.
  await page.keyboard.press('Escape');
  const field=name=>page.locator('#ss-edit .sf',{has:page.locator('.label',{hasText:name})});
  await row('planner').locator('.st').click();
  assert.equal(await page.locator('#ss-edit .sf .id').textContent(),'planning · visiting-03fa91b6c2de');
  assert.equal(await field('Cacophony').locator('.label span').textContent(),'visiting');
  await row('notes').locator('.st').click();await row('synth').locator('.sk').check();
  assert.equal(await field('Cacophony').locator('.label span').textContent(),'not registered');
  assert.equal(await page.locator('#ss-edit .sf .id').isVisible(),false);
  await seg('Cacophony','register').click();
  assert.equal((await row('notes').locator('.sca').textContent()).trim(),'register');
  await apply.click();await done('Changed 2 sessions');
  assert.equal(await row('notes').locator('.sca').textContent(),'demo · h3');
  assert.match(await page.locator('#ss-edit .se-res span').first().textContent(),/^Registered as Cacophony visiting agent visiting-/);
  // Deregistered: the row says so; Cacophony's own agent is left alone.
  await row('synth').locator('.sk').uncheck();await row('vega-ctrl').locator('.sk').check();
  assert.equal(await field('Cacophony').locator('.label span').textContent(),'1 visiting · 1 managed');
  await seg('Cacophony','deregister').click();
  await shot('sessions-cacophony-dark-1440x900');
  await apply.click();await done('1 of 2 refused');
  assert.equal(await page.locator('#ss-edit .se-res div').first().textContent(),'vega-ctrl · /caco-agent-deregister: a managed Cacophony agent is not deregistered here');
  assert.deepEqual([sent.at(-1).cacophony,sent.at(-1).sessions.length],['deregister',2]);
  await page.locator('#ss-edit .se-apply .ghost').click();
  assert.equal(await row('notes').locator('.sca').textContent(),'deregistered');
  assert.equal(await row('vega-ctrl').locator('.sca').textContent(),'fleet · managed');

  // ---- a message for the selection.
  await page.keyboard.press('Escape');
  assert.deepEqual(await picked(),[]);assert.equal(await page.locator('#ss-edit').isHidden(),true);
  await row('gallery').locator('.st').click();
  await row('planner').locator('.st').click({modifiers:['Shift']});
  assert.deepEqual(await picked(),['gallery','notes','planner'],'shift takes the range');
  await row('notes').locator('.st').click({modifiers:['Control']});
  await row('planner').locator('.st').click({modifiers:['Control']});
  await row('ideas').locator('.st').click({modifiers:['Control']});
  assert.deepEqual(await picked(),['ideas','gallery'],'ctrl adds and removes one');
  const send=page.locator('#ss-edit .se-msg .primary');
  assert.equal(await send.isDisabled(),true);
  await page.fill('#ss-edit textarea','Wrap up what you are doing and commit.');
  assert.equal((await send.textContent()).trim(),'Send to 2');
  await seg('A working agent reads it','queue').click();
  await shot('sessions-message-dark-1440x900');
  await send.click();await done('Sent to 2 sessions');
  assert.deepEqual([sent.at(-1).action,sent.at(-1).text,sent.at(-1).when_busy,sent.at(-1).sessions.length],['message','Wrap up what you are doing and commit.','queue',2]);
  assert.equal(await page.inputValue('#ss-edit textarea'),'','what was sent is cleared');
  // A mistyped command is no message.
  await page.fill('#ss-edit textarea','/thoughs off');await send.click();await done('2 of 2 refused');
  assert.match(await page.locator('#ss-edit .se-res div').first().textContent(),/\/thoughs is not a command in that session$/);
  await page.fill('#ss-edit textarea','');

  // ---- stop, rename, archive.
  const act=name=>page.locator(`#ss-edit .se-acts button[data-act="${name}"]`);
  await act('stop').click();
  assert.equal((await act('stop').textContent()).trim(),'Stop 2?');
  assert.equal(sent.filter(s=>s.action==='stop').length,0,'nothing is sent on the first press');
  await act('stop').click();await done('Stopped 2 sessions');
  assert.equal(await row('gallery').locator('.st.working').count(),0);
  assert.equal(await act('stop').isDisabled(),true,'neither is working now');
  await row('ideas').locator('.st').click();
  await page.locator('#ss-edit .se-head button[aria-label="Rename"]').click();
  await page.fill('#ss-edit .se-head input','ideas for spring');await page.keyboard.press('Enter');
  await done('Renamed ideas');
  await row('ideas for spring').waitFor();
  assert.deepEqual(await picked(),['ideas for spring']);
  await act('archive').click();assert.equal((await act('archive').textContent()).trim(),'Archive?');
  await act('archive').click();
  await page.waitForFunction(()=>document.querySelectorAll('#ss-list .sr').length===14);
  assert.equal(await page.textContent('#toast'),'Archived ideas for springUndo');
  await page.locator('#toast button').click();
  await row('ideas for spring').waitFor();
  assert.equal(await page.textContent('#toast'),'Put back ideas for spring');
  await row('ideas for spring').locator('.st').click();
  await act('archive').click();await act('archive').click();
  await page.waitForFunction(()=>document.querySelectorAll('#ss-list .sr').length===14);
  assert.equal(await page.locator('#ss-edit').isHidden(),true,'nothing is selected any more');

  // ---- light.
  await page.waitForFunction(()=>document.getElementById('toast').hidden,null,{timeout:15000});
  await page.locator('#theme').click();
  await row('reviewer').locator('.st').click();await row('usage').locator('.sk').check();
  await seg('Thinking level','high').click();
  await shot('sessions-light-1440x900');
  await page.locator('#theme').click();await page.locator('#ss-edit .se-apply .ghost').click();await page.keyboard.press('Escape');

  // ---- every session: a second press. Registering all of them leaves the agents as they are.
  await page.keyboard.press('Control+a');
  assert.equal((await picked()).length,14);
  await seg('Cacophony','register').click();
  await apply.click();
  assert.equal(await apply.textContent(),'Confirm: change 14 sessions');
  assert.equal(sent.filter(s=>s.cacophony==='register'&&s.sessions.length===14).length,0,'nothing is sent on the first press');
  await apply.click();await done('Changed 14 sessions');
  assert.equal(sent.at(-1).sessions.length,14);
  board=await read();
  assert.ok(board.sessions.every(s=>s.cacophony&&s.cacophony.kind!=='deregistered'),'all are agents now');
  // One session, compacted now.
  await page.keyboard.press('Escape');
  await row('usage').locator('.st').click();
  await page.locator('#ss-edit button',{hasText:'Compact now'}).click();
  assert.equal((await row('usage').locator('.cn').textContent()).trim(),'compact');
  await apply.click();await done('Changed usage');
  assert.equal(await row('usage').locator('.cn').textContent(),'– of 240k');
  assert.equal(sent.at(-1).compact,true);

  // ---- a rule in the filter: the terms, what it picks, all of it selected, and Undo.
  const box=page.locator('#ss-filter'),bar=page.locator('#ss-list .zq');
  await box.focus();
  await bar.getByRole('button',{name:'model:',exact:true}).click();
  assert.equal(await box.inputValue(),'model:');
  await page.waitForFunction(()=>document.querySelector('#ss-list .zq.bad')?.textContent==='invalid input: model: what?'||/what/.test(document.querySelector('#ss-list .zq.bad')?.textContent||''));
  await box.fill('model:fable -state:working');
  await page.waitForFunction(()=>/^[1-9]\d* session/.test(document.querySelector('#ss-list .zq b')?.textContent||''));
  const ruled=await page.evaluate(()=>[...document.querySelectorAll('#ss-list .sr')].map(r=>[r.querySelector('.st b').textContent,r.querySelector('.smd').textContent.trim(),!!r.querySelector('.st.working')]));
  assert.ok(ruled.length>1&&ruled.every(([,model,working])=>/fable/.test(model)&&!working),JSON.stringify(ruled));
  await bar.getByRole('button',{name:`Select all ${ruled.length}`}).click();
  assert.equal((await picked()).length,ruled.length);
  await shot('sessions-rule-dark-1440x900');
  await seg('Thinking level','low').click();await apply.click();await done(`Changed ${ruled.length} sessions`);
  assert.equal(await row(ruled[0][0]).locator('.sth').textContent(),'low');
  await page.locator('#ss-edit .se-res').getByRole('button',{name:'Undo'}).click();
  await done(`Put back ${ruled.length} sessions`);
  assert.notEqual(await row(ruled[0][0]).locator('.sth').textContent(),'low');
  await box.fill('');await page.keyboard.press('Escape');await page.keyboard.press('Escape');

  // ---- the filter.
  await page.fill('#ss-filter','terra');
  assert.deepEqual(await page.locator('#ss-list .sr .st b').allTextContents(),['lyra-health-0','synth','transcriber','planner']);
  await page.fill('#ss-filter','7c1e52');
  assert.deepEqual(await page.locator('#ss-list .sr .st b').allTextContents(),['gallery'],'an agent is found by its id');
  await page.fill('#ss-filter','nothing like this');
  assert.equal(await page.locator('#ss-list .empty strong').textContent(),'No session matches');
  await page.fill('#ss-filter','');

  // ---- the Loops view: stop a loop (two presses), resume a paused goal.
  await page.locator('#tab-loops').click();
  const loop=text=>page.locator('#loops .lrow',{hasText:text});
  await loop('Review queue').waitFor();
  assert.equal(await loop('drains within a minute').locator('.next').textContent(),'paused');
  await shot('loops-controls-dark-1440x900');
  await loop('Review queue').locator('.act button').click();
  assert.equal(await loop('Review queue').locator('.act button').textContent(),'Stop?');
  assert.equal(sent.filter(s=>s.path==='/api/loops/send').length,0);
  await loop('Review queue').locator('.act button').click();
  await until(async()=>await loop('Review queue').count()===0,10000,'the stopped loop to go');
  assert.deepEqual([sent.at(-1).agent,sent.at(-1).number,sent.at(-1).action],['lyra/chord-d4',1,'stop']);
  await loop('drains within a minute').locator('.act button',{hasText:'Resume'}).click();
  await until(async()=>await loop('drains within a minute').locator('.next.paused').count()===0,10000,'the goal to resume');
  assert.equal(await loop('drains within a minute').locator('.act button',{hasText:'Resume'}).count(),0);

  // ---- a phone: two lines a session, the panel over the list.
  const phone=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,hasTouch:true,isMobile:true,timezoneId:'UTC',colorScheme:'dark'}),small=await phone.newPage();
  small.on('pageerror',error=>pageErrors.push(error.message));small.on('console',m=>{if(m.type()==='error')pageErrors.push(m.text())});
  await small.route('**/api/sessions/**',guard);
  await small.goto(ready.url+'#sessions');
  const srow=title=>small.locator('#ss-list .sr',{has:small.locator('.st b',{hasText:new RegExp('^'+title+'$')})});
  await srow('gallery').waitFor();
  const overflow=()=>small.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
  assert.equal(await overflow(),0,'the page does not scroll sideways');
  for(const r of await small.locator('#ss-list .sr').all()){const box=await r.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=390,'a row is wider than the phone')}
  assert.equal(await srow('gallery').locator('.st small').textContent(),'gallery','its Cacophony project follows the title');
  assert.equal(await srow('gallery').locator('.sca').isVisible(),false);
  await shot('sessions-phone-390x844',small);
  await srow('gallery').locator('.sk').tap();await srow('notes').locator('.sk').tap();
  assert.equal(await small.textContent('#ss-count'),'2 selected');
  assert.equal(await small.locator('#ss-edit').isVisible(),false,'the list stays until the panel is asked for');
  await shot('sessions-phone-selected-390x844',small);
  await small.locator('#ss-change').tap();
  await small.locator('#ss-edit .se-head b').waitFor();
  assert.equal(await small.locator('#ss-list').isVisible(),false);
  await small.locator('#ss-edit .seg[aria-label="Visual thoughts"] button[data-v="auto"]').tap();
  for(const control of await small.locator('#ss-edit button:visible, #ss-edit select, #ss-edit input:visible, #ss-edit textarea').all()){
    const box=await control.boundingBox();assert.ok(box&&box.height>=34,'a control is too small to press: '+await control.evaluate(e=>e.outerHTML.slice(0,80)));
    assert.ok(box.x>=0&&box.x+box.width<=390,'a control is off the phone');
  }
  assert.equal(await overflow(),0);
  await shot('sessions-phone-edit-390x844',small);
  await small.locator('#ss-edit .se-apply .primary').tap();
  await small.waitForFunction(()=>document.querySelector('#ss-edit .se-res b')?.textContent==='Changed 2 sessions');
  await small.locator('#ss-edit .se-back button').tap();
  assert.equal(await small.locator('#ss-list').isVisible(),true);
  assert.equal(await srow('gallery').locator('.stt').textContent(),'auto · ink and wash on warm paper');
  // A row opens its own panel.
  await small.keyboard.press('Escape');
  await srow('cache').locator('.st').tap();
  assert.equal(await small.locator('#ss-edit .se-head b').textContent(),'cache');
  await phone.close();

  assert.deepEqual(pageErrors,[],'page errors');
  assert.equal(errors.includes('panicked'),false,errors);
  // Leaving the tab closes its stream; the dash stops reading and shuts down cleanly.
  await page.locator('#tab-health').click();
  server.kill('SIGTERM');let timer;
  try{await Promise.race([exit,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('dash shutdown timed out')),6000)})])}finally{clearTimeout(timer)}
  // What was sent, without what a message said.
  const commands=sent.map(s=>{
    const what=s.path.endsWith('/loops/send')?`loop ${s.action} #${s.number}`:s.action?`${s.action}${s.when_busy?' '+s.when_busy:''}`:
      ['model','thinking','context','thoughts','thoughts_style','cacophony','compact'].filter(k=>s[k]!==undefined).map(k=>`${k}=${s[k]}`).join(' ');
    return`${what} → ${s.sessions?.length??1}`;
  });
  await writeFile(path.join(out,'receipt.json'),JSON.stringify({ok:true,source:'isolated ag + fake pi-daemons + Chromium',commands,pageErrors,cleanExit:server.exitCode===0,
    states:['dark','light','390x844','list','all and recent','one session','a node','refused','register','deregister','second press','message','queue','stop','rename','archive','filter','loop stop','goal resume','phone list','phone selection','phone panel']},null,2));
  console.log(JSON.stringify({ok:true,evidence:out,commands:sent.length}));
}catch(error){
  console.error(error);process.exitCode=1;
}finally{
  await browser?.close().catch(()=>{});if(server&&server.exitCode===null){server.kill('SIGKILL');await exit?.catch(()=>{})}
  fake?.kill('SIGKILL');
  if(!out.startsWith(root+path.sep))await rm(root,{recursive:true,force:true});
}
