#!/usr/bin/env node
// A whole fake fleet for the dash, for looking at it and for browser QA:
// fake pi-daemons and a fake Paratenic host (questions, loops, speaking and
// listening sessions), a fake pactl, a fake cursive, speech feeds, and image
// and audio archives made here (images are Chromium's own screenshots of
// small drawn pages, so the wall has real shapes: desktops, phones, long
// pages, panoramas, icons).
//
//   node scripts/ag-dash-demo.mjs            # prints the URL, serves until Ctrl-C
//   AG_DEMO_ROOT=/tmp/ag-demo AG_DEMO_BIND=127.0.0.1:7811 node …   # keep the fixture, fix the port
//
// Never touches live fleet data: the only daemons the dash knows are the
// fixture's. Needs Playwright (PLAYWRIGHT_MODULE / NODE_PATH; optional
// PLAYWRIGHT_CHROMIUM), `cargo build --example fake_paratenic` and a built ag
// (AG_TEST_BIN, AG_FAKE_BIN override the debug binaries); ffmpeg for audio.
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export const repo=path.resolve(import.meta.dirname,'..');
export const playwright=()=>createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
export const launchBrowser=(chromium,args=[])=>chromium.launch({headless:true,args,...(process.env.PLAYWRIGHT_CHROMIUM?{executablePath:process.env.PLAYWRIGHT_CHROMIUM}:{})});
export const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function until(fn,ms=20000,what='condition'){const end=Date.now()+ms;for(;;){if(await fn())return;if(Date.now()>end)throw new Error(what+' timed out');await sleep(80)}}
const firstLine=child=>new Promise((resolve,reject)=>{let text='';child.stdout.on('data',v=>{text+=v;const at=text.indexOf('\n');if(at>=0)resolve(text.slice(0,at))});child.once('exit',code=>reject(new Error('exited '+code)));child.once('error',reject)});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

