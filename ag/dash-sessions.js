/* The agents that stopped short come first: why, their last words, and one
 * press to continue those that only need a push (never sent by itself).
 *
 * Then the sessions' settings: one row a session with its model, thinking level,
 * context, visual thoughts and what it is to Cacophony; what is selected is changed in the panel
 * beside the list. One EventSource while the pane is visible; the dash reads
 * the fleet only while someone watches.
 *
 * Gestures: click a row to select it alone, its box (or cmd/ctrl-click) to
 * add or remove it, shift-click for a range, a node's box for all of its
 * sessions. Nothing changes until Apply is pressed: the model and thinking
 * level are pi-daemon's own change, the limit and visual thoughts are the
 * session's own commands (/context, /thoughts, /caco-agent-register,
 * /caco-agent-deregister). The same selection takes a
 * message for its agents, and Stop, Kill jobs and Archive (pressed twice).
 *
 * The filter is words, or a rule (model:neon idle:>14d -name:*x): ag picks by
 * it, as `ag sessions --rule` does, and says how many it can't tell yet. */
(()=>{
'use strict';
const{$,el,icon,ago}=ag;
const root=$('sessions'),list=$('ss-list'),edit=$('ss-edit');
const narrow=matchMedia('(max-width:900px)');
/** A change to more sessions than this is confirmed with a second press. */
const CONFIRM_OVER=8;
const LEVELS=['off','minimal','low','medium','high','xhigh','max'];
const SHORT={minimal:'min',medium:'med'};
const LIMIT=/^(\d+(?:\.\d+)?)\s*([km]?)$/i;
let data=null,source=null,visible=false,closed=false,busy=false,pending=null;
/** How a result names what was done. */
const DONE={undo:'Put back',set:'Changed',message:'Sent to',continue:'Continued',leave:'Left',stop:'Stopped',jobs:'Stopped the jobs of',archive:'Archived',rename:'Renamed'};
const ACTS={stop:'Stop',jobs:'Kill jobs',archive:'Archive'};
let selected=new Set(),anchor=null,filter='',draft={},result=null,armed='',armTimer=0,built=false;
let whenBusy='steer',renaming=false;
/** Questions asked in words shown before the rest are folded away. */
const ASKED=5;
const STOPS=['failed','cut','asked'];
let unfolded=false;

// ---- data ----------------------------------------------------------------
let recent=false;
const inScope=s=>!recent||s.recent;
const chosen=()=>(data?.sessions||[]).filter(s=>selected.has(s.key));
/** A filter with a term in it is a rule, which ag reads; plain words are looked for here. */
const TERM=/(^|\s)-?[a-z]+:/i;
const TERMS=['model:','idle:>14d','name:','node:','project:','state:stopped','context:>200k','thinking:'];
const ruled=()=>TERM.test(filter);
/** What the rule picks: `{of, keys, untold, error}`; `of` is the rule it answers. */
let picks=null,asked=0,askTimer=0,reading=false;
async function ask(read){
  const of=filter.trim(),n=++asked;
  if(read){reading=true;render()}
  let next;
  try{
    const r=await fetch('/api/sessions/match?rule='+encodeURIComponent(of)+(read?'&read=1':''),{credentials:'same-origin',cache:'no-store',headers:{'x-ag-dash':'1'}});
    const value=await r.json().catch(()=>({}));
    next=r.ok?{of,keys:new Set(value.keys),untold:value.untold}:{of,keys:new Set(),untold:0,error:value.error||'HTTP '+r.status};
  }catch(e){next={of,keys:new Set(),untold:0,error:e.message}}
  if(read)reading=false;
  // A later rule was typed: its answer counts.
  if(n!==asked||of!==filter.trim())return;
  picks=next;prune();render();
}
const shown=()=>{const q=filter.trim().toLowerCase(),rule=ruled();return(data?.sessions||[]).filter(s=>inScope(s)&&(rule?!!picks?.keys.has(s.key):!q||`${s.title} ${s.host} ${s.id} ${s.model||''} ${s.cacophony?.project||''} ${s.cacophony?.agent||''}`.toLowerCase().includes(q)))};
/** Those of `rows` that stopped short and were not left so: failed runs, then
 * those stopped part-way, then those that asked; the latest first in each. */
const stopped=rows=>rows.filter(s=>s.stopped&&!s.stopped.seen).sort((a,b)=>STOPS.indexOf(a.stopped.kind)-STOPS.indexOf(b.stopped.kind)||b.stopped.since_ms-a.stopped.since_ms);
/** What a session is to Cacophony, in a word. */
const standing=s=>s.cacophony?.kind||'not registered';
const modelOf=id=>data?.models.find(m=>m.id===id);
const tokens=n=>n>=1e6?(n/1e6).toFixed(n%1e6?1:0).replace(/\.0$/,'')+'M':n>=1e3?Math.round(n/1e3)+'k':String(n);
/** A limit as typed (500k, 1.2m, 300000) in tokens; NaN when it is not one. */
function limitOf(text){const m=LIMIT.exec(String(text).trim());if(!m)return NaN;return Math.round(Number(m[1])*({k:1e3,m:1e6}[m[2].toLowerCase()]||1))}
/** What every one of these has in common, or null. */
const common=(items,of)=>{const all=new Set(items.map(of));return all.size===1?[...all][0]:null};
const changes=()=>Object.keys(draft).filter(k=>draft[k]!==undefined&&draft[k]!==false);
function apply(next){
  // A read that arrives while a change is being sent waits for its answer.
  if(busy){pending=next;return}
  data=next;pending=null;
  if(ruled()&&!reading)ask();
  $('ss-recent').title=`Working or active in the last ${data.window_minutes} minutes`;
  prune();
  if(!selected.size)reset();
  render();
}
function open(){
  if(source||closed||!visible||document.hidden)return;
  source=new EventSource('/api/sessions/events');
  source.addEventListener('sessions',e=>{try{apply(JSON.parse(e.data))}catch{}status()});
  source.onopen=source.onerror=()=>status();
}
function shut(){source?.close();source=null}
narrow.addEventListener('change',()=>status());
function status(rows){
  const s=$('ss-status');let text='',cls='';
  if(!data)text=source&&source.readyState===2?'Not connected':'Reading the fleet…';
  else{
    const failed=data.nodes.filter(n=>n.state==='error');
    const offline=data.nodes.filter(n=>n.state==='offline');
    const n=(rows||shown()).length,total=data.sessions.length;
    text=n===total?`${total} session${total===1?'':'s'} · ${data.working} working`:`${n} of ${total} sessions`;
    if(data.endings_pending)text+=` · reading ${data.endings_pending}`;
    if(offline.length)text+=` · ${offline.length} offline`;
    if(failed.length){text+=` · ${failed.map(n=>n.host).join(', ')} not read`;cls='warn'}
    if(visible&&source&&source.readyState!==1){text+=' · reconnecting';cls='warn'}
  }
  s.textContent=narrow.matches?text.replace(' · ','\n'):text;
  $('ss-filter').placeholder=narrow.matches?'Filter':'Filter, or model:neon idle:>14d';
  s.title=[text,...(data?.nodes||[]).filter(n=>n.state==='offline').map(n=>n.host+': '+(n.error||'offline'))].join('\n');s.className='status'+(cls?' '+cls:'');
}

// ---- the list --------------------------------------------------------------
function next(text){const s=el('span',{class:'sv next'},icon('right'));s.append(text);return s}
function contextCell(s,pick){
  const c=s.context||{},cell=el('div',{class:'sc'});
  if(pick&&(draft.context!==undefined||draft.compact)){
    const parts=[];
    if(draft.context!==undefined)parts.push(draft.context==='off'?'no limit':tokens(limitOf(draft.context)));
    if(draft.compact)parts.push('compact');
    cell.classList.add('next');cell.append(el('div',{class:'cn'},icon('right'),parts.join(' · ')));
  }else{
    const line=el('div',{class:'cn'});
    line.append(el('b',{text:s.context_pending?'…':c.tokens!==undefined?tokens(c.tokens):'–'}));
    if(s.context_pending)line.title='Token count pending';
    if(s.context_pending&&c.limit)line.append(' · ',el('span',{class:'own',title:'Its own limit',text:tokens(c.limit)}));
    if(c.compact_at)line.append(' of ',c.limit?el('span',{class:'own',title:'Its own limit',text:tokens(c.compact_at)}):tokens(c.compact_at));
    cell.append(line);
  }
  const full=c.tokens&&c.compact_at?Math.min(1,c.tokens/c.compact_at):0;
  const gauge=el('div',{class:'gauge'+(full>=.85?' warm':'')});gauge.style.setProperty('--fill',(full*100).toFixed(1)+'%');
  if(c.tokens!==undefined&&c.window)gauge.title=`${c.tokens.toLocaleString()} of a ${tokens(c.window)} window`+(c.compact_at?`; compacts at ${tokens(c.compact_at)}`:'');
  cell.append(gauge);
  return cell;
}
function row(s,providers){
  const pick=selected.has(s.key),m=String(s.model||'');
  const r=el('div',{class:'sr',role:'row','aria-selected':String(pick),'data-key':s.key});
  const box=el('input',{type:'checkbox',class:'sk','aria-label':'Select '+s.title});box.checked=pick;
  const title=el('div',{class:'st'+(s.working?' working':''),title:`${s.title}\n${s.key}${s.cwd?'\n'+s.cwd:''}`},el('b',{text:s.title}));
  const c=s.cacophony,agent=c&&c.kind!=='deregistered';
  if(agent)title.append(el('small',{text:c.project}));
  let caco;
  if(pick&&draft.cacophony)caco=next(draft.cacophony);
  else if(agent){
    caco=el('span',{class:'sv',title:`${c.agent} in ${c.project}`},c.project,el('i',{text:' · '+(c.kind==='managed'?'managed':c.agent.replace(/^visiting-/,''))}));
  }else caco=el('span',{class:'sv none',text:s.settings_pending?'…':c?'deregistered':'–'});
  caco.classList.add('sca');
  let model;
  if(pick&&draft.model)model=next(draft.model.slice(draft.model.indexOf('/')+1));
  else if(s.settings_pending)model=el('span',{class:'sv none',text:'…',title:'Settings pending'});
  else if(!m)model=el('span',{class:'sv none',text:'–'});
  else{
    const cut=m.indexOf('/');
    model=el('span',{class:'sv',title:m});
    if(providers>1&&cut>0)model.append(el('i',{text:m.slice(0,cut+1)}));
    model.append(m.slice(cut+1));
  }
  model.classList.add('smd');
  const thinking=pick&&draft.thinking?next(draft.thinking):el('span',{class:'sv'+(s.thinking?'':' none'),text:s.settings_pending?'…':s.thinking||'–'});
  thinking.classList.add('sth');
  const t=s.thoughts||{},can=s.commands?.includes('thoughts');
  let thoughts;
  if(pick&&(draft.thoughts||draft.style!==undefined)){
    const style=draft.style!==undefined?draft.style:t.style;
    thoughts=next([draft.thoughts||t.choice||'auto',style].filter(Boolean).join(' · '));
  }else if(s.settings_pending)thoughts=el('span',{class:'sv none',text:'…'});
  else if(!can)thoughts=el('span',{class:'sv none',title:'This session has no /thoughts',text:'–'});
  else thoughts=el('span',{class:'sv'+(t.choice==='on'?' on':t.choice==='off'?' none':''),title:t.style||null,text:[t.choice||'auto',t.style].filter(Boolean).join(' · ')});
  thoughts.classList.add('stt');
  r.append(box,title,el('div',{class:'sx'},model,thinking,thoughts,caco),contextCell(s,pick));
  return r;
}
/** One agent that stopped short. */
function stopRow(s){
  const stop=s.stopped,r=el('div',{class:'zr '+stop.kind,'data-stop':s.key});
  const say=(text,run,title,cls)=>el('button',{class:cls||null,title:title||null,disabled:busy||null,onclick:run},text);
  r.append(
    el('button',{class:'zt',title:`${s.title}\n${s.key}`,onclick:()=>show(s.key)},el('b',{text:s.title}),el('span',{text:s.host})),
    el('div',{class:'zw'},el('span',{class:'zy',text:stop.why,title:stop.error||null}),stop.said?el('q',{text:stop.said,title:stop.said}):''),
    el('time',{'data-ago':stop.since_ms,text:ago(stop.since_ms),title:new Date(stop.since_ms).toLocaleString()}),
    el('div',{class:'za'},
      stop.next==='continue'?say('Continue',()=>on(s,'continue')):stop.next==='model'?say('Choose model',()=>answer(s.key,'model')):say('Reply',()=>answer(s.key,'text')),
      say('Leave',()=>on(s,'leave'),'Fine as it is: not shown here again until it next works','ghost')));
  return r;
}
/** The agents that stopped short, above the table: those that broke off,
 * then those that asked in words. Nothing when none has. */
function stops(rows){
  const all=stopped(rows),out=[];if(!all.length)return out;
  const head=(name,n,...more)=>el('div',{class:'zh'},el('span',{class:'label',text:name}),el('span',{class:'n',text:String(n)}),el('span',{class:'spacer'}),...more);
  const broke=all.filter(s=>s.stopped.kind!=='asked'),asked=all.filter(s=>s.stopped.kind==='asked');
  const push=broke.filter(s=>s.stopped.next==='continue'),sure=armed==='continue';
  if(broke.length)out.push(head('Stopped',broke.length,push.length>1?el('button',{class:sure?'primary':null,disabled:busy||null,title:'Those that only need a push',onclick:()=>{
    if(push.length>CONFIRM_OVER&&!arm('continue')){render();return}
    disarm();act('continue',push);
  }},sure?`Confirm: ${push.length} agents`:`Continue ${push.length}`):''),...broke.map(stopRow));
  if(asked.length){
    const kept=unfolded||asked.length<=ASKED+1?asked:asked.slice(0,ASKED);
    out.push(head('Asked you',asked.length),...kept.map(stopRow));
    if(kept.length<asked.length)out.push(el('button',{class:'zm ghost',onclick:()=>{unfolded=true;render()}},`${asked.length-kept.length} more`));
  }
  return[el('div',{class:'zs',role:'group','aria-label':'Agents that stopped short'},...out)];
}
/** What a rule picks, and the press that selects it; the terms while none is typed yet. */
function ruleBar(rows){
  const box=$('ss-filter');
  if(ruled()){
    if(picks?.error&&picks.of===filter.trim())return[el('div',{class:'zq bad',role:'status'},el('b',{text:picks.error}))];
    if(!picks)return[];
    const n=rows.length,all=n>0&&rows.every(s=>selected.has(s.key));
    return[el('div',{class:'zq',role:'status'},el('b',{text:n===1?'1 session':`${n} sessions`}),
      picks.untold?el('span',{class:'n',text:`${picks.untold} not known yet`}):'',
      picks.untold?el('button',{disabled:reading||null,title:'Asks these agents for their model or context',onclick:()=>ask(true)},reading?'Asking…':`Ask ${picks.untold}`):'',
      el('span',{class:'spacer'}),
      n&&!all?el('button',{class:'primary',onclick:()=>{selected=new Set(rows.map(s=>s.key));changed()}},n===1?'Select it':`Select all ${n}`):'')];
  }
  if(document.activeElement!==box||filter.trim())return[];
  return[el('div',{class:'zq'},...TERMS.map(t=>el('button',{class:'term ghost',onpointerdown:e=>e.preventDefault(),onclick:()=>{box.value=t;box.focus();box.dispatchEvent(new Event('input'))}},t)))];
}
/** Select this session alone, and show it in the table and the panel. */
function show(key){
  selected=new Set([key]);anchor=key;if(narrow.matches)root.classList.add('open');changed();
  [...list.querySelectorAll('.sr')].find(r=>r.dataset.key===key)?.scrollIntoView({block:'nearest'});
}
/** Select it alone, where the answer is given: its message or its model. */
function answer(key,field){
  const at=list.scrollTop;selected=new Set([key]);anchor=key;if(narrow.matches)root.classList.add('open');changed();
  list.scrollTop=at;f[field].focus();
}
function render(){
  const rows=shown();status(rows);
  if(!data){list.replaceChildren();draw();return}
  const providers=new Set(data.sessions.map(s=>String(s.model||'').split('/')[0])).size;
  const kids=[...ruleBar(rows),...stops(rows)];
  if(rows.length){
    const all=el('input',{type:'checkbox',class:'sk','aria-label':'Select every session shown'});
    const n=rows.filter(s=>selected.has(s.key)).length;all.checked=n===rows.length;all.indeterminate=n>0&&n<rows.length;
    all.onchange=()=>{for(const s of rows)all.checked?selected.add(s.key):selected.delete(s.key);changed()};
    kids.push(el('div',{class:'sh',role:'row'},all,el('span',{class:'label',text:'Session'}),el('span',{class:'label smd',text:'Model'}),el('span',{class:'label sth',text:'Thinking'}),el('span',{class:'label shc',text:'Context'}),el('span',{class:'label stt',text:'Visual thoughts'}),el('span',{class:'label sca',text:'Cacophony'})));
  }
  for(const node of data.nodes){
    const mine=rows.filter(s=>s.host===node.host);
    if(!mine.length&&node.state!=='error')continue;
    const head=el('div',{class:'sn'+(node.state==='error'?' error':'')});
    if(mine.length){
      const box=el('input',{type:'checkbox',class:'sk','aria-label':'Select every session on '+node.host});
      const n=mine.filter(s=>selected.has(s.key)).length;box.checked=n===mine.length;box.indeterminate=n>0&&n<mine.length;
      box.onchange=()=>{for(const s of mine)box.checked?selected.add(s.key):selected.delete(s.key);changed()};
      head.append(el('label',null,box,el('span',{class:'node',text:node.host})),el('span',{class:'n',text:String(mine.length)}));
    }else head.append(el('span',{class:'node',text:node.host}),el('span',{class:'n',text:node.error||'not read'}));
    kids.push(head);
    for(const s of mine)kids.push(row(s,providers));
  }
  if(!rows.length&&!data.nodes.some(n=>n.state==='error')&&!(ruled()&&picks?.error)){
    const none=el('div',{class:'empty'},icon('sessions'),el('strong',{text:picks?.error&&ruled()?'Not a rule':filter.trim()?'No session matches':'No sessions'}));
    kids.push(none);
  }
  list.replaceChildren(...kids);
  draw();
}
/** The selection changed: the result of the last change no longer describes it. */
function changed(){result=null;disarm();if(!selected.size){reset();root.classList.remove('open')}render()}
function reset(){draft={};result=null;renaming=false;disarm();if(built){f.context.value='';f.style.value=''}}
function disarm(){armed='';clearTimeout(armTimer)}
/** The first press of something that wants two; true once it is armed. */
function arm(what){
  if(armed===what){disarm();return true}
  armed=what;clearTimeout(armTimer);armTimer=setTimeout(()=>{armed='';draw()},5000);draw();return false;
}
list.addEventListener('click',e=>{
  const r=e.target.closest('.sr');if(!r)return;
  const key=r.dataset.key,keys=[...list.querySelectorAll('.sr')].map(x=>x.dataset.key);
  if(e.target.closest('.sk')||e.metaKey||e.ctrlKey){selected.has(key)?selected.delete(key):selected.add(key);anchor=key}
  else if(e.shiftKey&&anchor&&keys.includes(anchor)){
    const a=keys.indexOf(anchor),b=keys.indexOf(key);
    for(const k of keys.slice(Math.min(a,b),Math.max(a,b)+1))selected.add(k);
    getSelection()?.removeAllRanges();
  }else{
    const only=selected.size===1&&selected.has(key);
    selected=new Set(only&&!narrow.matches?[]:[key]);anchor=key;
    if(narrow.matches)root.classList.add('open');
    const s=selected.size&&data.sessions.find(s=>s.key===key);
    if(s&&(s.settings_pending||s.context_pending))fetch('/api/sessions?focus='+encodeURIComponent(key),{headers:{'x-ag-dash':'1'},cache:'no-store'}).catch(()=>{});
  }
  changed();
});

// ---- the panel -------------------------------------------------------------
const f={};
function field(label,...kids){
  const now=el('span');
  return{now,box:el('div',{class:'sf'},el('div',{class:'label'},label,now),...kids)};
}
/** One of several: `get()` is the pressed one, `set(v)` is called on a press. */
function seg(names,label,get,set){
  const box=el('div',{class:'seg',role:'group','aria-label':label});
  box.onclick=e=>{const b=e.target.closest('button');if(b)set(b.dataset.v)};
  box.fill=(values,current)=>{
    if(box.dataset.of!==values.join()){box.dataset.of=values.join();box.replaceChildren(...values.map(v=>el('button',{'data-v':v,title:v,text:names[v]||v})))}
    for(const b of box.children){b.setAttribute('aria-pressed',String(get()===b.dataset.v));b.classList.toggle('cur',b.dataset.v===current)}
  };
  return box;
}
/** A field of the change, pressed again to leave it as it is. */
const pick=(names,key,label)=>seg(names,label,()=>draft[key],v=>{draft[key]=draft[key]===v?undefined:v;touched()});
function build(){
  built=true;
  f.back=el('div',{class:'se-back'},el('button',{class:'ghost',onclick:()=>{root.classList.remove('open')}},icon('back'),'Sessions'));
  f.title=el('b');f.sub=el('span');
  f.name=el('input',{type:'text',maxlength:'200',autocomplete:'off','aria-label':'Session title'});
  f.name.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();rename()}else if(e.key==='Escape'){e.stopPropagation();renaming=false;draw()}};
  f.name.onblur=()=>{if(renaming&&!busy){renaming=false;draw()}};
  f.rename=el('button',{class:'icon ghost','aria-label':'Rename',title:'Rename',onclick:()=>{renaming=true;draw();f.name.value=chosen()[0]?.title||'';f.name.focus();f.name.select()}},icon('edit'));
  f.head=el('div',{class:'se-head'},f.title,f.name,f.rename,el('button',{class:'icon ghost se-close','aria-label':'Clear the selection',title:'Clear the selection (Esc)',onclick:clear},icon('close')),f.sub);
  f.acts=el('div',{class:'se-acts'});
  for(const[action,label]of Object.entries(ACTS)){const b=el('button',{'data-act':action,onclick:()=>act(action)},label);f[action]=b;f.acts.append(b)}
  f.stop.prepend(icon('stop'));
  f.text=el('textarea',{rows:'2',maxlength:'8000','aria-label':'Message for the selected agents',placeholder:'Message'});
  f.text.oninput=()=>{result=null;disarm();draw()};
  f.text.onkeydown=e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();message()}};
  f.busy=seg({steer:'Steer',queue:'Queue'},'A working agent reads it',()=>whenBusy,v=>{whenBusy=v;draw()});
  f.send=el('button',{class:'primary',onclick:message});
  f.msg=el('div',{class:'se-msg'},f.text,el('div',{class:'line'},f.busy,f.send));
  f.model=el('select',{'aria-label':'Model'});
  f.model.onchange=()=>{draft.model=f.model.value||undefined;touched()};
  f.modelField=field('Model',f.model);
  f.thinking=pick(SHORT,'thinking','Thinking level');
  f.thinkingField=field('Thinking',f.thinking);
  f.context=el('input',{type:'text',inputmode:'decimal',autocomplete:'off',spellcheck:'false','aria-label':'Context limit',placeholder:'500k'});
  f.context.oninput=()=>{const v=f.context.value.trim();draft.context=v||undefined;touched()};
  f.nolimit=el('button',{title:'Compact at the model’s own threshold',onclick:()=>{draft.context=draft.context==='off'?undefined:'off';f.context.value='';touched()}},'No limit');
  f.compact=el('button',{onclick:()=>{draft.compact=!draft.compact;touched()}},'Compact now');
  f.contextField=field('Context limit',el('div',{class:'line'},f.context,f.nolimit),f.compact);
  f.thoughts=pick({on:'On',off:'Off',auto:'Auto'},'thoughts','Visual thoughts');
  f.style=el('input',{type:'text',autocomplete:'off',maxlength:'300','aria-label':'Visual thoughts style',placeholder:'Style'});
  f.style.oninput=()=>{draft.style=f.style.value.trim()||undefined;touched()};
  f.nostyle=el('button',{onclick:()=>{draft.style=draft.style===''?undefined:'';f.style.value='';touched()}},'No style');
  f.thoughtsField=field('Visual thoughts',f.thoughts,el('div',{class:'line'},f.style,f.nostyle));
  f.caco=pick({register:'Register',deregister:'Deregister'},'cacophony','Cacophony');
  f.agent=el('div',{class:'id'});
  f.cacoField=field('Cacophony',f.agent,f.caco);
  f.result=el('div',{class:'se-res',role:'status'});
  f.apply=el('button',{class:'primary',onclick:send});
  f.reset=el('button',{class:'ghost',onclick:()=>{reset();render()}},'Reset');
  edit.replaceChildren(f.back,f.head,f.acts,f.msg,f.modelField.box,f.thinkingField.box,f.contextField.box,f.thoughtsField.box,f.cacoField.box,
    el('div',{class:'se-apply'},f.result,el('div',{class:'line'},f.apply,f.reset)));
}
/** A field of the change was set or cleared. */
function touched(){result=null;disarm();render()}
function clear(){selected.clear();anchor=null;changed()}
/** What is wrong with the change as it stands, or ''. */
function invalid(){
  if(draft.context!==undefined&&draft.context!=='off'){const n=limitOf(draft.context);if(!(n>=20000))return'A limit is at least 20k'}
  return'';
}
function draw(){
  const picked=chosen(),n=picked.length;
  edit.hidden=!n;
  const bar=$('ss-selection');bar.classList.toggle('idle',!n);$('ss-count').textContent=n===1?picked[0].title:`${n} selected`;
  if(!n){root.classList.remove('open');return}
  if(!built)build();
  const hosts=[...new Set(picked.map(s=>s.host))];
  if(n!==1)renaming=false;
  f.title.textContent=n===1?picked[0].title:`${n} sessions`;
  f.title.hidden=renaming;f.name.hidden=!renaming;f.rename.hidden=n!==1||renaming;
  f.sub.textContent=n===1?`${picked[0].host} · ${picked[0].id}`:hosts.join(' · ');
  // What is done to the selection at once: each is pressed twice.
  for(const[action,label]of Object.entries(ACTS)){
    const b=f[action],on=armed===action;
    b.classList.toggle('armed',on);b.lastChild.textContent=on?(n===1?`${label}?`:`${label} ${n}?`):label;
    b.disabled=busy||(action==='stop'&&!picked.some(s=>s.working));
  }
  f.busy.fill(['steer','queue']);
  f.busy.children[0].title='A working agent reads it at its next step';f.busy.children[1].title='A working agent reads it after its turn';
  f.send.disabled=busy||!f.text.value.trim();
  f.send.replaceChildren(icon('send'),armed==='message'?`Confirm: ${n} agents`:n===1?'Send':`Send to ${n}`);
  // The models every selected session's node lists, by provider.
  const nodes=hosts.map(h=>data.nodes.find(x=>x.host===h)?.models||[]);
  const ids=(nodes[0]||[]).filter(id=>nodes.every(of=>of.includes(id)));
  const stamp=ids.join('\n');
  if(f.model.dataset.of!==stamp){
    f.model.dataset.of=stamp;
    const groups=new Map();
    for(const id of ids){const p=id.slice(0,id.indexOf('/'));if(!groups.has(p))groups.set(p,[]);groups.get(p).push(id)}
    f.model.replaceChildren(el('option',{value:'',text:'Keep'}),...[...groups].map(([p,of])=>{
      const g=el('optgroup',{label:p});for(const id of of)g.append(el('option',{value:id,text:modelOf(id)?.name||id.slice(p.length+1)}));return g}));
  }
  if(draft.model&&!ids.includes(draft.model))draft.model=undefined;
  f.model.value=draft.model||'';f.model.classList.toggle('next',!!draft.model);
  const model=common(picked,s=>s.model||'');
  f.modelField.now.textContent=model===null?`${new Set(picked.map(s=>s.model)).size} models`:model.slice(model.indexOf('/')+1);
  // The levels the model to be has: the chosen one's, or what the sessions' own share.
  const having=draft.model?[draft.model]:[...new Set(picked.map(s=>s.model).filter(Boolean))];
  const levels=LEVELS.filter(l=>having.length&&having.every(id=>modelOf(id)?.thinking.includes(l)));
  if(draft.thinking&&!levels.includes(draft.thinking))draft.thinking=undefined;
  const level=common(picked,s=>s.thinking||'');
  f.thinking.fill(levels,level);f.thinkingField.box.hidden=!levels.length;
  f.thinkingField.now.textContent=level===null?'mixed':level;
  const limit=common(picked,s=>s.context?.limit||0);
  f.contextField.now.textContent=limit===null?'mixed':limit?tokens(limit):'none';
  if(picked.some(s=>s.settings_pending))f.contextField.now.textContent='…';
  const can=name=>picked.some(s=>s.commands?.includes(name));
  f.context.disabled=draft.context==='off'||!can('context');f.nolimit.disabled=!can('context');
  f.context.classList.toggle('next',draft.context!==undefined&&draft.context!=='off'&&!invalid());
  f.context.classList.toggle('bad',!!invalid());
  f.nolimit.setAttribute('aria-pressed',String(draft.context==='off'));
  f.compact.setAttribute('aria-pressed',String(!!draft.compact));
  const choice=common(picked,s=>s.thoughts?.choice||'auto'),style=common(picked,s=>s.thoughts?.style||'');
  f.thoughts.fill(['on','off','auto'],choice);
  f.thoughtsField.box.hidden=!can('thoughts');
  f.thoughtsField.now.textContent=picked.some(s=>s.settings_pending)?'…':choice===null?'mixed':choice;
  f.style.placeholder=style||'Style';f.style.disabled=draft.style==='';
  f.style.classList.toggle('next',!!draft.style);
  f.nostyle.hidden=!picked.some(s=>s.thoughts?.style)&&draft.style!=='';
  f.nostyle.setAttribute('aria-pressed',String(draft.style===''));
  // What they are to Cacophony: one's agent and project, or how many of each.
  const kinds=new Map();
  for(const kind of['visiting','managed','deregistered','not registered']){const count=picked.filter(s=>standing(s)===kind).length;if(count)kinds.set(kind,count)}
  f.cacoField.now.textContent=kinds.size===1?[...kinds.keys()][0]:[...kinds].map(([kind,count])=>`${count} ${kind==='not registered'?'not':kind}`).join(' · ');
  f.cacoField.now.title=f.cacoField.now.textContent;
  const one=n===1&&picked[0].cacophony?.agent?picked[0].cacophony:null;
  f.agent.hidden=!one;f.agent.textContent=one?`${one.project} · ${one.agent}`:'';
  const offered=['register','deregister'].filter(v=>can('caco-agent-'+v));
  if(draft.cacophony&&!offered.includes(draft.cacophony))draft.cacophony=undefined;
  f.caco.fill(offered);f.caco.hidden=!offered.length;
  f.cacoField.box.hidden=!offered.length&&kinds.size===1&&kinds.has('not registered');
  // What Apply will do, and what the last one did.
  const some=changes().length>0,wrong=invalid();
  f.apply.disabled=busy||!some||!!wrong;f.reset.disabled=busy||!some;
  f.apply.classList.toggle('spin',busy);
  f.apply.textContent=busy?'Working…':armed==='set'?`Confirm: change ${n} sessions`:n===1?'Apply':`Apply to ${n} sessions`;
  f.result.className='se-res';f.result.replaceChildren();
  if(wrong){f.result.classList.add('bad');f.result.append(el('b',null,icon('alert'),wrong))}
  else if(result)report();
}
/** What the last change or action came to: its headline, and whether all of it worked. */
function summary(r){
  if(r.error)return{ok:false,text:r.error};
  const failed=r.receipts.filter(x=>!x.ok);
  if(failed.length)return{ok:false,text:`${failed.length} of ${r.receipts.length} refused`};
  return{ok:true,text:`${DONE[r.what]} ${r.count===1?r.title:r.count+' sessions'}`};
}
function report(){
  const head=summary(result);
  f.result.classList.add(head.ok?'ok':'bad');
  if(result.undo)f.result.append(el('button',{class:'ghost',onclick:takeBack(result)},'Undo'));
  f.result.append(el('b',null,icon(head.ok?'check':'close'),head.text));
  if(result.error)return;
  const failed=result.receipts.filter(r=>!r.ok),notes=new Set();
  for(const r of failed.slice(0,6))f.result.append(el('div',{text:`${result.titles[r.agent]||r.agent} · ${r.text}: ${r.error||r.notices?.[0]||'refused'}`}));
  if(failed.length>6)f.result.append(el('div',{text:`and ${failed.length-6} more`}));
  // What a session said back: its own command's answer, or that Cacophony was not told.
  const said=result.what==='set'?/^(model |thinking |\/caco-agent-)/:/^(message|\/jobs)/;
  for(const r of result.receipts)if(r.ok&&said.test(r.text))for(const note of r.notices||[])if(note!=='already so')notes.add(note);
  for(const note of [...notes].slice(0,3))f.result.append(el('span',{text:note}));
}
/** Send a change or an action for the selection (or for `those`, whose result
 * is said in passing); `done` runs when all of it worked. */
