#!/usr/bin/env node
// The dash's Switchboard tab in real Chromium, against fake pi-daemons and a
// fake pactl: selection (click, ctrl-click, drag), cables to sinks,
// microphones and Off, undo, the hold on large gestures and narrow layouts.
//
// Never touches live fleet data: the only daemons the dash knows are the
// fixture's, and a route handler fails the run if a command would address
// anything else. Requires Playwright (PLAYWRIGHT_MODULE / NODE_PATH; optional
// PLAYWRIGHT_CHROMIUM executable), `cargo build --example fake_paratenic`,
// and a built ag (AG_TEST_BIN, AG_FAKE_BIN override the debug binaries).
// Screenshots go to AG_SWITCHBOARD_QA_OUT.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const repo=path.resolve(import.meta.dirname,'..');
const root=await mkdtemp(path.join(os.tmpdir(),'ag-switchboard-browser-'));
const out=path.resolve(process.env.AG_SWITCHBOARD_QA_OUT||await mkdtemp(path.join(os.tmpdir(),'ag-switchboard-evidence-')));await mkdir(out,{recursive:true});
const SERVER='127.0.0.1:4713';
let server,fake,browser,exit;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,ms=10000){const end=Date.now()+ms;while(!await fn()){assert.ok(Date.now()<end,'condition timed out');await sleep(50)}}
const firstLine=child=>new Promise((resolve,reject)=>{let text='';child.stdout.on('data',v=>{text+=v;const at=text.indexOf('\n');if(at>=0)resolve(text.slice(0,at))});child.once('exit',code=>reject(new Error('exited '+code)));child.once('error',reject)});
try{
  // Three fake pi-daemons with speaking and listening sessions.
  fake=spawn(process.env.AG_FAKE_BIN||path.join(repo,'ag/target/debug/examples/fake_paratenic'),['0','--switchboard'],{stdio:['ignore','pipe','inherit']});
  const fixture=JSON.parse(await firstLine(fake));
  assert.equal(fixture.switchboard.length,3);
  const token=path.join(root,'token');await writeFile(token,fixture.token+'\n',{mode:0o600});
  // The Pulse server as pactl shows it: one agent speaking, one on a call, another client.
  const list={sinks:[{index:1,name:'vsink_tts',description:'Agent TTS',state:'RUNNING'},{index:2,name:'vsink_narrate',state:'IDLE'},{index:3,name:'vsink_focus',state:'IDLE'},{index:4,name:'vsink_call',state:'SUSPENDED'},{index:5,name:'vsink_music',state:'RUNNING'},{index:6,name:'vsink_spare',state:'SUSPENDED'}],
    sources:[{index:10,name:'source.bt',state:'RUNNING'},{index:11,name:'source.phone',state:'SUSPENDED'},{index:12,name:'vsink_music.monitor',state:'IDLE'}],
    sink_inputs:[{driver:'protocol-native.c',sink:1,mute:false,corked:false,properties:{'application.name':'/tts:gallery','application.process.host':'vega'}},{driver:'protocol-native.c',sink:2,properties:{'application.name':'/narrate:renderer','application.process.host':'lyra'}},{driver:'protocol-native.c',sink:5,properties:{'application.name':'player'}}],
    source_outputs:[{driver:'protocol-native.c',source:10,properties:{'application.name':'/call:transcriber','application.process.host':'lyra'}}]};
  const pactl=path.join(root,'pactl');
  await writeFile(pactl,`#!/bin/sh\ncase "$5" in\n list) cat <<'JSON'\n${JSON.stringify(list)}\nJSON\n ;;\n info) echo '{"default_sink_name":"vsink_music","default_source_name":"source.phone"}' ;;\n *) exit 2 ;;\nesac\n`,{mode:0o700});
  const ssh=path.join(root,'ssh');await writeFile(ssh,"#!/bin/sh\necho 'Connection refused' >&2\nexit 255\n",{mode:0o700});
  const settings=path.join(root,'pi-settings.json');
  await writeFile(settings,JSON.stringify({client:{tokenFile:token,hosts:fixture.switchboard},
    agentUtils:{tts:{enabled:{$boolCommand:'true'},server:SERVER,device:'vsink_tts',voices:['en-GB-SoniaNeural','en-US-AvaNeural','en-AU-NatashaNeural'],speed:1.2,
      rewrite:{profile:'tts-friendly',profiles:{summary:{command:"pi -p 'Message:' | speech",description:"a model's one-sentence summary",timeoutMs:15000},poetry:"pi -p 'Update:' | speech",prefix:"{ printf '%s: ' \"$PI_TTS_SESSION_NAME\"; speech; }"}}},narrate:{sink:'vsink_narrate',reasoningSummaries:true},choice:{sink:'vsink_tts'},voice:{aliases:{bt:'source=source.bt sink=vsink_call pan=0',phone:'source=source.phone sink=vsink_call'}}}}));
  const config=path.join(root,'config.json');
  await writeFile(config,JSON.stringify({hosts:fixture.switchboard.map(n=>({name:n.name,address:'fixture-offline'})),ssh_command:ssh,paratenic:{enabled:false},pi_daemon:{settings,bridge:false},switchboard:{pactl},
    paths:{tts_mute:path.join(root,'mute.json'),image_dir:path.join(root,'images'),tts_feed:path.join(root,'speech.jsonl')}}));
  server=spawn(process.env.AG_TEST_BIN||path.join(repo,'ag/target/debug/ag'),['--json','--config',config,'dash','--no-images','--no-audio','--no-canvases','--no-tts','--no-open','--bind','127.0.0.1:0'],
    {env:{PATH:process.env.PATH,HOME:root,XDG_STATE_HOME:path.join(root,'state'),XDG_CONFIG_HOME:path.join(root,'config'),XDG_CACHE_HOME:path.join(root,'cache')},stdio:['ignore','pipe','pipe']});
  exit=new Promise((resolve,reject)=>{server.once('exit',resolve);server.once('error',reject)});exit.catch(()=>{});
  let errors='';server.stderr.on('data',v=>errors=(errors+v).slice(-8000));
  const ready=JSON.parse(await firstLine(server)).data,origin=new URL(ready.url).origin;
  const read=async()=>(await fetch(origin+'/api/switchboard')).json();
  const of=(b,title)=>b.agents.find(a=>a.title===title);
  const sink=c=>c.on?c.port.split('/').pop():'off';
  const fixtureHosts=new Set(fixture.switchboard.map(n=>n.name));

  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM?{executablePath:process.env.PLAYWRIGHT_CHROMIUM}:{})});
  const context=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'UTC',colorScheme:'dark'}),page=await context.newPage();
  const pageErrors=[],sent=[],bodies=[];page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('console',m=>{if(m.type()==='error')pageErrors.push(m.text())});
  // Every command, before it leaves the browser: only the fixture's agents.
  await page.route('**/api/switchboard/**',async route=>{
    const request=route.request();if(request.method()!=='POST')return route.continue();
    const body=JSON.parse(request.postData()||'{}');
    for(const key of body.agents||[])assert.ok(fixtureHosts.has(key.split('/')[0]),'a command for an agent outside the fixture: '+key);
    // A speech change is recorded by its settings' names: never what a prefix says.
    const settings=['tts','narrate'].flatMap(g=>Object.keys(body[g]||{}).map(k=>g+'.'+k)).join(' ');
    sent.push(`${new URL(request.url()).pathname.split('/').pop()} ${body.command||''} ${body.args||''} ${settings} → ${(body.agents||[]).length}${body.exclusive?' exclusive':''}`.replace(/\s+/g,' '));
    bodies.push(body);
    return route.continue();
  });
  await page.goto(ready.url+'#switchboard');
  const rows=page.locator('#sb-agents .sba');
  await rows.nth(14).waitFor();
  const row=title=>page.locator('#sb-agents .sba',{has:page.locator('.nm b',{hasText:new RegExp('^'+title+'$')})});
  const jack=(title,kind)=>row(title).locator(`.jack[data-jack="${kind}"]`);
  const port=(kind,name)=>page.locator(`#sb-${kind} .sbp[data-port$="/${name}"]`);
  const centre=async locator=>{const box=await locator.boundingBox();assert.ok(box,'not on screen: '+locator);return{x:box.x+box.width/2,y:box.y+box.height/2}};
  const glide=async(from,to,steps=10)=>{for(let i=1;i<=steps;i++)await page.mouse.move(from.x+(to.x-from.x)*i/steps,from.y+(to.y-from.y)*i/steps)};
  const pull=async(from,to)=>{const a=await centre(from),b=await centre(to);await page.mouse.move(a.x,a.y);await page.mouse.down();await glide(a,b);return b};
  const settle=async()=>{await page.waitForFunction(()=>!document.getElementById('sb-board').hasAttribute('aria-busy'));await sleep(150)};
  const chosen=()=>page.evaluate(()=>[...document.querySelectorAll('#sb-agents .sba[aria-selected="true"] .nm b')].map(b=>b.textContent));
  const note=()=>page.textContent('#sb-note');

  // The board: every live session in roster order, wired to its sinks.
  let board=await read();
  assert.equal(board.agents.length,15);
  assert.deepEqual(board.agents.slice(0,2).map(a=>a.title),['transcriber','renderer'],'on a call first, then the busiest');
  assert.equal(await rows.count(),15);
  assert.equal(sink(of(board,'ideas').tts),'vsink_focus');
  assert.equal(of(board,'gallery').tts.live,true);
  assert.equal(of(board,'transcriber').call.source,SERVER+'/source.bt');
  assert.ok(await page.locator('#sb-wires path.tts').count()>=8);
  assert.equal(await page.locator('#sb-wires path.mic').count(),1);
  assert.equal(await page.locator('#sb-wires path.assumed').count()>0,true);
  assert.match(await page.textContent('#sb-status'),/^15 agents · \d+ routed · 1 on a call$/);
  await page.screenshot({path:path.join(out,'switchboard-dark-1440x900.png')});

  // Hover: a sink's routes stand out.
  await port('sinks','vsink_focus').hover();
  await until(async()=>await page.locator('#sb-wires path.hot').count()===1);
  await page.screenshot({path:path.join(out,'switchboard-hover-sink.png')});

  // Click, ctrl-click, shift-click, Escape; a sink selects who plays there.
  await row('planner').locator('.nm').click();
  await row('cache').locator('.nm').click({modifiers:['Control']});
  assert.deepEqual(await chosen(),['planner','cache']);
  await page.keyboard.press('Escape');assert.deepEqual(await chosen(),[]);
  await row('renderer').locator('.nm').click();
  await row('ideas').locator('.nm').click({modifiers:['Shift']});
  assert.deepEqual(await chosen(),['renderer','gallery','ideas']);
  await port('sinks','vsink_focus').locator('.pn').click();
  assert.deepEqual(await chosen(),['ideas']);
  await page.keyboard.press('Escape');

  // A filter narrows the selection with the list: nothing hidden stays selected.
  await page.keyboard.press('Control+a');assert.equal((await chosen()).length,15);
  await page.fill('#sb-filter','client');
  assert.deepEqual(await chosen(),['web-client','tui-client']);
  await page.fill('#sb-filter','');assert.deepEqual(await chosen(),['web-client','tui-client']);
  await page.locator('#sb-clear').click();

  // One gesture: drag down three agents, then on to a sink.
  const from=await centre(row('planner').locator('.nm')),to=await centre(row('notes').locator('.nm'));
  await page.mouse.move(from.x,from.y);await page.mouse.down();await glide(from,to,6);
  const dragged=await chosen();assert.deepEqual(dragged,['planner','reviewer','cache','notes']);
  const spot=await centre(port('sinks','vsink_focus'));
  await glide(to,{x:to.x+320,y:to.y});await glide({x:to.x+320,y:to.y},spot);
  assert.equal(await port('sinks','vsink_focus').evaluate(e=>e.classList.contains('drop')),true);
  assert.equal(await page.locator('#sb-wires path.temp').count(),dragged.length*2);
  await page.screenshot({path:path.join(out,'switchboard-cable.png')});
  await page.mouse.up();await settle();
  board=await read();
  for(const title of dragged){assert.equal(sink(of(board,title).tts),'vsink_focus',title);assert.equal(sink(of(board,title).narrate),'vsink_focus',title)}
  assert.match(await note(),/^\/narrate sink=vsink_focus/);assert.equal(await page.locator('#sb-note').getAttribute('class'),'ok');
  await page.screenshot({path:path.join(out,'switchboard-routed.png')});
  // Undo puts every one of them back, the silent ones silent.
  await page.locator('#sb-undo').click();await settle();
  board=await read();
  for(const title of dragged)assert.notEqual(sink(of(board,title).tts),'vsink_focus',title);
  assert.equal(sink(of(board,'planner').tts),'vsink_tts');assert.equal(sink(of(board,'planner').narrate),'vsink_narrate');
  await page.locator('#sb-clear').click();

  // A jack: click switches it, a drag to Off cancels, a drag to a sink reroutes.
  await jack('gallery','narrate').click();await settle();
  assert.equal(sink(of(await read(),'gallery').narrate),'off');
  await jack('gallery','narrate').click();await settle();
  assert.equal(sink(of(await read(),'gallery').narrate),'vsink_narrate');
  await pull(jack('cache','tts'),page.locator('#sb-sinks [data-off="sink"]'));await page.mouse.up();await settle();
  assert.equal(sink(of(await read(),'cache').tts),'off');
  // The server's other sinks are a click away.
  assert.equal(await port('sinks','vsink_music').count(),0);
  await page.locator('#sb-sinks [data-more="sink"]').click();
  await pull(jack('cache','tts'),port('sinks','vsink_music'));await page.mouse.up();await settle();
  board=await read();assert.equal(sink(of(board,'cache').tts),'vsink_music');assert.equal(sink(of(board,'cache').narrate),'vsink_narrate','only the channel dragged');
  // A drag that ends nowhere changes nothing.
  const before=sent.length;
  const stray=await centre(jack('cache','tts'));await page.mouse.move(stray.x,stray.y);await page.mouse.down();await glide(stray,{x:stray.x+90,y:stray.y+200});await page.mouse.up();await sleep(200);
  assert.equal(sent.length,before,'a cable dropped on nothing sent a command');
  // A sink dragged onto an agent, and the selection's menus.
  await pull(port('sinks','vsink_focus'),row('notes').locator('.nm'));await page.mouse.up();await settle();
  assert.equal(sink(of(await read(),'notes').tts),'vsink_focus');
  await row('notes').locator('.nm').click();
  await page.selectOption('#sb-do-tts',{label:'→ vsink_tts'});await settle();
  await page.selectOption('#sb-do-narrate','off');await settle();
  board=await read();assert.equal(sink(of(board,'notes').tts),'vsink_tts');assert.equal(sink(of(board,'notes').narrate),'off');
  await page.locator('#sb-clear').click();

  // Microphones: one agent at a time. Plugging bt into gallery hangs transcriber up.
  await pull(jack('gallery','mic'),port('sources','source.bt'));
  assert.equal(await port('sources','source.bt').evaluate(e=>e.classList.contains('drop')),true);
  await page.mouse.up();await settle();
  board=await read();
  assert.equal(of(board,'gallery').call?.alias,'bt');assert.equal(of(board,'transcriber').call,undefined,'the other agent on that microphone was hung up');
  assert.ok(sent.includes('send call bt → 1 exclusive'),sent.join('\n'));
  await page.screenshot({path:path.join(out,'switchboard-on-call.png')});
  // Mute in the row, then the M jack hangs up.
  await row('gallery').locator('[data-verb="mute"]').click();await settle();
  assert.equal(of(await read(),'gallery').call.muted,true);
  await jack('gallery','mic').click();await settle();
  assert.equal(of(await read(),'gallery').call,undefined);
  // A microphone dragged onto an agent, then the cable back to Hang up.
  await pull(port('sources','source.phone'),row('ideas').locator('.nm'));await page.mouse.up();await settle();
  assert.equal(of(await read(),'ideas').call?.alias,'phone');
  await pull(jack('ideas','mic'),page.locator('#sb-sources [data-off="source"]'));await page.mouse.up();await settle();
  assert.equal(of(await read(),'ideas').call,undefined);

  // More than eight agents: held until Send; Escape lets go.
  await row('gallery').locator('.nm').click();await page.keyboard.press('Control+a');
  const held=sent.length;
  await page.selectOption('#sb-do-narrate','on');
  assert.match(await note(),/^\/narrate on for 15 agents\?$/);
  assert.equal(await page.locator('#sb-confirm').isVisible(),true);
  await page.screenshot({path:path.join(out,'switchboard-held.png')});
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#sb-confirm').isVisible(),false);assert.equal(sent.length,held,'a held gesture was sent');
  await row('gallery').locator('.nm').click();await page.keyboard.press('Control+a');
  await page.selectOption('#sb-do-narrate','on');await page.locator('#sb-confirm').click();await settle();
  board=await read();assert.ok(board.agents.every(a=>a.narrate.on),'everyone narrates');
  await page.locator('#sb-undo').click();await settle();
  board=await read();assert.equal(sink(of(board,'notes').narrate),'off','undone: the silent are silent again');
  await page.locator('#sb-clear').click();

  // Speech: how the selection sounds. A row says what is the session's own.
  assert.equal(await row('gallery').locator('.sp').textContent(),'Sonia · narrate both');
  assert.equal(await row('ideas').locator('.sp').textContent(),'Ava · prefix · choices off');
  assert.equal(await row('planner').locator('.sp').count(),0,'nothing of its own: nothing said');
  const panel=page.locator('#sb-speech'),field=(group,label)=>panel.locator(`.${group} .sf`,{has:page.locator('.label',{hasText:new RegExp('^'+label)})});
  const apply=panel.locator('.se-apply .primary');
  // One that speaks and one whose /tts is off: the silent one stays silent.
  await row('ideas').locator('.nm').click();
  await row('web-client').locator('.nm').click({modifiers:['Control']});
  assert.equal(sink(of(await read(),'web-client').tts),'off');
  await page.locator('#sb-do-speech').click();
  assert.equal(await panel.isVisible(),true);
  assert.equal(await field('tts','Voice').locator('.label span').textContent(),'mixed');
  assert.equal(await field('tts','Questions').locator('.label span').textContent(),'mixed');
  assert.equal(await field('tts','Speed').locator('.label span').textContent(),'1.2','the fleet\'s own, where neither chose');
  assert.equal(await field('nar','Tool batches').locator('.label span').textContent(),'before');
  assert.equal(await apply.isDisabled(),true,'nothing to apply yet');
  assert.equal(await field('tts','Suffix').locator('.line button').isHidden(),true,'no suffix to drop');
  assert.equal(await field('tts','Prefix').locator('.line button').isVisible(),true);
  // What cannot be sent is marked, and holds Apply back.
  await field('tts','Voice').locator('input').fill('$HOME');
  assert.equal(await field('tts','Voice').locator('input.bad').count(),1);
  assert.equal(await apply.isDisabled(),true);
  await field('tts','Voice').locator('input').fill('en-AU-NatashaNeural');
  await field('tts','Speed').locator('input').fill('1.2');
  await field('tts','Style').locator('input').fill('auto');
  await field('tts','Prefix').locator('input').fill('Build agent: ');
  await field('tts','Questions').locator('button',{hasText:'Spoken'}).click();
  await field('nar','Tool batches').locator('button',{hasText:'after'}).click();
  await field('nar','Reasoning summaries').locator('button',{hasText:'Off'}).click();
  assert.equal(await apply.textContent(),'Apply to 2 agents');
  assert.equal(await panel.locator('.what').textContent(),'voice · speed · style · prefix · choices · narrate phases · narrate reasoning summaries');
  await sleep(300);await page.screenshot({path:path.join(out,'switchboard-speech.png')});
  await apply.click();await settle();
  assert.equal(await panel.isHidden(),true);
  assert.match(await note(),/^Speech · \d+ sent$/);
  assert.deepEqual(bodies.at(-1),{agents:[of(board,'ideas').key,of(board,'web-client').key],
    tts:{voice:'en-AU-NatashaNeural',speed:1.2,style:'auto',prefix:'Build agent: ',choices:true},narrate:{phases:'after',reasoning_summaries:false}});
  board=await read();
  for(const title of['ideas','web-client']){
    assert.deepEqual(of(board,title).speech,{tts:{voice:'en-AU-NatashaNeural',speed:1.2,style:'auto',prefix:'Build agent: ',choices:true},narrate:{phases:'after',reasoning_summaries:false}},title);
    assert.equal(await row(title).locator('.sp').textContent(),'Natasha · auto · prefix · narrate after no summaries','1.2 is the fleet\'s speed: not said');
  }
  assert.equal(sink(of(board,'ideas').tts),'vsink_focus','it still speaks where it spoke');
  assert.equal(sink(of(board,'web-client').tts),'off','the silent one is silent still');
  assert.equal(of(board,'web-client').narrate.on,true);
  // Rewrite: the profiles this machine's settings name, agent-utils' own first; the fleet's marked.
  await page.locator('#sb-do-speech').click();
  const rewrite=field('tts','Rewrite');
  assert.deepEqual(await rewrite.locator('button').allTextContents(),['off','tts-friendly','poetry','prefix','summary']);
  assert.equal(await rewrite.locator('.label span').textContent(),'tts-friendly','the fleet\'s, where neither chose');
  assert.equal(await rewrite.locator('button.cur').textContent(),'tts-friendly');
  assert.equal(await rewrite.locator('button',{hasText:'summary'}).getAttribute('title'),"a model's one-sentence summary");
  await rewrite.locator('button',{hasText:'summary'}).click();
  assert.equal(await panel.locator('.what').textContent(),'rewrite');
  await sleep(300);await page.screenshot({path:path.join(out,'switchboard-speech-rewrite.png')});
  await apply.click();await settle();
  assert.deepEqual(bodies.at(-1).tts,{rewrite:'summary'});
  board=await read();
  for(const title of['ideas','web-client']){
    assert.equal(of(board,title).speech.tts.rewrite,'summary',title);
    assert.equal(await row(title).locator('.sp').textContent(),'Natasha · auto · prefix · rewrite summary · narrate after no summaries');
  }
  assert.equal(sink(of(board,'web-client').tts),'off','a rewrite profile does not make the silent speak');
  await page.locator('#sb-do-speech').click();
  const priority=field('tts','Priority threshold');
  assert.equal(await priority.locator('button.cur').textContent(),'P3 · All');
  await priority.getByText('P1',{exact:true}).click();
  await page.screenshot({path:path.join(out,'switchboard-priority.png')});
  await apply.click();await settle();
  assert.deepEqual(bodies.at(-1).tts,{priority:'p1'});
  board=await read();
  assert.equal(of(board,'web-client').speech.tts.priority,'p1');
  assert.equal(sink(of(board,'web-client').tts),'off');
  assert.match(await row('ideas').locator('.sp').textContent(),/priority P1/);
  await page.locator('#sb-do-speech').click();
  await priority.getByText('Default',{exact:true}).click();
  await apply.click();await settle();
  assert.equal(of(await read(),'ideas').speech.tts.priority,undefined);
  // The prefix again, dropped for both; Escape closes without sending.
  await page.locator('#sb-do-speech').click();
  assert.equal(await field('tts','Voice').locator('.label span').textContent(),'Natasha');
  assert.equal(await field('tts','Prefix').locator('.label span').textContent(),'Build agent: ');
  await field('tts','Prefix').locator('.line button').click();
  assert.equal(await field('tts','Prefix').locator('input').getAttribute('placeholder'),'None');
  await apply.click();await settle();
  assert.deepEqual(bodies.at(-1).tts,{prefix:''});
  assert.equal(of(await read(),'ideas').speech.tts.prefix,undefined);
  await page.locator('#sb-do-speech').click();
  await field('tts','Speed').locator('input').fill('2');
  const closedAt=sent.length;
  await page.keyboard.press('Escape');
  assert.equal(await panel.isHidden(),true);assert.equal(sent.length,closedAt,'a closed panel sent something');
  assert.deepEqual(await chosen(),['ideas','web-client'],'the selection stands');
  // More than eight agents: Apply is pressed twice.
  await page.keyboard.press('Control+a');
  await page.locator('#sb-do-speech').click();
  await field('nar','Tool batches').locator('button',{hasText:'before'}).click();
  await apply.click();
  assert.equal(await apply.textContent(),'Confirm: 15 agents');assert.equal(sent.length,closedAt,'nothing is sent on the first press');
  await apply.click();await settle();
  assert.equal(sent.at(-1),'set narrate.phases → 15');
  board=await read();
  assert.ok(board.agents.every(a=>a.speech.narrate.phases==='before'),'everyone narrates before');
  assert.equal(sink(of(board,'notes').narrate),'off','and whoever did not narrate does not');
  await page.locator('#sb-clear').click();

  // Defaults: what each is, who follows it, who keeps their own; changing one, and bringing agents back.
  const defs=page.locator('#sb-defs'),line=label=>defs.locator('.df',{has:page.locator('span:first-child',{hasText:new RegExp('^'+label+'$')})});
  await page.locator('#sb-defaults').click();
  assert.equal(await defs.isVisible(),true);
  assert.equal(await defs.locator('.df:not(.head)').count(),16);
  const cells=label=>line(label).evaluate(l=>[...l.children].map(c=>c.textContent));
  assert.deepEqual(await cells('Speak from priority'),['Speak from priority','P3','15 follow','none',''],'nobody has a priority of their own by now');
  assert.deepEqual(await cells('Narrate tool use'),['Narrate tool use','before','0 follow','15 copies','Bring back'],'all fifteen were told before: a changed default would pass them by');
  assert.deepEqual(await cells('Rewrite before speaking'),['Rewrite before speaking','tts-friendly','13 follow','2 differ','Bring back']);
  await line('Rewrite before speaking').locator('.ow').click();
  assert.deepEqual((await defs.locator('.who li').allTextContents()).sort(),['ideassummary','web-clientsummary']);
  await sleep(200);await page.screenshot({path:path.join(out,'switchboard-defaults-dark-1440x900.png')});
  // A default changes for those that follow it; no agent is told anything.
  assert.equal((await cells('Voice'))[1],'one of 3','each has a voice of its own from the settings’ list');
  await line('Speak from priority').locator('.val').click();
  await defs.locator('.dx button',{hasText:'P1'}).click();await settle();
  assert.deepEqual(bodies.at(-1),{tts:{priority:'p1'}});
  assert.equal(JSON.parse(await readFile(settings,'utf8')).agentUtils.tts.priority.threshold,'p1');
  assert.deepEqual((await cells('Speak from priority')).slice(1,3),['P1','15 follow']);
  assert.match(await defs.locator('.foot').textContent(),/^Speak from priority: P1 · on this machine$/);
  await page.locator('#sb-undo').click();await settle();
  assert.equal(JSON.parse(await readFile(settings,'utf8')).agentUtils.tts.priority.threshold,'p3');
  // A name that cannot be one holds Save back; a speed is a number.
  await line('Speed').locator('.val').click();
  const typed=defs.locator('.dx input'),save=defs.locator('.dx .primary');
  assert.equal(await typed.inputValue(),'1.2');assert.equal(await save.isDisabled(),true);
  await typed.fill('9');assert.equal(await save.isDisabled(),true);
  await typed.fill('1.5');await typed.press('Enter');await settle();
  assert.deepEqual(bodies.at(-1),{tts:{speed:1.5}});assert.equal((await cells('Speed'))[1],'1.5×');
  // Two differ: back in one press, and given back by Undo.
  await line('Rewrite before speaking').locator('.back').click();await settle();
  assert.deepEqual(bodies.at(-1),{settings:['tts rewrite'],expect:2});
  assert.deepEqual((await cells('Rewrite before speaking')).slice(2),['15 follow','none','']);
  await page.locator('#sb-undo').click();await settle();
  assert.equal(of(await read(),'ideas').speech.tts.rewrite,'summary');
  // Fifteen: pressed twice.
  await line('Narrate tool use').locator('.back').click();
  assert.equal(await line('Narrate tool use').locator('.back').textContent(),'Confirm 15');
  await line('Narrate tool use').locator('.back').click();await settle();
  assert.deepEqual((await cells('Narrate tool use')).slice(2),['15 follow','none','']);
  await sleep(200);await page.screenshot({path:path.join(out,'switchboard-defaults-after.png')});
  await page.keyboard.press('Escape');assert.equal(await defs.isHidden(),true);

  // Probe: assumed routes become the sessions' own word. Repin renumbers.
  const assumed=(await read()).agents.filter(a=>a.tts.basis==='assumed'||a.narrate.basis==='assumed').length;
  assert.ok(assumed>0&&assumed<=8);
  assert.equal(await page.textContent('#sb-probe'),'Probe '+assumed);
  await page.locator('#sb-probe').click();await settle();
  await until(async()=>(await read()).agents.every(a=>a.tts.basis!=='assumed'&&a.narrate.basis!=='assumed'));
  assert.equal(await page.locator('#sb-wires path.assumed').count(),0);
  assert.equal(of(await read(),'vega-ctrl').tts.on,true,'asked, the managed agent speaks');
  await page.locator('#sb-repin').click();await settle();
  assert.equal(sent.at(-1),'repin → 0');assert.match(await note(),/^Slots renumbered/);
  assert.equal(await page.locator('#sb-agents .sba .slot').first().textContent(),'1');

  // Light, narrow and short layouts: no page overflow, nothing clipped away.
  await page.locator('#theme').click();
  await page.screenshot({path:path.join(out,'switchboard-light-1440x900.png')});
  for(const[w,h]of[[390,844],[1440,420]]){
    await page.setViewportSize({width:w,height:h});await sleep(200);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`page overflow at ${w}x${h}`);
    assert.ok(await page.locator('#sb-sinks .sbp').first().isVisible());
    await page.screenshot({path:path.join(out,`switchboard-light-${w}x${h}.png`)});
  }
  // The speech panel on a phone: a sheet over the board, every control a finger wide.
  await page.setViewportSize({width:390,height:844});await sleep(200);
  await row('gallery').locator('.nm').click();
  await page.locator('#sb-do-speech').click();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'the panel overflows a phone');
  for(const box of await panel.locator('input,button').evaluateAll(nodes=>nodes.filter(n=>n.offsetParent).map(n=>n.getBoundingClientRect().height)))assert.ok(box>=34,'a control '+box+'px high');
  await page.screenshot({path:path.join(out,'switchboard-speech-390x844.png')});
  await page.keyboard.press('Escape');await page.locator('#sb-clear').click();
  // The defaults on a phone, over the board too.
  if(!await page.locator('#sb-defaults').isVisible())await page.locator('#sb-tools-toggle').click();
  await page.locator('#sb-defaults').click();await sleep(200);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'the defaults overflow a phone');
  await page.screenshot({path:path.join(out,'switchboard-defaults-390x844.png')});
  await defs.locator('[data-act="close"]').click();assert.equal(await defs.isHidden(),true);
  // Tabs: leaving the tab closes its stream; the dash then stops reading.
  await page.setViewportSize({width:1440,height:900});
  await page.locator('#tab-health').click();
  await page.locator('#tab-switchboard').click();await rows.nth(3).waitFor();
  // Calm (e-ink, harbour-palma 13 Dec 2026): a board that says nothing new changes nothing on the
  // page, and one agent's working dot changes that agent's row alone, never the wires or ports.
  await settle();await sleep(600);
  const same=await page.evaluate(()=>fetch('/api/switchboard',{credentials:'same-origin'}).then(r=>r.json()));
  const feed=async next=>{
    await page.route('**/api/switchboard?fresh=1',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(next)}));
    await page.evaluate(()=>{window.__sbChanges=[];window.__sbWatch?.disconnect();
      const area=n=>{for(const id of ['sb-agents','sb-wires','sb-sinks','sb-sources','sb-status'])if(document.getElementById(id)?.contains(n))return id;return 'other'};
      window.__sbWatch=new MutationObserver(list=>{for(const m of list)window.__sbChanges.push({area:area(m.target),type:m.type,added:m.addedNodes.length,removed:m.removedNodes.length})});
      window.__sbWatch.observe(document.getElementById('sb-board'),{subtree:true,childList:true,attributes:true,characterData:true})});
    await page.evaluate(()=>window.agSwitchboard.refresh());await sleep(300);
    await page.unroute('**/api/switchboard?fresh=1');
    return page.evaluate(()=>{window.__sbWatch.disconnect();return window.__sbChanges});
  };
  const later=JSON.parse(JSON.stringify(same));later.observed_ms+=4500;later.observed_at='2099-01-01T00:00:00Z';for(const a of later.agents)a.active_at_ms+=4500;
  assert.deepEqual(await feed(later),[],'a board with only new read times changed the page');
  const dot=JSON.parse(JSON.stringify(later));const busy=dot.agents.find(a=>a.title==='gallery');busy.working=!busy.working;
  const changes=await feed(dot);
  assert.ok(changes.length>0,'a working dot changed nothing');
  assert.deepEqual([...new Set(changes.map(c=>c.area))],['sb-agents'],'a working dot changed more than the agents: '+JSON.stringify(changes));
  assert.deepEqual(changes.filter(c=>c.type==='childList').map(c=>[c.added,c.removed]),[[1,1]],'a working dot rebuilt more than its row');
  assert.equal(await row('gallery').evaluate((r,w)=>r.classList.contains('working')===w,busy.working),true);
  await page.evaluate(()=>window.agSwitchboard.refresh());await sleep(300);
  assert.deepEqual(pageErrors,[]);
  const roster=JSON.parse(await readFile(path.join(root,'state/ag/switchboard-roster.json'),'utf8'));
  assert.equal(roster.keys.length,roster.pinned);
  server.kill('SIGTERM');let timer;
  try{await Promise.race([exit,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('dash shutdown timed out')),6000)})])}finally{clearTimeout(timer)}
  await writeFile(path.join(out,'receipt.json'),JSON.stringify({ok:true,source:'isolated ag + fake pi-daemons + Chromium',commands:sent,pageErrors,cleanExit:server.exitCode===0,
    states:['dark','light','390x844','1440x420','hover','selection','filter','cable','routed','undo','jack','off','sink-to-agent','menus','microphone','exclusive','mute','held','speech','speech-rewrite','priority','speech-390x844','defaults','default-changed','brought-back','defaults-390x844','calm','probe','repin']},null,2));
  console.log(JSON.stringify({ok:true,evidence:out,commands:sent.length}));
}catch(error){
  console.error(error);process.exitCode=1;
}finally{
  await browser?.close();if(server&&server.exitCode===null){server.kill('SIGKILL');await exit?.catch(()=>{})}
  fake?.kill('SIGKILL');
  if(!out.startsWith(root+path.sep))await rm(root,{recursive:true,force:true});
}
