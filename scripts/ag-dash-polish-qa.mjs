#!/usr/bin/env node
// The dash as a whole in real Chromium, on the fake fleet of ag-dash-demo.mjs:
// one bar of views, the image wall (real shapes, rows that fill the width,
// previews made by the dash), the full-window preview (wheel, keys, pinch and
// swipe), newer syncs taken in place, the theme shared with framed viewers,
// and the phone layout (views at the bottom edge, one question at a time).
//
// Never touches live fleet data. Requires Playwright (PLAYWRIGHT_MODULE /
// NODE_PATH; optional PLAYWRIGHT_CHROMIUM), ffmpeg, `cargo build --example
// fake_paratenic` and a built ag (AG_TEST_BIN, AG_FAKE_BIN). Screenshots and a
// receipt go to AG_DASH_QA_OUT.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {buildFixture,startDash,shareImage,playwright,launchBrowser,until,sleep} from './ag-dash-demo.mjs';

const out=path.resolve(process.env.AG_DASH_QA_OUT||await mkdtemp(path.join(os.tmpdir(),'ag-dash-evidence-')));await mkdir(out,{recursive:true});
const {chromium}=playwright();
let browser,fixture,dash;
const checks=[];
const check=(name,fn)=>fn().then(()=>checks.push(name));
try{
  browser=await launchBrowser(chromium,['--autoplay-policy=no-user-gesture-required']);
  fixture=await buildFixture({browser});
  dash=await startDash(fixture);
  const {origin}=dash,get=(p,headers={})=>fetch(origin+p,{headers,redirect:'manual'});
  await until(async()=>{const s=await dash.state();return s.images.finished_ms&&s.audio.finished_ms&&s.canvases.finished_ms&&s.doctor&&s.loops&&s.choices},60000,'first pulls');

  // ---- what the dash serves ------------------------------------------------
  let manifest;
  await check('state: version, ETag and parts',async()=>{
    const first=await get('/api/state'),state=await first.json();
    assert.match(state.version,/^\d+\.\d+\.\d+$/);assert.match(first.headers.get('etag'),/^"[0-9a-f]{16}"$/);
    // Between two refreshes the same state answers 304 with no body.
    await until(async()=>{
      const again=await get('/api/state'),unchanged=await get('/api/state',{'if-none-match':again.headers.get('etag')});
      return unchanged.status===304&&(await unchanged.text()).length===0;
    },30000,'an unchanged state');
    const part=await(await get('/api/state?part=images,audio')).json();
    assert.deepEqual(Object.keys(part).sort(),['audio','images','version']);
  });
  await check('manifests as JSON, with image sizes',async()=>{
    const r=await get('/gallery/index.json',{'accept-encoding':'gzip'});manifest=await r.json();
    assert.equal(r.headers.get('content-encoding'),'gzip');
    assert.equal(manifest.images.length,fixture.made.images);
    for(const i of manifest.images){if(i.mime_type==='image/svg+xml')assert.equal(i.width,undefined);else assert.ok(i.width>0&&i.height>0,i.id)}
    const html=await(await get('/gallery/index.html')).text();
    assert.deepEqual(JSON.parse(html.split('id="manifest">')[1].split('</script>')[0]).images.length,manifest.images.length);
    assert.equal((await(await get('/audio/index.json')).json()).clips.length,fixture.made.clips);
  });
  await check('previews: small, cached, bounded to the archive',async()=>{
    const big=manifest.images.filter(i=>i.width>1440||i.height>480).sort((a,b)=>b.bytes-a.bytes)[0],icon=manifest.images.find(i=>i.width===160);
    const r=await get('/gallery/thumb/'+big.src),bytes=Buffer.from(await r.arrayBuffer());
    assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'image/jpeg');
    assert.match(r.headers.get('cache-control'),/immutable/);assert.equal(r.headers.get('x-content-type-options'),'nosniff');
    assert.ok(bytes.length<big.bytes&&bytes.length<200*1024,`preview ${bytes.length} of ${big.bytes}`);
    assert.deepEqual(Buffer.from(await(await get('/gallery/thumb/'+big.src)).arrayBuffer()),bytes,'made once');
    // An image that already fits is its own preview.
    const small=await get('/gallery/thumb/'+icon.src);assert.equal(small.status,307);assert.equal(small.headers.get('location'),'/gallery/'+icon.src);
    for(const bad of['/gallery/thumb/'+big.src+'.json','/gallery/thumb/hosts/../index.html','/gallery/thumb/index.html','/gallery/thumb/'+big.src.replace('/archive/','/thumbs/')])
      assert.equal((await get(bad)).status,404,bad);
  });
  await check('events: a summary and the open questions at connect',async()=>{
    const r=await get('/api/events'),reader=r.body.getReader();let text='';
    assert.match(r.headers.get('content-type'),/^text\/event-stream/);
    while(!/event: summary[\s\S]*event: choices[\s\S]*\n\n/.test(text))text+=new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const data=name=>JSON.parse(text.split('event: '+name)[1].split('data: ')[1].split('\n')[0]);
    assert.equal(data('summary').images.images,fixture.made.images);assert.ok(data('summary').actionable>0);
    assert.equal(data('choices').choices.length,data('summary').actionable);assert.ok(data('choices').choices[0].choice.questions.length);
  });

  // ---- desktop ---------------------------------------------------------------
  const errors=[];
  const open=async(viewport,extra={})=>{
    const context=await browser.newContext({viewport,colorScheme:'dark',...extra}),page=await context.newPage();
    page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
    // Every request stays on the fixture's dash.
    await page.route('**/*',route=>new URL(route.request().url()).origin===origin||route.request().url().startsWith('data:')?route.continue():route.abort());
    return page;
  };
  const shot=(page,name)=>page.screenshot({path:path.join(out,name+'.png')});
  const fits=async(page,what)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&document.documentElement.scrollHeight<=innerHeight),'the page scrolls: '+what);
  const page=await open({width:1440,height:900});
  await page.goto(dash.ready.url+'#choices');
  await page.locator('.ritem').first().waitFor();
  await check('one bar of views; a question with its options',async()=>{
    const tops=await page.evaluate(()=>['.brand','#tabs','#tools'].map(s=>document.querySelector(s).getBoundingClientRect()).map(r=>[r.top,r.height]));
    assert.deepEqual(tops,[[0,48],[0,48],[0,48]]);
    assert.equal(await page.locator('#tab-choices .badge').textContent(),String((await dash.state()).choices.actionable));
    assert.ok(await page.locator('#detail .opt').count()>=2);
    await fits(page,'choices');await shot(page,'choices-dark-1440x900');
  });
  await check('health: a row a node, no stray text',async()=>{
    await page.locator('#tab-health').click();await page.locator('.hm .hr').nth(1).waitFor();
    assert.equal(await page.locator('.hm .hr:not(.head)').count(),(await dash.state()).doctor.nodes.length);
    assert.doesNotMatch(await page.locator('#health').innerText(),/null|undefined/);
    await fits(page,'health');await shot(page,'health-dark-1440x900');
    await page.locator('#tab-mail').click();await page.locator('#ml-list .mr').first().waitFor();await fits(page,'mail');await shot(page,'mail-dark-1440x900');
    await page.locator('#tab-loops').click();await page.locator('.lrow').first().waitFor();await shot(page,'loops-dark-1440x900');
  });
  await page.locator('#tab-images').click();
  const frame=page.frameLocator('#imgframe iframe');
  await frame.locator('.tile').nth(5).waitFor();
  const inFrame=fn=>page.frames().find(f=>f.url().includes('/gallery/index.html')).evaluate(fn);
  const loaded=()=>inFrame(()=>{const seen=[...document.querySelectorAll('.pic img')].filter(i=>{const r=i.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight});return seen.length>0&&seen.every(i=>i.complete&&i.naturalWidth>0)});
  await until(loaded,30000,'wall previews');
  await check('the wall: real shapes, full rows, previews',async()=>{
    const wall=await inFrame(()=>{
      const data=JSON.parse(document.getElementById('manifest').textContent).images,box=document.getElementById('wall').getBoundingClientRect(),pad=parseFloat(getComputedStyle(document.getElementById('wall')).paddingLeft);
      return{top:document.querySelector('.tile').getBoundingClientRect().top,left:box.left+pad,right:box.right-pad,heads:[...document.querySelectorAll('.dayhead span:first-child')].map(e=>e.textContent),
        empty:document.querySelectorAll('.chunk:empty').length,total:data.length,
        rows:[...document.querySelectorAll('.row')].slice(0,6).map(r=>[...r.children].map(t=>{const p=t.querySelector('.pic').getBoundingClientRect(),i=data[+t.dataset.i],img=t.querySelector('img');return{w:p.width,h:p.height,left:p.left,right:p.right,ratio:i.width?i.width/i.height:null,src:img?.getAttribute('src'),natural:img?.naturalWidth}}))};
    });
    // The first image is within one bar of the dash's (48px) and one of the viewer's.
    assert.ok(wall.top<100,`first image at ${wall.top}px in the frame`);
    assert.deepEqual(wall.heads.slice(0,2),['Today','Yesterday']);
    assert.ok(wall.empty>0,'rows far below are not drawn yet');
    for(const row of wall.rows)for(const t of row){
      if(!t.ratio)continue; // a vector drawing: no size until seen, no preview
      assert.ok(Math.abs(t.w/t.h-Math.min(3.4,Math.max(.46,t.ratio)))<.03,`a tile ${t.w}×${t.h} for ratio ${t.ratio}`);
      assert.match(t.src,/^thumb\/hosts\//);
    }
    for(const row of wall.rows.slice(0,2)){assert.ok(Math.abs(row[0].left-wall.left)<1);assert.ok(Math.abs(row.at(-1).right-wall.right)<1,'a full row ends at the edge')}
    await fits(page,'images');await shot(page,'images-dark-1440x900');
  });
  await check('preview: fit, wheel zoom, keys, provenance, focus back',async()=>{
    const tile=frame.locator('.tile').nth(2);await tile.click();
    await frame.locator('#preview[open]').waitFor();
    await until(()=>inFrame(()=>document.getElementById('full').naturalWidth>1440),15000,'the original');
    const fit=await inFrame(()=>{const i=document.getElementById('full').getBoundingClientRect(),s=document.getElementById('stage').getBoundingClientRect();return{inside:i.left>=s.left-1&&i.right<=s.right+1&&i.top>=s.top-1&&i.bottom<=s.bottom+1,zoom:document.getElementById('zoomlevel').textContent,position:document.getElementById('position').textContent,side:document.getElementById('details').innerText}});
    assert.ok(fit.inside,'the whole image is shown');assert.equal(fit.position,`3 / ${fixture.made.images}`);
    assert.match(fit.side,/\d+ × \d+ · \d/);assert.match(fit.side,/SHA-256/i);
    await shot(page,'preview-dark-1440x900');
    const box=await frame.locator('#stage').boundingBox();
    await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.wheel(0,-600);
    await until(async()=>parseInt(await frame.locator('#zoomlevel').textContent())>parseInt(fit.zoom),5000,'wheel zoom');
    await page.keyboard.press('0');await until(async()=>await frame.locator('#zoomlevel').textContent()===fit.zoom,5000,'fit');
    await page.keyboard.press('ArrowRight');assert.equal(await frame.locator('#position').textContent(),`4 / ${fixture.made.images}`);
    await page.keyboard.press('Escape');await frame.locator('#preview:not([open])').waitFor({state:'attached'});
    assert.ok(await inFrame(()=>document.activeElement?.classList.contains('tile')),'focus returns to the wall');
  });
  await check('search and row height',async()=>{
    await frame.locator('#search').fill('graph');
    await until(async()=>/^\d+ of \d+$/.test(await frame.locator('#count').textContent()),5000,'filtered count');
    assert.ok(await frame.locator('.tile').count()>0);
    await frame.locator('#search').fill('nothing matches this');await frame.locator('#empty').waitFor();
    await frame.locator('#clear').click();
    await until(async()=>await frame.locator('#count').textContent()===`${fixture.made.images} images`,5000,'cleared');
    const heights=[];for(const rows of['s','l','m']){await frame.locator(`#density [data-rows=${rows}]`).click();await sleep(300);heights.push(await inFrame(()=>document.querySelector('.pic').getBoundingClientRect().height))}
    assert.ok(heights[0]<heights[2]&&heights[2]<heights[1],'S < M < L: '+heights);
  });
  await check('a newer sync arrives in place',async()=>{
    await inFrame(()=>{window.__same=true});
    const drawing=await(await browser.newPage({viewport:{width:900,height:500}})).screenshot();
    const refresh=async()=>{const before=(await dash.state()).images.finished_ms;await fetch(origin+'/api/refresh',{method:'POST',headers:{'content-type':'application/json','x-ag-dash':'1'},body:JSON.stringify({what:['images']})});await until(async()=>(await dash.state()).images.finished_ms>before,30000,'image pull')};
    await shareImage(fixture.root,{host:'vega',agent:'gallery',label:'Arrived while the wall was open',bytes:drawing,salt:'a'});await refresh();
    // At the top of the wall: the new image simply appears first.
    await frame.getByText('Arrived while the wall was open').first().waitFor({timeout:15000});
    assert.equal(await frame.locator('#count').textContent(),`${fixture.made.images+1} images`);
    // Scrolled into the wall: it waits behind a pill and nothing moves.
    await inFrame(()=>{document.getElementById('scroll').scrollTop=900});await sleep(300);
    const at=await inFrame(()=>document.getElementById('scroll').scrollTop);
    await shareImage(fixture.root,{host:'lyra',agent:'renderer',label:'Arrived while reading older ones',bytes:drawing,salt:'b'});await refresh();
    await frame.locator('#newpill:not([hidden])').waitFor({timeout:15000});
    assert.equal(await frame.locator('#newpill').innerText(),'1 new');
    const pill=await inFrame(()=>{const r=document.getElementById('newpill').getBoundingClientRect();return[r.top,r.bottom,innerHeight]});
    assert.ok(pill[0]>40&&pill[1]<140,'the pill is in view under the bar: '+pill);
    assert.equal(await inFrame(()=>document.getElementById('scroll').scrollTop),at);
    assert.equal(await frame.getByText('Arrived while reading older ones').count(),0);
    await shot(page,'images-new-dark-1440x900');
    await frame.locator('#newpill').click();await frame.getByText('Arrived while reading older ones').first().waitFor();
    assert.equal(await inFrame(()=>document.getElementById('scroll').scrollTop),0);
    assert.equal(await inFrame(()=>window.__same),true,'the viewer was not reloaded');
    assert.match(await frame.locator('#sync .status').textContent(),/^synced /);
  });
  await check('one theme, shared with the framed viewers and remembered',async()=>{
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await page.locator('#theme').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
    await until(()=>inFrame(()=>document.documentElement.dataset.theme==='light'),5000,'the frame follows');
    assert.equal(await frame.locator('#theme').isVisible(),false,'a framed viewer has no second switch');
    await until(loaded,30000,'wall previews');await shot(page,'images-light-1440x900');
    await page.reload();await page.frameLocator('#imgframe iframe').locator('.tile').first().waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
    await page.locator('#tab-choices').click();await shot(page,'choices-light-1440x900');
    await page.locator('#tab-health').click();await shot(page,'health-light-1440x900');
    await page.locator('#theme').click();
  });
  await check('canvases and audio in the same frame',async()=>{
    await page.locator('#tab-canvases').click();const boards=page.frameLocator('#canframe iframe');
    await boards.locator('.tile').nth(5).waitFor();assert.equal(await boards.locator('#count').textContent(),'6 canvases');
    await until(async()=>await boards.locator('.picture img').first().evaluate(i=>i.complete&&i.naturalWidth>0),15000,'board render');
    await shot(page,'canvases-dark-1440x900');
    await boards.locator('.tile').first().click();await boards.locator('#preview[open]').waitFor();
    assert.match(await boards.locator('#lb-sub').textContent(),/ · r\d+ · \d+ obj · /);
    await sleep(400);await shot(page,'canvas-open-dark-1440x900');await page.keyboard.press('Escape');
    await page.locator('#tab-audio').click();const clips=page.frameLocator('#audframe iframe');
    await clips.locator('.clip').nth(fixture.made.clips-1).waitFor();await shot(page,'audio-dark-1440x900');
    await page.locator('#tab-tts').click();await page.locator('.speech').first().waitFor();await shot(page,'tts-dark-1440x900');
    await page.locator('#tab-switchboard').click();await page.locator('#sb-agents .sba').nth(5).waitFor();await sleep(600);await shot(page,'switchboard-dark-1440x900');
  });
  await check('speech under what each session is called now',async()=>{
    await page.locator('#tab-tts').click();await page.locator('.speech').first().waitFor();
    const names=()=>page.locator('.speech-agent').allTextContents();
    // Recorded as `pi-daemon-<directory>`; listed by the session's title.
    await until(async()=>(await names()).includes('gallery')&&!(await names()).some(n=>n.startsWith('pi-daemon-')),20000,'session titles');
    const lines=(await names()).filter(n=>n==='gallery').length,first=await page.locator('.speech').first().getAttribute('data-id');
    // `/name`: at the next read of the catalogue the listed lines follow, in place.
    fixture.rename('chord-h1','wall');
    await until(async()=>{
      await fetch(origin+'/api/refresh',{method:'POST',headers:{'content-type':'application/json','x-ag-dash':'1'},body:JSON.stringify({what:['loops']})});
      await sleep(400);const now=await names();
      return now.filter(n=>n==='wall').length===lines&&!now.includes('gallery');
    },20000,'the new name');
    assert.equal(await page.locator('.speech').first().getAttribute('data-id'),first,'the rows were not redrawn');
    const served=await(await get('/api/tts')).json();
    assert.ok(served.records.some(e=>e.record.session==='chord-h1')&&served.records.filter(e=>e.record.session==='chord-h1').every(e=>e.record.agent==='wall'));
  });
  await page.context().close();

  // ---- phone -----------------------------------------------------------------
  const phone=await open({width:390,height:844},{deviceScaleFactor:2,hasTouch:true,isMobile:true});
  await phone.goto(dash.ready.url+'#choices');await phone.locator('.ritem').first().waitFor();
  await check('phone: views at the bottom edge, all in reach',async()=>{
    const bar=await phone.evaluate(()=>({top:document.getElementById('tabs').getBoundingClientRect().top,tabs:[...document.querySelectorAll('.tab')].filter(t=>!t.hidden).map(t=>{const r=t.getBoundingClientRect();return[Math.round(r.left),Math.round(r.right),Math.round(r.width)]})}));
    assert.ok(bar.top>844-70,'the views sit at the bottom');assert.equal(bar.tabs.length,10);
    for(const[left,right,width]of bar.tabs){assert.ok(left>=0&&right<=390,'a view is off screen');assert.ok(width>=38,'a view is too small to press')}
    await fits(phone,'choices');await shot(phone,'choices-dark-390x844');
    // Nothing chosen yet: the page follows the system's scheme.
    await phone.emulateMedia({colorScheme:'light'});
    await until(()=>phone.evaluate(()=>document.documentElement.dataset.theme==='light'),5000,'the system scheme');
    await shot(phone,'choices-light-390x844');await phone.emulateMedia({colorScheme:'dark'});
    await until(()=>phone.evaluate(()=>document.documentElement.dataset.theme==='dark'),5000,'the system scheme');
  });
  await check('phone: one question at a time, nothing clipped',async()=>{
    assert.equal(await phone.locator('#detail').isVisible(),false);
    await phone.locator('.ritem').first().tap();await phone.locator('#detail .opt').first().waitFor();
    assert.equal(await phone.locator('#rail').isVisible(),false);
    const clipped=await phone.evaluate(()=>[...document.querySelectorAll('#detail .opt,#detail h2,#detail .msg')].filter(e=>e.scrollWidth>e.clientWidth+1||e.getBoundingClientRect().right>innerWidth).length);
    assert.equal(clipped,0);await fits(phone,'a question');await shot(phone,'question-dark-390x844');
    await phone.locator('.backrow button').first().tap();await phone.locator('.ritem').first().waitFor();
    assert.equal(await phone.locator('#detail').isVisible(),false);
  });
  await check('phone: every view fits',async()=>{
    for(const tab of['health','mail','sessions','loops','tts','switchboard','audio','canvases']){
      await phone.locator('#tab-'+tab).tap();await sleep(tab==='switchboard'||tab==='canvases'||tab==='sessions'||tab==='mail'?1500:700);
      await fits(phone,tab);await shot(phone,`${tab}-dark-390x844`);
      for(const f of phone.frames().slice(1))assert.ok(await f.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),tab+' frame scrolls sideways');
    }
    await phone.locator('#tab-health').tap();await phone.locator('.hd').first().waitFor();
    assert.equal(await phone.locator('.hm').count(),0);
    await phone.locator('.hd summary').first().tap();assert.ok(await phone.locator('.hd[open] dd').count()>1);
  });
  await check('phone: wall, then a preview with pinch and swipe',async()=>{
    await phone.locator('#tab-images').tap();const wall=phone.frameLocator('#imgframe iframe');
    await wall.locator('.tile').nth(3).waitFor();
    const f=()=>phone.frames().find(x=>x.url().includes('/gallery/index.html'));
    await until(()=>f().evaluate(()=>[...document.querySelectorAll('.pic img')].slice(0,4).every(i=>i.complete&&i.naturalWidth>0)),30000,'phone previews');
    const first=await f().evaluate(()=>document.querySelector('.tile').getBoundingClientRect().top);
    assert.ok(first<110,`first image at ${first}px in the frame`);
    assert.ok((await wall.locator('.vbar').boundingBox()).height<60,'the viewer has one row of tools');
    await fits(phone,'images');await shot(phone,'images-dark-390x844');
    await wall.locator('.tile').nth(2).tap();await wall.locator('#preview[open]').waitFor();
    // The bars step aside: the preview has the whole screen.
    await until(async()=>await phone.locator('#tabs').isHidden(),5000,'immersive');
    await sleep(500);await shot(phone,'preview-dark-390x844');
    const touch=(type,points)=>f().evaluate(([type,points])=>{const stage=document.getElementById('stage');for(const[id,x,y]of points)stage.dispatchEvent(new PointerEvent(type,{pointerId:id,pointerType:'touch',button:0,clientX:x,clientY:y,bubbles:true,isPrimary:id===1}))},[type,points]);
    const zoom=async()=>parseInt(await wall.locator('#zoomlevel').textContent());
    const fit=await zoom();
    await touch('pointerdown',[[1,160,400],[2,230,400]]);await touch('pointermove',[[1,90,400],[2,300,400]]);await touch('pointerup',[[1,90,400],[2,300,400]]);
    assert.ok(await zoom()>fit*2,'a pinch zooms');
    await wall.locator('#fit').evaluate(b=>b.click());assert.equal(await zoom(),fit);
    await touch('pointerdown',[[1,300,400]]);await touch('pointermove',[[1,180,402]]);await touch('pointermove',[[1,80,404]]);await touch('pointerup',[[1,80,404]]);
    await until(async()=>(await wall.locator('#position').textContent()).startsWith('4 /'),5000,'a swipe goes on');
    await wall.locator('#close').tap();await until(async()=>await phone.locator('#tabs').isVisible(),5000,'bars return');
  });
  await phone.context().close();

  assert.deepEqual(errors,[],'page and console errors');
  assert.equal(dash.errors().includes('panicked'),false,dash.errors());
  await writeFile(path.join(out,'receipt.json'),JSON.stringify({ok:true,version:(await dash.state()).version,fixture:fixture.made,viewports:['1440x900','390x844'],themes:['dark','light'],checks},null,2)+'\n');
  console.log(JSON.stringify({ok:true,out,checks:checks.length}));
}finally{
  await browser?.close();await dash?.stop();fixture?.stop();
  if(fixture)await rm(fixture.root,{recursive:true,force:true});
}