async function run(what,path,body,done,those){
  const picked=those||chosen(),n=picked.length;
  if(busy||!n)return;
  body.sessions=what==='undo'?[]:picked.map(s=>s.key);
  const titles=Object.fromEntries(picked.map(s=>[s.key,s.title]));
  busy=true;result=null;if(those)render();else draw();
  let out;
  try{
    const r=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-ag-dash':'1'},body:JSON.stringify(body)});
    const value=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(value.error||('HTTP '+r.status));
    out={what,receipts:value.receipts||[],count:n,title:picked[0].title,titles,undo:value.undo,picked};
    // The answer carries the read after it: an older one is dropped.
    busy=false;pending=null;
    if(value.sessions)apply(value.sessions);
    if(!value.failed)done?.();
  }catch(e){out={error:e.message}}
  busy=false;result=out;
  // Nothing is selected any more (archived, or gone): the dash says what happened.
  if(those||!selected.size){const head=summary(out);result=null;window.toast?.(head.text,head.ok?'':'bad',out.undo&&takeBack(out))}
  if(pending)apply(pending);else render();
}
function send(){
  const n=selected.size;
  if(busy||!n||!changes().length||invalid())return;
  if(n>CONFIRM_OVER&&!arm('set'))return;
  disarm();
  const body={};
  if(draft.model)body.model=draft.model;
  if(draft.thinking)body.thinking=draft.thinking;
  if(draft.context!==undefined)body.context=draft.context;
  if(draft.compact)body.compact=true;
  if(draft.thoughts)body.thoughts=draft.thoughts;
  if(draft.style!==undefined)body.thoughts_style=draft.style;
  if(draft.cacophony)body.cacophony=draft.cacophony;
  // What worked is done with: the change is kept only when part of it was refused.
  run('set','/api/sessions/set',body,reset);
}
function message(){
  const text=f.text.value.trim(),n=selected.size;
  if(busy||!n||!text)return;
  if(n>CONFIRM_OVER&&!arm('message'))return;
  disarm();
  run('message','/api/sessions/act',{action:'message',text,when_busy:whenBusy},()=>{f.text.value=''});
}
function act(action,those){
  if(busy||!those&&(!selected.size||!arm(action)))return;
  run(action,'/api/sessions/act',{action},undefined,those);
}
/** Undoes what a result says was done. */
/** Its result is said where the change's was: in the panel while the same sessions are selected. */
const takeBack=done=>()=>{
  const same=selected.size===done.picked.length&&done.picked.every(s=>selected.has(s.key));
  run('undo','/api/sessions/act',{action:'undo',text:done.undo},undefined,same?undefined:done.picked);
};
const on=(s,action)=>act(action,[s]);
function rename(){
  const title=f.name.value.trim().replace(/\s+/g,' '),now=chosen()[0];
  if(busy||!now||!title||title===now.title){renaming=false;draw();return}
  run('rename','/api/sessions/act',{action:'rename',title},()=>{renaming=false});
}