// ---- drawn pages: what agents share ---------------------------------------
const palettes=[
  {bg:'#0f1720',panel:'#17222e',ink:'#e6edf3',dim:'#7d8fa3',a:'#5eead4',b:'#f59e0b',c:'#f472b6'},
  {bg:'#f7f4ec',panel:'#ffffff',ink:'#1f2937',dim:'#8a8f98',a:'#2563eb',b:'#16a34a',c:'#dc2626'},
  {bg:'#15121c',panel:'#221c2e',ink:'#ede9fe',dim:'#8b83a3',a:'#a78bfa',b:'#34d399',c:'#fb7185'},
  {bg:'#f1f5f2',panel:'#ffffff',ink:'#14261c',dim:'#7b8c82',a:'#15803d',b:'#b45309',c:'#0e7490'},
  {bg:'#101214',panel:'#1b1f23',ink:'#f1f5f9',dim:'#778291',a:'#fbbf24',b:'#60a5fa',c:'#4ade80'},
];
const rnd=seed=>()=>(seed=(seed*1664525+1013904223)>>>0)/4294967296;
const base=p=>`<style>*{box-sizing:border-box;margin:0}body{background:${p.bg};color:${p.ink};font:14px/1.4 system-ui,sans-serif;overflow:hidden}
.p{background:${p.panel};border-radius:10px}.d{color:${p.dim}}.bar{height:8px;border-radius:4px;background:${p.dim};opacity:.35}</style>`;
const lines=(r,n,w=100)=>Array.from({length:n},()=>`<div class="bar" style="width:${Math.round(w*(.35+r()*.65))}%;margin:9px 0"></div>`).join('');
const spark=(r,p,w,h,color)=>{const pts=Array.from({length:24},(_,i)=>`${(i*w/23).toFixed(1)},${(h*(.15+.7*r())).toFixed(1)}`).join(' ');return`<svg width="${w}" height="${h}"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"/></svg>`};
const scenes={
  dashboard:(p,r)=>({w:1440,h:900,html:`${base(p)}<div style="display:grid;grid-template-columns:220px 1fr;height:100vh"><div style="padding:24px;border-right:1px solid ${p.panel}"><b style="font-size:20px;color:${p.a}">orbit</b>${lines(r,9,90)}</div><div style="padding:28px;display:grid;gap:18px;grid-template-rows:auto 1fr 1fr"><div style="display:flex;gap:18px">${[p.a,p.b,p.c].map(c=>`<div class="p" style="flex:1;padding:18px"><div class="d">throughput</div><div style="font-size:34px;font-weight:700;color:${c}">${Math.round(r()*900)}</div>${spark(r,p,300,48,c)}</div>`).join('')}</div><div class="p" style="padding:20px">${spark(r,p,1100,230,p.a)}</div><div style="display:grid;grid-template-columns:2fr 1fr;gap:18px"><div class="p" style="padding:18px">${lines(r,6)}</div><div class="p" style="padding:18px">${lines(r,6)}</div></div></div></div>`}),
  table:(p,r)=>({w:1440,h:900,html:`${base(p)}<div style="padding:30px"><h1 style="font-size:26px;margin-bottom:18px">Services</h1><div class="p" style="padding:6px 18px">${Array.from({length:17},(_,i)=>`<div style="display:grid;grid-template-columns:28px 2fr 1fr 1fr 1fr 90px;gap:16px;align-items:center;padding:11px 0;border-bottom:1px solid ${p.bg}"><span style="width:10px;height:10px;border-radius:50%;background:${[p.b,p.b,p.b,p.a,p.c][Math.floor(r()*5)]}"></span>${[80,50,60,40].map(w=>`<div class="bar" style="width:${Math.round(w*(.5+r()*.5))}%"></div>`).join('')}<span class="d">${Math.round(r()*400)} ms</span></div>`).join('')}</div></div>`}),
  terminal:(p,r)=>({w:1200,h:700,html:`${base(p)}<pre style="padding:22px;font:15px/1.55 ui-monospace,monospace;color:${p.b};background:#0b0d0f;height:100vh">${Array.from({length:24},(_,i)=>`<span style="color:${['#7d8590','#9be9a8','#e6edf3','#f0883e'][Math.floor(r()*4)]}">${['$ cargo test --locked','   Compiling ag v0.11.0','test wall::rows_fill_the_width ... ok','test preview::fits_the_box ... ok','warning: unused variable','running 42 tests','ok. 42 passed; 0 failed','$ nix build .#ag','   Finished release in 41.2s'][Math.floor(r()*9)]}</span>`).join('\n')}</pre>`}),
  phone:(p,r)=>({w:390,h:844,scale:2,html:`${base(p)}<div style="padding:54px 18px 0"><h1 style="font-size:30px">Today</h1><div class="d" style="margin:4px 0 18px">${3+Math.floor(r()*6)} things need you</div>${Array.from({length:7},()=>`<div class="p" style="padding:14px;margin-bottom:10px;display:grid;grid-template-columns:38px 1fr;gap:12px;align-items:center"><span style="width:38px;height:38px;border-radius:12px;background:${[p.a,p.b,p.c][Math.floor(r()*3)]}"></span><div>${lines(r,2)}</div></div>`).join('')}</div>`}),
  phonemap:(p,r)=>({w:390,h:844,scale:2,html:`${base(p)}<svg width="390" height="844" style="position:absolute">${Array.from({length:26},()=>`<circle cx="${r()*390}" cy="${r()*844}" r="${20+r()*80}" fill="${[p.a,p.b,p.c][Math.floor(r()*3)]}" opacity=".16"/>`).join('')}${Array.from({length:9},()=>`<path d="M${r()*390} ${r()*844} Q${r()*390} ${r()*844} ${r()*390} ${r()*844}" stroke="${p.dim}" stroke-width="3" fill="none" opacity=".5"/>`).join('')}</svg><div class="p" style="position:absolute;left:14px;right:14px;bottom:26px;padding:16px">${lines(r,3)}</div>`}),
  graph:(p,r)=>{const n=Array.from({length:18},()=>[80+r()*840,80+r()*840]);return{w:1000,h:1000,html:`${base(p)}<svg width="1000" height="1000">${n.map((a,i)=>{const b=n[(i*7+3)%n.length];return`<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${p.dim}" stroke-width="1.5" opacity=".6"/>`}).join('')}${n.map((a,i)=>`<circle cx="${a[0]}" cy="${a[1]}" r="${14+r()*22}" fill="${[p.a,p.b,p.c][i%3]}"/>`).join('')}</svg>`}},
  timeline:(p,r)=>({w:2400,h:600,html:`${base(p)}<div style="padding:40px"><div style="display:grid;gap:16px">${Array.from({length:7},()=>`<div style="display:grid;grid-template-columns:160px 1fr;gap:20px;align-items:center"><div class="bar" style="width:${50+r()*50}%"></div><div style="position:relative;height:44px">${Array.from({length:6},()=>{const l=r()*88;return`<span style="position:absolute;left:${l}%;width:${4+r()*10}%;top:6px;height:32px;border-radius:6px;background:${[p.a,p.b,p.c][Math.floor(r()*3)]}"></span>`}).join('')}</div></div>`).join('')}</div></div>`}),
  longpage:(p,r)=>({w:820,h:3200,html:`${base(p)}<div style="padding:48px 64px"><h1 style="font-size:40px;margin-bottom:10px">Field notes</h1>${Array.from({length:14},()=>`<h2 style="font-size:22px;margin:34px 0 6px;color:${p.a}">Section</h2>${lines(r,8)}<div class="p" style="height:120px;margin-top:14px;padding:14px">${spark(r,p,640,90,p.b)}</div>`).join('')}</div>`}),
  compare:(p,r)=>({w:1600,h:800,html:`${base(p)}<div style="display:grid;grid-template-columns:1fr 1fr;height:100vh"><div style="padding:30px;background:${p.panel}"><div class="d">before</div>${lines(r,12)}</div><div style="padding:30px"><div style="color:${p.b}">after</div>${lines(r,12)}${spark(r,p,700,160,p.a)}</div></div>`}),
  icon:(p,r)=>({w:160,h:160,clear:true,html:`<style>body{margin:0;background:transparent}</style><svg width="160" height="160"><rect x="16" y="16" width="128" height="128" rx="34" fill="${p.a}"/><circle cx="80" cy="80" r="34" fill="${p.bg}"/><circle cx="80" cy="80" r="14" fill="${p.c}"/></svg>`}),
  chart:(p,r)=>({w:900,h:500,html:`${base(p)}<div style="padding:26px"><b style="font-size:18px">p95 latency</b><div style="display:flex;align-items:end;gap:10px;height:380px;margin-top:20px">${Array.from({length:22},()=>`<span style="flex:1;height:${15+r()*85}%;border-radius:5px 5px 0 0;background:${r()>.8?p.c:p.a}"></span>`).join('')}</div></div>`}),
  diff:(p,r)=>({w:1100,h:900,html:`${base(p)}<pre style="padding:20px;font:14px/1.6 ui-monospace,monospace">${Array.from({length:32},()=>{const k=r();return`<div style="padding:0 10px;background:${k<.22?'rgba(46,160,67,.22)':k<.4?'rgba(248,81,73,.2)':'transparent'}">${k<.22?'+':k<.4?'-':' '} ${'let rows = rows_for(items, width, target);'.slice(0,12+Math.floor(r()*30))}</div>`}).join('')}</pre>`}),
  watch:(p,r)=>({w:450,h:450,html:`${base(p)}<div style="display:grid;place-items:center;height:100vh"><div style="width:400px;height:400px;border-radius:50%;background:${p.panel};display:grid;place-items:center;border:10px solid ${p.a}"><div style="text-align:center"><div style="font-size:84px;font-weight:700">${10+Math.floor(r()*13)}:${10+Math.floor(r()*49)}</div><div class="d" style="font-size:20px">${Math.floor(r()*9)} waiting</div></div></div></div>`}),
  kanban:(p,r)=>({w:1600,h:1000,html:`${base(p)}<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:18px;padding:26px;height:100vh">${Array.from({length:4},(_,c)=>`<div><b class="d">${['ready','doing','review','done'][c]}</b>${Array.from({length:3+Math.floor(r()*4)},()=>`<div class="p" style="padding:14px;margin-top:12px;border-left:4px solid ${[p.a,p.b,p.c][Math.floor(r()*3)]}">${lines(r,2+Math.floor(r()*2))}</div>`).join('')}</div>`).join('')}</div>`}),
};
const shared=[
  ['gallery','dashboard','Wall at desktop width, medium rows'],['gallery','phone','Phone: bottom bar and one toolbar'],['gallery','compare','Before and after: the three stacked bars'],['gallery','phonemap',''],
  ['renderer','graph','Attention graph, pass 4'],['renderer','graph',''],['renderer','timeline','Frame timings across the last 40 builds'],['renderer','chart','p95 after the cache change'],['renderer','dashboard',''],
  ['web-client','table','Services page with every network named'],['web-client','dashboard','Overview, dark'],['web-client','longpage','Docs page, full length'],['web-client','phone',''],['web-client','icon','App icon, round 3'],
  ['reviewer','diff','The hunk the finding is about'],['reviewer','terminal','Suite output after the fix'],['reviewer','diff',''],
  ['planner','kanban','Board after the morning sweep'],['planner','timeline',''],['planner','kanban',''],
  ['notes','longpage','Field notes export'],['notes','watch','Watch face with the waiting count'],['notes','phone','Capture screen'],
  ['synth','chart',''],['synth','terminal',''],['synth','graph','Routing after the sink move'],
  ['ideas','watch',''],['ideas','phonemap','Map sketch'],['ideas','compare',''],['ideas','icon',''],
];
const nodesOf={gallery:'vega',planner:'vega',notes:'vega',renderer:'lyra',reviewer:'lyra',synth:'lyra','web-client':'mira',ideas:'mira'};

/** Archive one image on a fixture node, as `image_share` does. */
export async function shareImage(root,{host,agent,label,bytes,ext='png',mime='image/png',when=Date.now(),salt=''}){
  const dir=path.join(root,'images',host,agent);await mkdir(dir,{recursive:true});
  const name=`img-${sha(Buffer.concat([bytes,Buffer.from(String(salt))]))}.${ext}`,file=path.join(dir,name);
  await writeFile(file,bytes);
  await writeFile(file+'.json',JSON.stringify({version:1,id:`${agent}/${name}`,sha256:sha(bytes),mimeType:mime,bytes:bytes.length,timestamp:new Date(when).toISOString(),agent,session:'fixture',host,source:{kind:'tool',tool:'image_share',...(label?{label}:{})}}));
  return`${agent}/${name}`;
}
async function makeImages(browser,root,count){
  const page=await(await browser.newContext()).newPage(),files=[];
  // One screenshot per (scene, variant); reused under several agents and days.
  const made=new Map();
  for(let n=0;n<count;n++){
    const[agent,scene,label]=shared[n%shared.length],variant=Math.floor(n/shared.length)%3,key=scene+variant;
    if(!made.has(key)){
      const p=palettes[(Object.keys(scenes).indexOf(scene)+variant*2)%palettes.length],s=scenes[scene](p,rnd(n*977+13));
      await page.setViewportSize({width:s.w,height:s.h});
      await page.setContent(`<!doctype html><html><body>${s.html}</body></html>`);
      const jpeg=!s.clear&&(n%5===3);
      const bytes=await page.screenshot({type:jpeg?'jpeg':'png',...(jpeg?{quality:86}:{}),omitBackground:!!s.clear,fullPage:false});
      made.set(key,{bytes,ext:jpeg?'jpg':'png',mime:jpeg?'image/jpeg':'image/png'});
    }
    files.push({agent,label:variant&&label?`${label} (${variant+1})`:label,n,...made.get(key)});
  }
  await page.context().close();
  const now=Date.now();
  for(const f of files){
    // Newest first: a burst in the last two hours, then thinning out over a week.
    const age=f.n<14?f.n*7*60e3:f.n<40?86400e3+(f.n-14)*23*60e3:(2+Math.floor((f.n-40)/16))*86400e3+((f.n*37)%600)*60e3;
    await shareImage(root,{host:nodesOf[f.agent],agent:f.agent,label:f.label,bytes:f.bytes,ext:f.ext,mime:f.mime,when:now-age,salt:f.n});
  }
  // A drawing the dash cannot measure or preview: it takes its place once seen.
  const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300"><rect width="600" height="300" fill="#17222e"/><path d="M40 240 C160 40 300 280 560 60" stroke="#5eead4" stroke-width="10" fill="none"/></svg>');
  await shareImage(root,{host:'vega',agent:'planner',label:'Route sketch (vector)',bytes:svg,ext:'svg',mime:'image/svg+xml',when:now-100*60e3});
  return files.length+1;
}

const clips=[
  ['synth','Bossa riff in E minor (take 3)','A short bossa nova riff; nylon guitar, brushes.','mp3','audio/mpeg',18,'sine=frequency=220:duration=18'],
  ['synth','Rain loop','Seamless 12 s ambience loop for the timer screen.','ogg','audio/ogg',12,'anoisesrc=d=12:c=pink:a=0.05'],
  ['web-client','Notification chime',null,'wav','audio/wav',1.2,'sine=frequency=880:duration=1.2'],
  ['web-client','Error buzz (rejected)','Candidate sound for failed validation.','flac','audio/flac',0.8,'sine=frequency=110:duration=0.8'],
  ['renderer','Sample: 8 kHz phone band','Before and after for the codec bug.','wav','audio/wav',6,'sine=frequency=400:duration=6'],
  ['notes','Voice memo: wall layout','Rows fill the width; the last row keeps its height.','mp3','audio/mpeg',31,'sine=frequency=180:duration=31'],
  ['synth','Three to Two, outro bars','The closing bars after the toms fade.','mp3','audio/mpeg',24,'sine=frequency=262:duration=24'],
  ['ideas','Legacy AIFF export',null,'aiff','audio/aiff',3,'sine=frequency=330:duration=3'],
];
async function makeAudio(root){
  try{execFileSync('ffmpeg',['-version'],{stdio:'ignore'})}catch{return 0}
  const now=Date.now();
  for(const[i,[agent,title,description,ext,mime,seconds,source]]of clips.entries()){
    const host=nodesOf[agent],dir=path.join(root,'audio',host,agent);await mkdir(dir,{recursive:true});
    const file=path.join(dir,`aud-${String(i).padStart(64,'0')}.${ext}`);
    execFileSync('ffmpeg',['-loglevel','error','-y','-f','lavfi','-i',source,'-ac','2','-ar','44100',file]);
    const bytes=await readFile(file);
    await writeFile(file+'.json',JSON.stringify({version:1,id:`${agent}/${path.basename(file)}`,sha256:sha(bytes),mimeType:mime,bytes:bytes.length,timestamp:new Date(now-i*47*60e3).toISOString(),agent,session:'fixture',host,source:{kind:'tool',tool:'audio_share',label:path.basename(file)},title,...(description?{description}:{}),...(i%3?{durationMs:Math.round(seconds*1000)}:{})}));
  }
  return clips.length;
}

const said=[
  ['tts','gallery','The wall now keeps every image at its own shape. Rows fill the width, and a long page is cropped only in the wall.'],
  ['narrate','gallery','Reading the layout code and the three viewers before changing anything.'],
  ['narrate','gallery','Running the browser checks at phone and desktop sizes.'],
  ['tts','renderer','Pass four is done. The attention graph settles in half the frames it took yesterday.'],
  ['choices','reviewer','Choose what to do with the flaky suite: quarantine it, fix it now, or leave it.'],
  ['narrate','reviewer','Comparing the finding with the hunk it points at.'],
  ['read','notes','Field notes, section three. Rows that do not fill the width keep the target height.'],
  ['tts','web-client','Services page is up with every network named. One row still wraps at phone width.'],
  ['narrate','synth','Moving narration to the focus sink and checking the route took.'],
  ['tts','planner','Three beads are ready and nobody holds them. I am handing the oldest to the reviewer.'],
];
// The fake pi-daemons' sessions, by title: their speech is recorded as a real
// one's is (named for its directory, with its session id), and the dash
// lists it under the session's title. The rest speak as terminal Pis do.
const sessionOf={gallery:'chord-h1',planner:'chord-h2',notes:'chord-h3',renderer:'chord-d1',reviewer:'chord-d4',synth:'chord-d5'};
async function makeSpeech(root,host,offset){
  const now=Date.now(),rows=[];
  for(let i=0;i<44;i++){
    const[kind,agent,text]=said[(i+offset)%said.length];if(nodesOf[agent]!==host&&i%3)continue;
    const who=nodesOf[agent]!==host?{agent:host+'-ctrl',session:host+'-ctrl'}:sessionOf[agent]?{agent:'pi-daemon-'+agent,session:sessionOf[agent]}:{agent,session:'fixture-session'};
    rows.push(JSON.stringify({timestamp:new Date(now-(44-i)*41e3-offset*7e3).toISOString(),kind,...who,cwd:'/work/'+agent,text}));
  }
  const file=path.join(root,host+'.jsonl');await writeFile(file,rows.join('\n')+'\n');return file;
}

// ---- boards for the fake cursive -------------------------------------------
const board=(title,cols,accent)=>`<rect width="1600" height="1000" fill="#1b2330"/><text x="40" y="64" font-family="sans-serif" font-size="34" font-weight="700" fill="#e6edf3">${title}</text>${cols.map((c,i)=>`<g transform="translate(${40+i*(1520/cols.length)},110)"><rect width="${1520/cols.length-24}" height="840" rx="12" fill="#232d3b" stroke="#3b4a5e"/><text x="18" y="38" font-family="sans-serif" font-size="20" fill="${accent}">${c[0]}</text>${c.slice(1).map((t,j)=>`<rect x="16" y="${60+j*96}" width="${1520/cols.length-56}" height="80" rx="8" fill="#2c3848"/><text x="30" y="${106+j*96}" font-family="sans-serif" font-size="17" fill="#c9d4e2">${t}</text>`).join('')}</g>`).join('')}`;
const boards={
  local:[
    {id:'dash-overhaul',revision:41,objects:38,updated_ms:-4*60e3,text:'dash overhaul wall lightbox phone bar health matrix',body:board('dash overhaul',[['work in flight','wall: real shapes','phone: bottom bar','health: matrix'],['on your desk','row height S M L?','keep Pause?'],['how it got here','three stacked bars','tokens in four files']],'#b9e584')},
    {id:'fleet-status',revision:112,objects:64,updated_ms:-22*60e3,text:'fleet status nodes lanes',body:board('fleet status',[['vega','gateway','dash','sync'],['lyra','renderer','reviewer','synth'],['mira','web-client','ideas'],['juno','offline since 09:12']],'#7ed4a2')},
    {id:'parity',revision:9,objects:12,updated_ms:-3*3600e3,text:'parity clients',body:board('client parity',[['mac','splits','tabs'],['android','panes','floats'],['web','wall','feed']],'#f0c381')},
    {id:'scratch',revision:3,objects:4,updated_ms:-26*3600e3,text:'scratch',body:board('scratch',[['ideas','thumbs on demand','sticky day heads']],'#caa5e2')},
  ],
  'fixture@juno':[
    {id:'review-queue',revision:17,objects:21,updated_ms:-9*60e3,text:'review queue findings',body:board('review queue',[['open','#412 wall','#409 previews'],['findings','alpha check','redirect cache'],['landed','#398 tokens']],'#f3968c')},
    {id:'album-3',revision:230,objects:140,updated_ms:-70*60e3,text:'album three tracks',body:board('album three',[['written','Three to Two','Seven to Four'],['mixing','Seven to Five'],['mastered','—']],'#caa5e2')},
  ],
};

/** Build the fixture under `root`, start the fake fleet, and write a config. */
export async function buildFixture({root,browser,images=150,audio=true}={}){
  if(root)await mkdir(root,{recursive:true,mode:0o700});else root=await mkdtemp(path.join(os.tmpdir(),'ag-dash-demo-'));
  const fake=spawn(process.env.AG_FAKE_BIN||path.join(repo,'ag/target/debug/examples/fake_paratenic'),['1','--switchboard'],{stdio:['pipe','pipe','inherit']});
  const fleet=JSON.parse(await firstLine(fake));
  const token=path.join(root,'token');await writeFile(token,fleet.token+'\n',{mode:0o600});
  const SERVER='127.0.0.1:4713';
  const list={sinks:[{index:1,name:'vsink_tts',description:'Agent TTS',state:'RUNNING'},{index:2,name:'vsink_narrate',state:'IDLE'},{index:3,name:'vsink_focus',state:'IDLE'},{index:4,name:'vsink_call',state:'SUSPENDED'},{index:5,name:'vsink_music',state:'RUNNING'},{index:6,name:'vsink_spare',state:'SUSPENDED'}],
    sources:[{index:10,name:'source.bt',state:'RUNNING'},{index:11,name:'source.phone',state:'SUSPENDED'},{index:12,name:'vsink_music.monitor',state:'IDLE'}],
    sink_inputs:[{driver:'protocol-native.c',sink:1,mute:false,corked:false,properties:{'application.name':'/tts:gallery','application.process.host':'vega'}},{driver:'protocol-native.c',sink:2,properties:{'application.name':'/narrate:renderer','application.process.host':'lyra'}},{driver:'protocol-native.c',sink:5,properties:{'application.name':'player'}}],
    source_outputs:[{driver:'protocol-native.c',source:10,properties:{'application.name':'/call:transcriber','application.process.host':'lyra'}}]};
  const exe=async(name,body)=>{const file=path.join(root,name);await writeFile(file,body,{mode:0o700});return file};
  const pactl=await exe('pactl',`#!/bin/sh\ncase "$5" in\n list) cat <<'JSON'\n${JSON.stringify(list)}\nJSON\n ;;\n info) echo '{"default_sink_name":"vsink_music","default_source_name":"source.phone"}' ;;\n *) exit 2 ;;\nesac\n`);
  const ssh=await exe('ssh',"#!/bin/sh\necho 'ssh: connect to host fixture port 22: Connection refused' >&2\nexit 255\n");
  const now=Date.now();
  await writeFile(path.join(root,'boards.json'),JSON.stringify(Object.fromEntries(Object.entries(boards).map(([k,v])=>[k,v.map(b=>({...b,kind:'canvas',updated_ms:now+b.updated_ms}))]))));
  const cursive=await exe('cursive',`#!${process.execPath}
const fs=require('fs'),state=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root,'boards.json'))},'utf8'));
let dest='local',theme=null;const rest=[];
for(const a of process.argv.slice(2)){if(a.startsWith('--remote='))dest=a.slice(9);else if(a.startsWith('--theme='))theme=a.slice(8);else if(a!=='--json')rest.push(a)}
const boards=state[dest];
if(!boards){process.stderr.write('ssh: connect to host '+dest+' port 22: Connection refused\\n');process.exit(255)}
if(rest[0]==='history'&&rest[1]==='--list'){const limit=+rest[rest.indexOf('--limit')+1],offset=+rest[rest.indexOf('--offset')+1];
  console.log(JSON.stringify({status:'success',meta:{schema_version:1},data:boards.slice(offset,offset+limit).map(({body,...b})=>b)}));process.exit(0)}
if(rest[0]==='export'){const b=boards.find(b=>b.id===rest[1]);if(!b){console.log(JSON.stringify({status:'error',error:{code:'not_found',message:'no canvas'}}));process.exit(1)}
  process.stdout.write('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" width="1600" height="1000" data-cursive-canvas="'+b.id+'" data-cursive-revision="'+b.revision+'" data-theme="'+theme+'">'+b.body+'</svg>\\n');process.exit(0)}
process.exit(2);
`);
  // A kept root (AG_DEMO_ROOT) is drawn once: later runs reuse its archives.
  const made={images:0,clips:0},kept=existsSync(path.join(root,'images'));
  if(images&&browser&&!kept)made.images=await makeImages(browser,root,images);
  if(audio&&!kept)made.clips=await makeAudio(root);
  const settings=path.join(root,'pi-settings.json');
  await writeFile(settings,JSON.stringify({client:{tokenFile:token,hosts:fleet.switchboard},
    agentUtils:{tts:{enabled:{$boolCommand:'true'},server:SERVER,device:'vsink_tts'},narrate:{sink:'vsink_narrate'},choice:{sink:'vsink_tts'},voice:{aliases:{bt:'source=source.bt sink=vsink_call pan=0',phone:'source=source.phone sink=vsink_call'}}}}));
  const local=async(name,offset)=>({name,local:true,paths:{image_dir:path.join(root,'images',name),audio_dir:path.join(root,'audio',name),tts_feed:await makeSpeech(root,name,offset)},cursive:{enabled:name==='vega'}});
  for(const name of['vega','lyra','mira'])for(const kind of['images','audio'])await mkdir(path.join(root,kind,name),{recursive:true});
  // A local host finds its pi-daemon by this machine's name; the fixture names it.
  const hosts=[{...await local('vega',0),paratenic:{url:fleet.urls[0],token_file:token,culture_host:'vega'}},{...await local('lyra',3),paratenic:{culture_host:'lyra'}},{...await local('mira',6),paratenic:{culture_host:'mira'}},
    {name:'juno',address:'juno',username:'fixture'},{name:'pocket',address:'pocket',username:'fixture',cursive:{enabled:false}}];
  const config=path.join(root,'config.json');
  await writeFile(config,JSON.stringify({hosts,ssh_command:ssh,connect_timeout_seconds:2,
    paratenic:{culture_config:path.join(root,'no-culture.yaml'),request_timeout_seconds:5},pi_daemon:{settings,bridge:false},switchboard:{pactl},
    canvases:{gateway:'',program:cursive,timeout_seconds:10},
    paths:{tts_mute:path.join(root,'mute.json'),image_dir:path.join(root,'images','none'),tts_feed:path.join(root,'speech.jsonl')}}));
  // rename: what `/name` does to a fake pi-daemon's session.
  return{root,config,fleet,made,rename:(session,title)=>fake.stdin.write(`rename ${session} ${title}\n`),stop:()=>fake.kill('SIGKILL')};
}

/** Start `ag dash` on the fixture; resolves once it is listening. */
export async function startDash(fixture,args=[]){
  const server=spawn(process.env.AG_TEST_BIN||path.join(repo,'ag/target/debug/ag'),['--json','--config',fixture.config,'dash','--no-open','--bind',process.env.AG_DEMO_BIND||'127.0.0.1:0','--refresh','30','--image-refresh','60','--canvas-refresh','60',...args],
    {env:{PATH:process.env.PATH,HOME:fixture.root,XDG_STATE_HOME:path.join(fixture.root,'state'),XDG_CONFIG_HOME:path.join(fixture.root,'config'),XDG_CACHE_HOME:path.join(fixture.root,'cache')},stdio:['ignore','pipe','pipe']});
  let errors='';server.stderr.on('data',v=>errors=(errors+v).slice(-8000));
  const exit=new Promise(resolve=>server.once('exit',resolve));
  const ready=JSON.parse(await firstLine(server)).data,origin=new URL(ready.url).origin;
  const state=async()=>(await fetch(origin+'/api/state')).json();
  return{server,ready,origin,state,exit,errors:()=>errors,
    async stop(){if(server.exitCode===null){server.kill('SIGTERM');await Promise.race([exit,sleep(5000)]);if(server.exitCode===null)server.kill('SIGKILL')}}};
}

if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const{chromium}=playwright(),browser=await launchBrowser(chromium);
  const fixture=await buildFixture({browser,root:process.env.AG_DEMO_ROOT||undefined});await browser.close();
  const dash=await startDash(fixture);
  console.log(JSON.stringify({url:dash.ready.url,root:fixture.root,...fixture.made}));
  const done=async()=>{await dash.stop();fixture.stop();if(!process.env.AG_DEMO_ROOT)await rm(fixture.root,{recursive:true,force:true});process.exit(0)};
  process.on('SIGINT',done);process.on('SIGTERM',done);
}