// ---- wiring ----------------------------------------------------------------
// Filtering must never leave hidden targets armed for a bulk change.
function prune(){
  if(!selected.size)return;
  const keys=new Set(shown().map(s=>s.key));
  for(const key of selected)if(!keys.has(key)){selected.delete(key);disarm()}
}
function refilter(){
  $('ss-all').setAttribute('aria-pressed',String(!recent));
  $('ss-recent').setAttribute('aria-pressed',String(recent));
  prune();anchor=null;list.scrollTop=0;changed();
}
$('ss-all').onclick=()=>{recent=false;refilter()};
$('ss-recent').onclick=()=>{recent=true;refilter()};
$('ss-filter').oninput=e=>{
  filter=e.target.value;clearTimeout(askTimer);
  if(!ruled())picks=null;else askTimer=setTimeout(ask,150);
  refilter();
};
$('ss-filter').onfocus=$('ss-filter').onblur=()=>{if(!filter.trim())render()};
$('ss-message').onclick=()=>{root.classList.add('open');f.text?.focus()};
$('ss-change').onclick=()=>{root.classList.add('open')};
$('ss-clear').onclick=clear;
document.addEventListener('keydown',e=>{
  if(!visible)return;
  if(e.key==='Escape'){
    if(e.target.matches('input,textarea,select')){e.target.blur();return}
    if(root.classList.contains('open')&&narrow.matches)root.classList.remove('open');
    else if(selected.size)clear();
  }else if(e.key==='a'&&(e.metaKey||e.ctrlKey)&&!e.target.matches('input,textarea,select')){
    e.preventDefault();selected=new Set(shown().map(s=>s.key));changed();
  }
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)shut();else open()});
window.agSessions={
  /** Open the tab on what a rule finds. */
  find(rule){$('tab-sessions').click();const box=$('ss-filter');box.value=rule;box.dispatchEvent(new Event('input',{bubbles:true}))},
  visibility(on){visible=on;if(on)open();else shut();status()},
  async refresh(){try{const r=await fetch('/api/sessions?fresh=1',{credentials:'same-origin',cache:'no-store'});if(r.ok)apply(await r.json())}catch{}},
  close(){closed=true;shut()},
};
window.addEventListener('pagehide',shut);
window.addEventListener('pageshow',open);
visible=!root.hidden;if(visible)open();
})();
