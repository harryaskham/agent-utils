/* The speech switchboard: microphones on the left, agents in roster order in
 * the middle, sinks on the right, a wire per route. One EventSource while the
 * pane is visible; the dash reads the fleet only while someone watches.
 *
 * Gestures: click, cmd/ctrl-click, shift-click or drag down the agents to
 * select; drag on (or from a T, N or mic jack) to a sink, a microphone or an
 * Off target to route, reroute or cancel; click a jack to switch it. Every
 * change is the session's own command (/tts, /narrate, /call, /stt, /ptt).
 * Speech (the selection's bar) sets how they sound: voice, speed, style,
 * prefix and suffix, spoken questions, the rewrite profile each line goes
 * through (Pi's agentUtils.tts.rewrite), narration's phases.
 * Defaults lists what an agent does that keeps none of its own, who keeps
 * their own, and changes either. */
(()=>{
'use strict';
const $=id=>document.getElementById(id);
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
const SVG='http://www.w3.org/2000/svg';
const board=$('sb-board'),grid=$('sb-grid'),wires=$('sb-wires'),agentsEl=$('sb-agents'),sinksEl=$('sb-sinks'),sourcesEl=$('sb-sources');
const SAFE=/^[\w.:@+-]+$/;
const CHANNELS={mic:'M',tts:'T',narrate:'N'};
/** A gesture that addresses more agents than this is held until Send is pressed. */
const CONFIRM_OVER=8;
let data=null,source=null,visible=false,closed=false,busy=false,pendingData=null;
let selected=new Set(),anchor=null,filter='',more={sink:false,source:false},exclusive=true;
let hover=null,drag=null,frame=0,agentPoints=new Map(),noteTimer=0,undo=null,held=null;
/** The speech panel while it is open: what is to change (a key absent: kept), and Apply pressed once. */
let speech=null;
/** The defaults while they are open: the row whose editor or names show, and Bring back pressed once. */
let defs=null;
/**
 * What was last drawn, so a board that changes one agent's dot redraws that row alone, and
 * one that changes nothing shown draws nothing (Harry's e-ink Palma, where each change of
 * the page costs a panel update: harbour-palma, 13 Dec 2026). Each row and port column is
 * kept by its signature, the wires by their paths.
 */
let shownBoard='',rowCache=new Map(),rowOrder='',columnSigs={},wiresSig='';
// Times that move on every read and that nothing here shows.
const quiet=(key,value)=>key==='observed_at'||key==='observed_ms'||key==='active_at_ms'?undefined:value;
const signature=value=>JSON.stringify(value,quiet);

// ---- data ----------------------------------------------------------------
const live=()=>data?data.agents.filter(a=>!a.gone):[];
const byKey=key=>data?.agents.find(a=>a.key===key);
const shownAgents=()=>{const q=filter.trim().toLowerCase();return(data?.agents||[]).filter(a=>!q||(a.title+' '+a.host+' #'+a.slot).toLowerCase().includes(q))};
const portName=id=>id?id.slice(id.lastIndexOf('/')+1):'';
const aliasOf=port=>(port.roles.find(r=>r.startsWith('call:'))||'').slice(5);
function apply(next){
  if(drag){pendingData=next;return}
  data=next;pendingData=null;
  for(const key of [...selected])if(!byKey(key)||byKey(key).gone)selected.delete(key);
  // A board that says nothing new (only its read times moved) draws nothing.
  const said=signature(next);
  if(said===shownBoard)return;
  shownBoard=said;
  render();
}
function open(){
  if(source||closed||!visible||document.hidden)return;
  source=new EventSource('/api/switchboard/events');
  source.addEventListener('board',e=>{try{apply(JSON.parse(e.data))}catch{}status()});
  source.onopen=status;source.onerror=status;
}
function shut(){source?.close();source=null}
async function post(path,body){
  const r=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-ag-dash':'1'},body:JSON.stringify(body)});
  const value=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(value.error||('HTTP '+r.status));
  return value;
}
function note(text,cls=''){
  const n=$('sb-note');n.textContent=text;n.className=cls;n.title=text;clearTimeout(noteTimer);
  if(cls==='ok'||cls==='bad')n.prepend(ag.icon(cls==='ok'?'check':'close'));
  $('sb-undo').hidden=!undo||cls===''||cls==='ask';$('sb-confirm').hidden=!held;
  if(cls==='ok')noteTimer=setTimeout(()=>{if(n.textContent===text){n.textContent='';n.title='';undo=null;$('sb-undo').hidden=true}},20000);
}
function report(text,result){
  const failed=(result.receipts||[]).filter(r=>!r.ok);
  if(!failed.length){note(`${text} · ${result.sent} sent`,'ok');return}
  const first=failed[0],why=first.error||first.notices?.[0]||'refused';
  note(`${text} · ${failed.length} of ${result.receipts.length} failed · ${byKey(first.agent)?.title||first.agent}: ${why}`,'bad');
}
/** What puts these agents' speech back as the board shows it now: their sinks, then off for the silent. */
function inverse(commands){
  const back=[],group=(command,args,key)=>{let g=back.find(b=>b.command===command&&b.args===args);if(!g)back.push(g={agents:[],command,args});if(!g.agents.includes(key))g.agents.push(key)};
  for(const c of commands){
    for(const key of c.agents){
      const agent=byKey(key);if(!agent)continue;
      if(c.command==='tts'||c.command==='narrate'){
        const was=agent[c.command];
        if(c.args.startsWith('sink=')&&was.port&&SAFE.test(portName(was.port)))group(c.command,'sink='+portName(was.port),key);
        else if(c.args==='off'&&was.on)group(c.command,'on',key);
        if((c.args==='on'||c.args.startsWith('sink='))&&!was.on)group(c.command,'~off',key);
        if(/^(focus|solo) (on|off)$/.test(c.args)){const[mode,to]=c.args.split(' ');if(agent[mode]!==(to==='on'))group(c.command,mode+' '+(agent[mode]?'on':'off'),key)}
      }else if(!agent.call&&!/^(hangup|off|mute|unmute|talk|send|cancel)$/.test(c.args))group(c.command,c.command==='call'?'hangup':'off',key);
      else if(c.args==='mute'||c.args==='unmute'){if(agent.call&&agent.call.muted!==(c.args==='mute'))group(c.command,agent.call.muted?'mute':'unmute',key)}
    }
  }
  // Sinks first, then off.
  return[...back.filter(b=>b.args!=='~off'),...back.filter(b=>b.args==='~off').map(b=>({...b,args:'off'}))];
}
/** Run commands in order; each is {agents, command, args, exclusive?, source?}. */
async function run(commands,undoing=false,confirmed=false){
  commands=commands.filter(c=>c.agents.length);
  if(!commands.length||busy)return;
  const most=Math.max(...commands.map(c=>c.agents.length));
  held=null;
  if(most>CONFIRM_OVER&&!confirmed){
    held={commands,undoing};
    note(`${commands.map(c=>`/${c.command}${c.args?' '+c.args:''}`).join(', ')} for ${most} agents?`,'ask');
    return;
  }
  const back=undoing?[]:inverse(commands);undo=null;
  busy=true;board.setAttribute('aria-busy','true');
  try{
    for(const c of commands){
      const text=`/${c.command}${c.args?' '+c.args:''}`;
      note(`${text} · ${c.agents.length===1?(byKey(c.agents[0])?.title||c.agents[0]):c.agents.length+' agents'}…`);
      const result=await post('/api/switchboard/send',c);
      if(result.board)apply(result.board);
      if(back.length)undo=back;
      report(text,result);
      if(result.failed)break;
    }
  }catch(e){note(e.message,'bad')}
  finally{busy=false;board.removeAttribute('aria-busy');if(pendingData&&!drag)apply(pendingData)}
}
async function act(path,body,label){
  if(busy)return;busy=true;board.setAttribute('aria-busy','true');note(label+'…');
  try{const result=await post(path,body);if(result.board)apply(result.board);if(result.receipts)report(label,result);else note(label,'ok')}
  catch(e){note(e.message,'bad')}
  finally{busy=false;board.removeAttribute('aria-busy');if(pendingData&&!drag)apply(pendingData)}
}

// ---- commands a gesture comes to ------------------------------------------
const liveKeys=keys=>keys.filter(k=>{const a=byKey(k);return a&&!a.gone});
function routeTo(keys,channels,port){
  if(!SAFE.test(port.name)){note(`${port.name}: not a name a command can carry`,'bad');return}
  run(channels.map(ch=>({agents:liveKeys(keys),command:ch,args:'sink='+port.name})));
}
const switchTo=(keys,channels,on)=>run(channels.map(ch=>({agents:liveKeys(keys),command:ch,args:on?'on':'off'})));
function hangUp(keys){
  const kinds={call:[],stt:[],ptt:[]};
  for(const k of liveKeys(keys)){const c=byKey(k).call;if(c)(kinds[c.kind]||kinds.call).push(k)}
  run([{agents:kinds.call,command:'call',args:'hangup'},{agents:kinds.stt,command:'stt',args:'off'},{agents:kinds.ptt,command:'ptt',args:'off'}]);
}
function plugIn(keys,port){
  const alias=aliasOf(port);
  if(!alias&&!SAFE.test(port.name)){note(`${port.name}: not a name a command can carry`,'bad');return}
  keys=liveKeys(keys);if(exclusive)keys=keys.slice(0,1);
  run([{agents:keys,command:$('sb-mode').value,args:alias||('source='+port.name),exclusive,source:port.id}]);
}
const micPort=()=>data?.sources.find(p=>p.id===$('sb-mic').value)||data?.sources.find(p=>p.pinned)||data?.sources[0];
const voiceVerb=(keys,verb)=>{
  const kinds={call:[],stt:[],ptt:[]};
  for(const k of liveKeys(keys)){const c=byKey(k).call;if(c)(kinds[c.kind]||kinds.call).push(k)}
  run(Object.entries(kinds).map(([command,agents])=>({agents,command,args:verb})));
};

// ---- rendering -----------------------------------------------------------
function status(){
  const s=$('sb-status');
  if(!data){ag.put(s,source?.readyState===1?'Reading the fleet…':'Connecting…');if(s.className)s.className='';return}
  const bits=[`${live().length} agents`,`${data.routed} routed`,data.calls?`${data.calls} on a call`:null];
  const down=data.servers.filter(x=>x.state!=='ok');
  for(const x of down)bits.push(`${x.server} ${x.state==='unread'?'not read':'unreachable'}`);
  const off=data.nodes.filter(n=>n.state==='offline').length,bad=data.nodes.filter(n=>n.state==='error');
  if(off)bits.push(`${off} offline`);
  for(const n of bad)bits.push(`${n.host}: ${n.error}`);
  if(source&&source.readyState!==1)bits.push('reconnecting…');
  // Written only where it differs: each board calls this.
  ag.put(s,bits.filter(Boolean).join(' · '));
  const cls=down.length||bad.length?'bad':'';if(s.className!==cls)s.className=cls;
  const title=data.nodes.filter(n=>n.state!=='none').map(n=>`${n.host}: ${n.state}${n.error?' · '+n.error:''} · ${n.sessions} live`).join('\n');if(s.title!==title)s.title=title;
}
function portRow(port,kind){
  const row=el('div','sbp'+(port.pinned?'':' unused'));
  row.dataset.port=port.id;row.dataset.kind=kind;row.dataset.state=port.state;
  row.append(el('span','pn',port.name));
  const count=el('span','pc');
  if(port.routes)count.append(String(port.routes));
  if(port.live){if(port.routes)count.append(' · ');count.append(el('b','',port.live+' live'))}
  row.append(count);
  const roles=port.roles.map(r=>r.startsWith('call:')?r.slice(5):r).join(' ');
  const sub=[roles,port.state==='running'||port.state==='idle'?'':port.state,port.others.length?'+ '+port.others.join(', '):''].filter(Boolean).join(' · ');
  if(sub)row.append(el('span','pr',sub));
  row.title=[port.id,port.description,port.state,port.others.length?'also: '+port.others.join(', '):''].filter(Boolean).join('\n');
  return row;
}
function column(root,title,ports,kind,offLabel){
  const sig=signature([ports,more[kind],data.servers.length===1?data.servers[0].server:'']);
  if(columnSigs[kind]===sig&&root.childElementCount)return;
  columnSigs[kind]=sig;
  const pinned=ports.filter(p=>p.pinned),rest=ports.filter(p=>!p.pinned);
  const head=el('h5','',title);head.append(el('span','',data.servers.length===1?data.servers[0].server:''));
  const off=el('div','sbp off',offLabel);off.dataset.off=kind;
  root.replaceChildren(head,...pinned.map(p=>portRow(p,kind)),off);
  if(rest.length){
    const toggle=el('button','sbmore',more[kind]?`Hide ${rest.length} unused`:`${rest.length} more`);
    toggle.dataset.more=kind;toggle.onclick=()=>{more[kind]=!more[kind];render()};
    root.append(toggle);
    if(more[kind])root.append(...rest.map(p=>portRow(p,kind)));
  }
}
function jack(agent,ch){
  const b=el('button','jack',CHANNELS[ch]);b.type='button';b.dataset.jack=ch;
  if(agent.gone){b.disabled=true;return b}
  if(ch==='mic'){
    const c=agent.call;
    if(c){b.classList.add('on');if(c.live||c.talking||c.phase==='on-air')b.classList.add('live');if(c.muted)b.classList.add('muted')}
    b.title=c?`${c.kind} · ${c.phase}${c.muted?' · muted':''} · ${portName(c.source)||'default microphone'}${c.error?' · '+c.error:''}\nClick to hang up`:'Click to plug the microphone in; drag to a microphone';
    b.setAttribute('aria-label',c?`${agent.title}: hang up`:`${agent.title}: start voice input`);
    return b;
  }
  const c=agent[ch],name=ch==='tts'?'/tts':'/narrate';
  if(c.on)b.classList.add('on');if(c.basis==='assumed')b.classList.add('assumed');if(c.live)b.classList.add('live');if(c.muted)b.classList.add('muted');
  b.title=`${name} ${c.on?'on → '+(portName(c.port)||'?'):'off'} · ${c.basis}${c.live?' · speaking':''}${c.muted?' · muted in the mixer':''}\nClick to switch ${c.on?'off':'on'}; drag to a sink`;
  b.setAttribute('aria-label',`${agent.title}: ${name} ${c.on?'on':'off'}`);b.setAttribute('aria-pressed',String(c.on));
  return b;
}
function agentRow(agent){
  const row=el('div','sba'+(agent.gone?' gone':'')+(agent.fresh?' fresh':'')+(agent.working?' working':''));
  row.dataset.key=agent.key;row.setAttribute('role','option');row.setAttribute('aria-selected',String(selected.has(agent.key)));
  const name=el('span','nm');name.append(el('b','',agent.title),el('small','',agent.host+(agent.gone?' · gone':agent.settings_pending?' · unchecked':'')));
  name.title=[agent.key,agent.cwd,agent.profile].filter(Boolean).join('\n');
  const phase=el('span','ph');
  if(agent.call){
    const c=agent.call;phase.append(el('span','pt',c.kind+' '+c.phase));
    if(c.mode==='ptt'){const t=el('button','','talk');t.dataset.verb='talk';t.setAttribute('aria-pressed',String(c.talking));t.title=c.talking?'Send':'Start recording';phase.append(t)}
    const m=el('button','',c.muted?'unmute':'mute');m.dataset.verb=c.muted?'unmute':'mute';m.setAttribute('aria-pressed',String(c.muted));phase.append(m);
  }
  const own=speechSummary(agent.speech);
  if(own.length){const sp=el('span','sp',own.join(' · '));sp.title=speechDetail(agent.speech);phase.prepend(sp)}
  row.append(jack(agent,'mic'),el('span','slot',String(agent.slot)),name,phase,jack(agent,'tts'),jack(agent,'narrate'));
  return row;
}
/** A voice by its given name: en-GB-SoniaNeural and en-US-Ava:DragonHDLatestNeural are Sonia and Ava. */
const voiceLabel=voice=>{
  const name=voice.split(':')[0],m=/^[A-Za-z]{2,3}-[A-Za-z]{2,4}-(.+)$/.exec(name);
  return(m?m[1]:name).replace(/(MultilingualNeural|Neural|Multilingual)$/,'')||voice;
};
/** What agent-utils does where nothing is set, under the fleet's defaults (this machine's Pi settings). */
const BUILTIN={tts:{choices:true,rewrite:'off',priority:'p3'},narrate:{phases:'before',reasoning_summaries:true}};
const speechDefault=(group,key)=>data?.speech_defaults?.[group]?.[key]??BUILTIN[group][key];
/** What is a session's own, in a few words. Its saved settings carry its node's defaults: what equals the fleet's is not said. */
function speechSummary(sp){
  if(!sp)return[];
  const own=(group,key)=>{const value=sp[group]?.[key];return value===undefined||value===speechDefault(group,key)?undefined:value};
  const part=group=>{
    const out=[],voice=own(group,'voice'),speed=own(group,'speed'),style=own(group,'style');
    if(voice)out.push(voiceLabel(voice));
    if(group==='narrate'&&own(group,'phases'))out.push(own(group,'phases'));
    if(speed)out.push(speed+'×');
    if(style)out.push(style);
    if(own(group,'prefix')||own(group,'suffix'))out.push(own(group,'prefix')?'prefix':'suffix');
    return out;
  };
  const out=part('tts'),nar=part('narrate'),choices=own('tts','choices'),summaries=own('narrate','reasoning_summaries'),rewrite=own('tts','rewrite');
  if(choices!==undefined)out.push('choices '+(choices?'on':'off'));
  if(rewrite)out.push('rewrite '+rewrite);
  const priority=own('tts','priority');
  if(priority)out.push('priority '+priority.toUpperCase());
  if(summaries!==undefined)nar.push(summaries?'summaries':'no summaries');
  if(nar.length)out.push('narrate '+nar.join(' '));
  return out;
}
const speechDetail=sp=>['tts','narrate'].flatMap(g=>Object.entries(sp[g]||{}).map(([k,v])=>`/${g} ${k.replace('_',' ')}: ${typeof v==='boolean'?(v?'on':'off'):v}`)).join('\n');
function options(select,label,entries){
  select.replaceChildren(new Option(label,''),...entries.map(([text,value])=>new Option(text,value)));select.value='';
}
function render(){
  if(!data)return;
  column(sinksEl,'Sinks',data.sinks,'sink','Off');
  column(sourcesEl,'Microphones',data.sources,'source','Hang up');
  const shown=shownAgents();
  agentRows(shown);
  // The microphone a mic button plugs in: aliases first.
  const mic=$('sb-mic'),was=mic.value;
  if(document.activeElement!==mic){
    mic.replaceChildren(...data.sources.filter(p=>p.pinned||more.source).map(p=>new Option(aliasOf(p)||p.name,p.id)));
    if([...mic.options].some(o=>o.value===was))mic.value=was;
  }
  const assumed=live().filter(a=>a.tts.basis==='assumed'||a.narrate.basis==='assumed').length;
  ag.put($('sb-probe'),assumed?`Probe ${assumed}`:'Probe');if($('sb-probe').disabled!==!assumed)$('sb-probe').disabled=!assumed;
  selection();status();measure();draw();if(defs)defsRender();
}
/**
 * The agents' rows: a row whose agent says the same as when it was drawn stays as it is,
 * a changed one is replaced where it stands, and only a change of membership or order
 * lays the list out again.
 */
function agentRows(shown){
  const count=shown.length===data.agents.length?String(shown.length):`${shown.length} of ${data.agents.length}`;
  const order=shown.map(a=>a.key).join('\n')+'\n'+(shown.length?'':data.agents.length?'none match':'none');
  const next=new Map();
  const rows=shown.map(agent=>{
    const sig=signature(agent),had=rowCache.get(agent.key);
    const row=had&&had.sig===sig?had.row:agentRow(agent);
    next.set(agent.key,{sig,row});
    return row;
  });
  let head=agentsEl.querySelector(':scope > h5');
  if(order===rowOrder&&head){
    ag.put(head.querySelector('span'),count);
    for(const agent of shown){
      const was=rowCache.get(agent.key)?.row,now=next.get(agent.key).row;
      if(was&&was!==now&&was.parentNode===agentsEl)was.replaceWith(now);
    }
  }else{
    head=el('h5','','Agents');head.append(el('span','',count));
    agentsEl.replaceChildren(head,...rows);
    if(!shown.length)agentsEl.append(el('div','empty',data.agents.length?'No agent matches':'No live agents'));
  }
  rowCache=next;rowOrder=order;
}
function selection(){
  const n=selected.size,bar=$('sb-selection');
  bar.classList.toggle('idle',!n);
  for(const row of agentsEl.querySelectorAll('.sba')){const is=String(selected.has(row.dataset.key));if(row.getAttribute('aria-selected')!==is)row.setAttribute('aria-selected',is)}
  if(speech){if(n&&data)speechUpdate();else speechClose()}
  if(!n||!data)return;
  $('sb-count').textContent=`${n} selected`;
  // An open menu keeps its entries.
  if(document.activeElement?.tagName==='SELECT'&&bar.contains(document.activeElement))return;
  const sinks=data.sinks.filter(p=>p.pinned||more.sink).map(p=>['→ '+p.name,'sink:'+p.id]);
  options($('sb-do-tts'),'TTS…',[['on','on'],['off','off'],...sinks,['focus on','focus on'],['focus off','focus off'],['solo on','solo on'],['solo off','solo off']]);
  options($('sb-do-narrate'),'Narrate…',[['on','on'],['off','off'],...sinks]);
  options($('sb-do-mic'),'Voice…',[...data.sources.filter(p=>p.pinned||more.source).map(p=>[`${$('sb-mode').value} ← ${aliasOf(p)||p.name}`,'source:'+p.id]),['hang up','hangup'],['mute','mute'],['unmute','unmute']]);
}

// ---- how the selection speaks ------------------------------------------------
const speechEl=$('sb-speech');
const NAME=/^[A-Za-z0-9._:()-]{1,120}$/;
const CHECK={
  name:v=>NAME.test(v),
  speed:v=>/^\d*\.?\d+$/.test(v)&&+v>=.25&&+v<=4,
  // A session would read $NAME from its own environment and say it aloud.
  affix:v=>[...v].length<=120&&!/[\u0000-\u001f\u007f$]/.test(v),
};
/** What the selected agents have now for a setting: its text, 'mixed', or '' when it cannot be told.
 * One that saved nothing follows the fleet's defaults; its voice is the pool's. */
function speechNow(group,key){
  const values=new Set(liveKeys([...selected]).map(k=>byKey(k).speech?.[group]?.[key]??(key==='voice'?byKey(k).voice:speechDefault(group,key))));
  if(values.size>1)return'mixed';
  const[value]=values;
  return value===undefined?'':typeof value==='boolean'?(value?'on':'off'):String(value);
}
function speechField(group,key,label){
  const f=el('div','sf'),head=el('span','label',label),now=el('span');
  head.append(now);f.append(head);f.dataset.group=group;f.dataset.key=key;f.now=now;
  return f;
}
function speechInput(group,key,label,kind,placeholder,list){
  const f=speechField(group,key,label),input=el('input');
  input.type='text';input.placeholder=placeholder;input.setAttribute('aria-label',`${group==='tts'?'TTS':'Narrate'} ${label.toLowerCase()}`);
  if(kind==='speed')input.inputMode='decimal';
  if(list)input.setAttribute('list',list);
  f.kind=kind;f.input=input;
  input.oninput=()=>{
    // A prefix's spaces are part of it; a name's are not.
    const value=kind==='affix'?input.value:input.value.trim();
    if(value)speech.edit[group][key]=value;else delete speech.edit[group][key];
    speech.armed=false;speechUpdate();
  };
  if(kind!=='affix'){f.append(input);return f}
  // None: only where one of them has something to drop.
  const line=el('div','line'),none=el('button');
  none.type='button';none.append(ag.icon('close'));none.title=`No ${label.toLowerCase()}`;none.setAttribute('aria-label',`No ${label.toLowerCase()}`);
  none.onclick=()=>{
    if(speech.edit[group][key]==='')delete speech.edit[group][key];else speech.edit[group][key]='';
    input.value='';speech.armed=false;speechUpdate();
  };
  f.none=none;line.append(input,none);f.append(line);
  return f;
}
function speechSeg(group,key,label,choices){
  // More than three: they wrap, each its own width (profile names are long).
  const f=speechField(group,key,label),seg=el('div',choices.length>3?'seg wrap':'seg');
  for(const[text,value,title]of choices){
    const b=el('button','',text);b.type='button';b.dataset.value=String(value);if(title)b.title=title;
    b.onclick=()=>{if(speech.edit[group][key]===value)delete speech.edit[group][key];else speech.edit[group][key]=value;speech.armed=false;speechUpdate()};
    seg.append(b);
  }
  f.seg=seg;f.append(seg);
  return f;
}
function speechOpen(){
  if(!selected.size||!data)return;
  defsClose();
  speech={edit:{tts:{},narrate:{}},armed:false};
  const seen=key=>[...new Set(data.agents.flatMap(a=>[a.speech?.tts?.[key],a.speech?.narrate?.[key]]).filter(Boolean))];
  const list=(id,values)=>{const d=el('datalist');d.id=id;d.append(...[...new Set(values)].map(v=>new Option(v)));return d};
  const column=(cls,title,fields)=>{const c=el('div',cls),h=el('h6');h.append(el('i'),title);c.append(h,...fields);return c};
  const two=(a,b)=>{const d=el('div','two');d.append(a,b);return d};
  const apply=el('div','se-apply'),line=el('div','line'),what=el('span','what'),go=el('button','primary'),cancel=el('button','ghost','Cancel');
  go.type='submit';cancel.type='button';cancel.onclick=speechClose;line.append(what,go,cancel);apply.append(line);
  speechEl.replaceChildren(
    column('tts','TTS',[
      speechInput('tts','voice','Voice','name','Voice name','sb-voices'),
      two(speechInput('tts','speed','Speed','speed','1'),speechInput('tts','style','Style','name','auto','sb-styles')),
      two(speechInput('tts','prefix','Prefix','affix','Said before'),speechInput('tts','suffix','Suffix','affix','Said after')),
      speechSeg('tts','choices','Questions',[['Spoken',true],['Silent',false]]),
      speechSeg('tts','priority','Priority threshold',[
        ['P0','p0','Urgent alerts and direct requests only'],
        ['P1','p1','Also final answers, decisions and useful changes'],
        ['P2','p2','Also intermediate results, findings and plan changes'],
        ['P3 · All','p3','All messages, including routine checks and status updates'],
        ['Default','default','Follow settings'],
      ]),
      // Each line through a profile's pipe before it is spoken (/tts and /narrate): Pi's settings name them.
      speechSeg('tts','rewrite','Rewrite',(data.rewrite_profiles?.length?data.rewrite_profiles:[{name:'off'},{name:'tts-friendly'}]).map(p=>[p.name,p.name,p.description||''])),
    ]),
    column('nar','Narrate',[
      speechSeg('narrate','phases','Tool batches',[['before','before'],['after','after'],['both','both']]),
      two(speechInput('narrate','speed','Speed','speed','as TTS'),speechInput('narrate','style','Style','name','as TTS','sb-styles')),
      two(speechInput('narrate','prefix','Prefix','affix','Said before'),speechInput('narrate','suffix','Suffix','affix','Said after')),
      speechSeg('narrate','reasoning_summaries','Reasoning summaries',[['Preferred',true],['Off',false]]),
    ]),
    apply,list('sb-voices',[...(data.voices||[]),...seen('voice')]),list('sb-styles',['auto','none',...seen('style')]));
  speechEl.go=go;speechEl.what=what;
  speechEl.hidden=false;$('sb-do-speech').setAttribute('aria-expanded','true');
  speechUpdate();
  // A keyboard for it; on a phone the sheet is read first.
  if(matchMedia('(pointer:fine)').matches)speechEl.querySelector('input').focus({preventScroll:true});
}
function speechClose(){
  if(!speech)return;
  speech=null;speechEl.hidden=true;speechEl.replaceChildren();$('sb-do-speech').setAttribute('aria-expanded','false');
}
/** The change as the dash takes it; null while a field cannot be sent. */
function speechChange(){
  const out={tts:{},narrate:{}};let ok=true;
  for(const f of speechEl.querySelectorAll('.sf')){
    const{group,key}=f.dataset,value=speech.edit[group][key];
    const bad=f.input&&value!==undefined&&value!==''&&!CHECK[f.kind](value);
    f.input?.classList.toggle('bad',!!bad);
    if(bad)ok=false;else if(value!==undefined)out[group][key]=f.kind==='speed'?+value:value;
  }
  return ok?out:null;
}
function speechUpdate(){
  const keys=liveKeys([...selected]),n=keys.length;
  for(const f of speechEl.querySelectorAll('.sf')){
    const{group,key}=f.dataset,now=speechNow(group,key),value=speech.edit[group][key];
    f.now.textContent=key==='voice'&&now&&now!=='mixed'?voiceLabel(now):now;f.now.title=now;
    if(f.input){
      f.input.classList.toggle('next',value!==undefined);
      if(f.none){f.none.hidden=!now&&value!=='';f.none.setAttribute('aria-pressed',String(value===''));if(value==='')f.input.placeholder='None';else f.input.placeholder=key==='prefix'?'Said before':'Said after'}
    }
    for(const b of f.seg?.children||[]){
      const mine=b.dataset.value;
      b.setAttribute('aria-pressed',String(value!==undefined&&String(value)===mine));
      b.classList.toggle('cur',value===undefined&&(mine===now||(mine==='true'&&now==='on')||(mine==='false'&&now==='off')));
    }
  }
  const change=speechChange(),parts=change?[...Object.keys(change.tts),...Object.keys(change.narrate).map(k=>'narrate '+k.replace('_',' '))]:[];
  speechEl.what.textContent=parts.join(' · ');
  speechEl.go.disabled=busy||!n||!parts.length;
  speechEl.go.textContent=speech.armed?`Confirm: ${n} agents`:`Apply to ${n===1?(byKey(keys[0])?.title||'1 agent'):n+' agents'}`;
}
speechEl.onsubmit=async e=>{
  e.preventDefault();
  const change=speech&&speechChange(),keys=liveKeys([...selected]);
  if(!change||!keys.length||busy)return;
  if(keys.length>CONFIRM_OVER&&!speech.armed){speech.armed=true;speechUpdate();return}
  // What was refused stays in the panel, to correct and apply again.
  busy=true;undo=null;board.setAttribute('aria-busy','true');note('Speech…');speechUpdate();
  try{
    const result=await post('/api/switchboard/set',{agents:keys,...change});
    if(result.board)apply(result.board);
    report('Speech',result);
    if(!result.failed)speechClose();
  }catch(error){note(error.message,'bad')}
  finally{busy=false;board.removeAttribute('aria-busy');if(pendingData&&!drag)apply(pendingData);if(speech){speech.armed=false;speechUpdate()}}
};
speechEl.addEventListener('keydown',e=>{if(e.key==='Escape'){e.stopPropagation();speechClose();$('sb-do-speech').focus()}});
$('sb-do-speech').onclick=()=>speech?speechClose():speechOpen();

// ---- the defaults, and who follows them ----------------------------------------
const defsEl=$('sb-defs');
/** The choices a default has, where it has only some; else a name typed, a speed, or a text. */
const DEF_CHOICES={
  'tts priority':()=>['p0','p1','p2','p3'],
  'tts rewrite':()=>(data.rewrite_profiles||[]).map(p=>p.name),
  'tts choices':()=>['on','off'],
  'narrate phases':()=>['before','after','both'],
  'narrate reasoning':()=>['on','off'],
};
const defField=name=>{const[group,key]=name.split(' ');return[group,key==='reasoning'?'reasoning_summaries':key]};
const defOwn=(agent,name)=>{
  const[group,key]=defField(name),value=key==='sink'?agent.own_sinks?.[group]:agent.speech?.[group]?.[key];
  return value===undefined||typeof value!=='boolean'?(value===undefined?undefined:String(value)):value?'on':'off';
};
/** The voice default where each agent has a voice of its own. */
const OWN_VOICE='own',ownVoices=(name,value)=>name==='tts voice'&&value===OWN_VOICE;
/** How a value is written: a priority in capitals, a voice by its name, spaces that would not show in quotes. */
const defText=(name,value)=>{
  if(value===undefined)return'not set';
  const[,key]=name.split(' ');
  if(key==='priority')return value.toUpperCase();
  if(ownVoices(name,value))return`one of ${data.voices?.length||'several'}`;
  if(key==='voice')return voiceLabel(value);
  if(key==='speed')return value+'×';
  if(key==='sink'&&value==='tts')return'where TTS does';
  return value.trim()===value?value:`“${value}”`;
};
/** A default's value as the dash takes it. */
function defBody(name,value){
  const[group,key]=defField(name);
  if(key==='sink')return{sinks:{[group]:value}};
  return{[group]:{[key]:key==='speed'?+value:key==='choices'||key==='reasoning_summaries'?value==='on':value}};
}
function defsOpen(){
  if(!data)return;
  speechClose();
  defs={edit:'',who:'',armed:'',text:''};defsEl.hidden=false;$('sb-defaults').setAttribute('aria-expanded','true');
  defsRender();
}
function defsClose(){if(!defs)return;defs=null;defsEl.hidden=true;defsEl.replaceChildren();$('sb-defaults').setAttribute('aria-expanded','false')}
function defsRender(){
  // What is being typed stays as it is.
  if(defsEl.contains(document.activeElement)&&document.activeElement.matches('input'))return;
  const at=defsEl.scrollTop,focus=document.activeElement?.dataset?.act,rows=data.defaults||[];
  const head=el('div','df head'),shut=el('button','icon ghost');
  for(const t of['Setting','Default','Follow it','Their own'])head.append(el('span','',t));
  shut.type='button';shut.dataset.act='close';shut.append(ag.icon('close'));shut.setAttribute('aria-label','Close the defaults');shut.onclick=defsClose;head.append(shut);
  const out=[head];
  for(const row of rows){
    const name=row.setting,own=row.copies+row.differ,line=el('div','df');
    const said=defText(name,row.value),value=el('button','val'+(row.value===undefined?' unset':''),said);
    value.type='button';value.dataset.act='edit '+name;value.title=(ownVoices(name,row.value)?'Each agent has a voice of its own':row.value??'Pi’s settings say nothing')+'\nClick to change it for every agent that follows';
    value.setAttribute('aria-label',`${row.label}: ${said}. Change the default`);value.setAttribute('aria-expanded',String(defs.edit===name));
    value.onclick=()=>{defs.edit=defs.edit===name?'':name;defs.who='';defs.armed='';defsRender();defsEl.querySelector('.dx input')?.focus()};
    const follow=el('span','fo',String(row.follow));follow.append(el('i','',' follow'));
    line.append(el('span','',row.label),value,follow);
    if(own){
      const who=el('button','ow');who.type='button';who.dataset.act='who '+name;
      if(row.differ)who.append(el('b','',`${row.differ} differ${row.differ===1?'s':''}`));
      if(row.copies)who.append((row.differ?' · ':'')+`${row.copies} ${row.copies===1?'copy':'copies'}`);
      who.title='Who, and what they keep';who.setAttribute('aria-expanded',String(defs.who===name));
      who.onclick=()=>{defs.who=defs.who===name?'':name;defs.edit='';defs.armed='';defsRender()};
      const back=el('button','back'+(defs.armed===name?' primary':''),defs.armed===name?`Confirm ${own}`:'Bring back');
      back.type='button';back.dataset.act='back '+name;back.disabled=busy;back.title=`${own} agent${own===1?' lets':'s let'} go of their own and follow${own===1?'s':''} the default`;
      back.onclick=()=>{if(own>CONFIRM_OVER&&defs.armed!==name){defs.armed=name;defsRender();return}defs.armed='';bringBack(row)};
      line.append(who,back);
    }else line.append(el('span','ow','none'),el('span'));
    out.push(line);
    if(defs.edit===name)out.push(defEditor(row));
    if(defs.who===name)out.push(defWho(row));
  }
  const unread=live().filter(a=>a.settings_pending).length,foot=el('p','foot');
  if(defs.text){foot.textContent=defs.text;if(defs.bad)foot.className='foot bad'}
  else{
    foot.append('A copy is today’s default saved as an agent’s own: a changed default passes it by.');
    if(unread)foot.append(` ${unread} not read yet.`);
    if(data.visual_thoughts!==undefined){
      const see=el('button','','See who chose for themselves');see.type='button';see.onclick=()=>{defsClose();window.agSessions?.find('thoughts:on,off')};
      foot.append(` Visual thoughts are ${data.visual_thoughts?'on':'off'} by default. `,see,'.');
    }
  }
  out.push(foot);
  defsEl.replaceChildren(...out);defsEl.scrollTop=at;
  if(focus)[...defsEl.querySelectorAll('[data-act]')].find(b=>b.dataset.act===focus)?.focus({preventScroll:true});
}
function defEditor(row){
  const name=row.setting,[,key]=defField(name),box=el('form','dx'),line=el('div','line');
  const save=value=>changeDefault(row,value);
  if(DEF_CHOICES[name]){
    const seg=el('div','seg wrap');
    for(const value of DEF_CHOICES[name]()){
      const b=el('button','',defText(name,value));b.type='button';b.disabled=busy;b.setAttribute('aria-pressed',String(value===row.value));
      const about=(data.rewrite_profiles||[]).find(p=>name==='tts rewrite'&&p.name===value)?.description;if(about)b.title=about;
      b.onclick=()=>{if(value!==row.value)save(value)};seg.append(b);
    }
    line.append(seg);
  }else{
    const input=el('input'),go=el('button','primary','Save');
    input.type='text';input.value=ownVoices(name,row.value)?'':row.value??'';input.setAttribute('aria-label',row.label);
    const list=key==='voice'?(data.voices||[]):key==='style'?['auto','none']:key==='sink'?[...(name==='narrate sink'?['tts']:[]),...data.sinks.map(p=>p.name)]:[];
    if(list.length){const d=el('datalist');d.id='sb-def-list';d.append(...list.map(v=>new Option(v)));box.append(d);input.setAttribute('list',d.id)}
    const kind=key==='speed'?'speed':key==='prefix'||key==='suffix'?'affix':'name';
    const check=()=>{const v=kind==='affix'?input.value:input.value.trim(),ok=kind==='affix'?CHECK.affix(v):kind==='speed'?CHECK.speed(v):CHECK.name(v)||SAFE.test(v);input.classList.toggle('bad',!ok&&v!=='');go.disabled=busy||!ok||v===(row.value??'');return v};
    input.oninput=check;go.type='submit';line.append(input,go);
    if(key==='voice'&&row.value!==OWN_VOICE){const each=el('button','','One each');each.type='button';each.disabled=busy;each.title='Give each agent a voice of its own';each.onclick=()=>save(OWN_VOICE);line.append(each)}
    box.onsubmit=e=>{e.preventDefault();const v=check();if(!go.disabled){input.blur();save(v)}};
    check();
  }
  box.onsubmit??=e=>e.preventDefault();
  box.append(line,el('p','',`Changes Pi’s settings for the ${row.follow} that follow, and pushes them so every node has it within minutes.`));
  return box;
}
function defWho(row){
  const box=el('div','dx'),list=el('ul','who'),name=row.setting;
  const own=live().filter(a=>!a.settings_pending).map(a=>[a,defOwn(a,name)]).filter(([,v])=>v!==undefined);
  const differ=own.filter(([,v])=>v!==row.value),copies=own.length-differ.length;
  for(const[agent,value]of differ){const li=el('li'),v=el('span','',defText(name,value));v.title=value;li.append(el('b','',agent.title),v);li.title=agent.key;list.append(li)}
  if(differ.length)box.append(list);
  if(copies)box.append(el('p','',`${copies} saved ${defText(name,row.value)} as their own when another speech setting was changed on them.`));
  return box;
}
/** What was done, said in the panel and beside the board's Undo. */
function defsSay(text,cls){if(defs){defs.text=text;defs.bad=cls==='bad'}note(text,cls)}
async function changeDefault(row,value,back=false){
  if(busy)return;busy=true;undo=null;board.setAttribute('aria-busy','true');if(defs){defs.edit='';defs.text='Changing the default…';defs.bad=false;defsRender()}
  const was=row.value;
  try{
    const result=await post('/api/switchboard/default',defBody(row.setting,value)),d=result.default;
    if(was!==undefined&&!back)undo=()=>changeDefault({...row,value},was,true);
    const said=`${row.label}: ${defText(row.setting,value)}`;
    defsSay(d.error?`${said}, on this machine only · ${d.error}`:d.shared?`${said} · pushed to ${d.shared}, every node has it within minutes`:`${said} · on this machine`,d.error?'bad':'ok');
    if(result.board)apply(result.board);
  }catch(e){defsSay(e.message,'bad')}
  finally{busy=false;board.removeAttribute('aria-busy');if(pendingData&&!drag)apply(pendingData);if(defs)defsRender()}
}
async function bringBack(row){
  if(busy)return;busy=true;undo=null;board.setAttribute('aria-busy','true');
  const own=row.copies+row.differ,name=row.setting,[group,key]=defField(name);
  // Undo gives back what differed; a copy of the default is no choice of anyone's.
  const had=new Map();
  for(const a of live()){const v=defOwn(a,name);if(v!==undefined&&v!==row.value)had.set(v,[...(had.get(v)||[]),a.key])}
  if(defs){defs.text=`Bringing ${own} back…`;defs.bad=false;defsRender()}
  try{
    const result=await post('/api/switchboard/follow',{settings:[name],expect:own});
    if(had.size)undo=()=>giveBack(row,[...had].map(([value,agents])=>key==='sink'?{path:'send',body:{agents,command:group,args:'sink='+value}}:{path:'set',body:{agents,...defBody(name,value)}}));
    if(result.board)apply(result.board);
    if(result.failed)report(row.label,result);else note(`${row.label} · ${own} follow the default`,'ok');
    if(defs){defs.text=$('sb-note').textContent;defs.bad=!!result.failed}
  }catch(e){defsSay(e.message,'bad')}
  finally{busy=false;board.removeAttribute('aria-busy');if(pendingData&&!drag)apply(pendingData);if(defs)defsRender()}
}
async function giveBack(row,parts){
  if(busy)return;busy=true;board.setAttribute('aria-busy','true');
  try{for(const{path,body}of parts){const result=await post('/api/switchboard/'+path,body);if(result.board)apply(result.board);report(row.label+' put back',result);if(result.failed)break}if(defs){defs.text='';}}
  catch(e){note(e.message,'bad')}
  finally{busy=false;board.removeAttribute('aria-busy');if(pendingData&&!drag)apply(pendingData);if(defs)defsRender()}
}
$('sb-defaults').onclick=()=>defs?defsClose():defsOpen();
defsEl.addEventListener('keydown',e=>{if(e.key==='Escape'){e.stopPropagation();if(defs.edit||defs.who||defs.armed){defs.edit=defs.who=defs.armed='';document.activeElement.blur();defsRender()}else{defsClose();$('sb-defaults').focus()}}});

// ---- wires ---------------------------------------------------------------
/** Where each agent's jacks are, in the grid's own coordinates (they do not move on scroll). */
function measure(){
  const box=grid.getBoundingClientRect();agentPoints=new Map();
  for(const row of agentsEl.querySelectorAll('.sba')){
    const points={};
    for(const j of row.querySelectorAll('.jack')){const r=j.getBoundingClientRect();points[j.dataset.jack]={x:(j.dataset.jack==='mic'?r.left:r.right)-box.left,y:r.top+r.height/2-box.top}}
    agentPoints.set(row.dataset.key,points);
  }
}
function portPoints(){
  const box=grid.getBoundingClientRect(),points=new Map(),fall={};
  for(const row of grid.querySelectorAll('.sbp[data-port]')){const r=row.getBoundingClientRect();points.set(row.dataset.port,{x:(row.dataset.kind==='sink'?r.left-1:r.right+1)-box.left,y:r.top+r.height/2-box.top})}
  for(const b of grid.querySelectorAll('[data-more]')){const r=b.getBoundingClientRect();fall[b.dataset.more]={x:(b.dataset.more==='sink'?r.left:r.right)-box.left,y:r.top+r.height/2-box.top}}
  return{points,fall};
}
const curve=(a,b)=>{const dx=Math.max(30,Math.abs(b.x-a.x)*.5);return`M${a.x.toFixed(1)} ${a.y.toFixed(1)}C${(a.x+dx).toFixed(1)} ${a.y.toFixed(1)} ${(b.x-dx).toFixed(1)} ${b.y.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`};
function draw(){
  frame=0;if(!data||!visible)return;
  const{points,fall}=portPoints(),paths=[];
  const hotAgents=new Set(selected);if(hover?.agent)hotAgents.add(hover.agent);
  const focus=hotAgents.size>0||!!hover?.port;
  for(const agent of data.agents){
    const at=agentPoints.get(agent.key);if(!at||agent.gone)continue;
    const wire=(cls,from,to,port)=>{
      const hot=hotAgents.has(agent.key)||hover?.port===port;
      const p=document.createElementNS(SVG,'path');p.setAttribute('d',curve(from,to));p.setAttribute('class',cls+(hot?' hot':''));paths.push(p);
    };
    for(const ch of ['tts','narrate']){
      const c=agent[ch];if(!c.on||!c.port||!at[ch])continue;
      const to=points.get(c.port)||fall.sink;if(!to)continue;
      wire(ch+(c.basis==='assumed'?' assumed':'')+(c.live?' live':''),at[ch],to,c.port);
    }
    const c=agent.call;
    if(c?.source&&at.mic){const from=points.get(c.source)||fall.source;if(from)wire('mic'+(c.live||c.talking?' live':''),from,at.mic,c.source)}
  }
  if(drag?.cable){
    const box=grid.getBoundingClientRect(),to={x:drag.x-box.left,y:drag.y-box.top};
    for(const from of drag.cable.from.slice(0,40)){
      const p=document.createElementNS(SVG,'path');
      p.setAttribute('d',from.x<=to.x?curve(from,to):curve(to,from));p.setAttribute('class','temp');paths.push(p);
    }
  }
  wires.classList.toggle('focus',focus);
  // The same wires as last time: leave them be.
  const sig=paths.map(p=>p.getAttribute('class')+' '+p.getAttribute('d')).join('\n');
  if(sig!==wiresSig||wires.childElementCount!==paths.length){wiresSig=sig;wires.replaceChildren(...paths)}
  for(const row of grid.querySelectorAll('.sbp[data-port]'))row.classList.toggle('hot',hover?.port===row.dataset.port);
}
const redraw=()=>{if(!frame)frame=requestAnimationFrame(draw)};

// ---- selection and drags ---------------------------------------------------
const rowsNow=()=>[...agentsEl.querySelectorAll('.sba:not(.gone)')];
function selectRange(fromKey,toKey,base){
  const rows=rowsNow().map(r=>r.dataset.key),a=rows.indexOf(fromKey),b=rows.indexOf(toKey);
  selected=new Set(base);
  if(a<0||b<0){if(b>=0)selected.add(toKey);return}
  for(let i=Math.min(a,b);i<=Math.max(a,b);i++)selected.add(rows[i]);
}
const under=(x,y)=>document.elementFromPoint(x,y);
function cableFrom(keys,channels){
  const from=[];
  for(const k of keys){const at=agentPoints.get(k);if(at)for(const ch of channels)if(at[ch])from.push(at[ch])}
  return{from,keys,channels};
}
function dropTarget(x,y){
  const hit=under(x,y);
  if(!hit||!drag?.cable)return null;
  const cable=drag.cable;
  if(cable.port){const row=hit.closest('.sba:not(.gone)');return row?{row,el:row}:null}
  const want=cable.channels[0]==='mic'?'source':'sink';
  const port=hit.closest(`.sbp[data-port][data-kind=${want}]`);if(port)return{port:port.dataset.port,el:port};
  const off=hit.closest(`[data-off=${want}]`);return off?{off:true,el:off}:null;
}
function begin(e){
  if(e.button!==0||busy||!data)return;
  unhold();
  const t=e.target;
  if(t.closest('[data-verb],[data-more],h5'))return;
  const jackEl=t.closest('.jack'),row=t.closest('.sba'),port=t.closest('.sbp[data-port]');
  if(jackEl?.disabled)return;
  drag={x0:e.clientX,y0:e.clientY,x:e.clientX,y:e.clientY,moved:false,id:e.pointerId,
    kind:jackEl?'jack':row?'row':port?'port':'bg',jack:jackEl?.dataset.jack,key:row?.dataset.key,gone:row?.classList.contains('gone'),
    port:port?.dataset.port,portKind:port?.dataset.kind,add:e.metaKey||e.ctrlKey,shift:e.shiftKey,base:new Set(e.metaKey||e.ctrlKey?selected:[])};
  board.setPointerCapture(e.pointerId);
  if(e.pointerType==='mouse')e.preventDefault();
}
function move(e){
  if(!drag||e.pointerId!==drag.id)return;
  drag.x=e.clientX;drag.y=e.clientY;
  if(!drag.moved){if(Math.hypot(drag.x-drag.x0,drag.y-drag.y0)<6)return;drag.moved=true;board.classList.add('dragging')}
  const edge=board.getBoundingClientRect();
  if(drag.y<edge.top+36)board.scrollTop-=14;else if(drag.y>edge.bottom-36)board.scrollTop+=14;
  if(drag.kind==='jack'&&!drag.cable&&!drag.gone){
    const keys=selected.has(drag.key)?[...selected]:[drag.key];
    drag.cable=cableFrom(liveKeys(keys),[drag.jack]);
  }else if(drag.kind==='port'&&!drag.cable){
    const at=portPoints().points.get(drag.port);
    drag.cable={from:at?[at]:[],port:drag.port,portKind:drag.portKind};
  }else if(drag.kind==='row'&&!drag.gone){
    const col=agentsEl.getBoundingClientRect();
    if(drag.x>col.right+8||drag.x<col.left-8){
      // Off the agents: the selection goes on a cable, speech to the right, microphone to the left.
      if(!selected.size)selected.add(drag.key);
      const channels=drag.x>col.right?['tts','narrate']:['mic'];
      if(!drag.cable||drag.cable.channels[0]!==channels[0])drag.cable=cableFrom([...selected],channels);
    }else{
      drag.cable=null;
      const over=under(drag.x,drag.y)?.closest('.sba:not(.gone)');
      if(over){selectRange(drag.key,over.dataset.key,drag.base);selection()}
    }
  }
  for(const node of grid.querySelectorAll('.drop'))node.classList.remove('drop');
  dropTarget(drag.x,drag.y)?.el.classList.add('drop');
  redraw();
}
function end(e){
  if(!drag||e.pointerId!==drag.id)return;
  const d=drag,target=d.moved?dropTarget(e.clientX,e.clientY):null;
  drag=null;board.classList.remove('dragging');
  try{board.releasePointerCapture(e.pointerId)}catch{}
  for(const node of grid.querySelectorAll('.drop'))node.classList.remove('drop');
  if(e.type==='pointercancel'){finish();return}
  if(!d.moved)click(d,e);
  else if(d.cable&&target){
    const c=d.cable;
    if(c.port){
      // A port dragged onto an agent: that agent (or the selection it is in).
      const key=target.row.dataset.key,keys=selected.has(key)?[...selected]:[key];
      const port=(c.portKind==='sink'?data.sinks:data.sources).find(p=>p.id===c.port);
      if(port)c.portKind==='sink'?routeTo(keys,['tts','narrate'],port):plugIn(selected.has(key)?[key,...keys.filter(k=>k!==key)]:keys,port);
    }else if(c.channels[0]==='mic'){
      if(target.off)hangUp(c.keys);
      else{const port=data.sources.find(p=>p.id===target.port);if(port)plugIn(c.keys,port)}
    }else if(target.off)switchTo(c.keys,c.channels,false);
    else{const port=data.sinks.find(p=>p.id===target.port);if(port)routeTo(c.keys,c.channels,port)}
  }
  finish();
}
// After a gesture: the board held back meanwhile, and the selection and wires as they are now
// (a board that says nothing new draws nothing, so the gesture's own cable goes here).
function finish(){if(pendingData&&!busy)apply(pendingData);selection();redraw()}
function click(d,e){
  if(d.kind==='bg'){if(selected.size){selected.clear();anchor=null}return}
  if(d.kind==='port'){
    const keys=live().filter(a=>d.portKind==='sink'?(a.tts.on&&a.tts.port===d.port)||(a.narrate.on&&a.narrate.port===d.port):a.call?.source===d.port).map(a=>a.key);
    selected=new Set(d.add?[...selected,...keys]:keys);return;
  }
  if(d.gone)return;
  if(d.kind==='jack'){
    const agent=byKey(d.key),keys=selected.has(d.key)?[...selected]:[d.key];if(!agent)return;
    if(d.jack==='mic'){
      if(agent.call)hangUp(keys);
      else{const port=micPort();if(port)plugIn([d.key],port);else note('no microphone is listed','bad')}
    }else switchTo(keys,[d.jack],!agent[d.jack].on);
    return;
  }
  if(d.shift&&anchor){selectRange(anchor,d.key,e.metaKey||e.ctrlKey?selected:[]);return}
  if(d.add){selected.has(d.key)?selected.delete(d.key):selected.add(d.key)}
  else if(selected.size===1&&selected.has(d.key))selected.clear();
  else selected=new Set([d.key]);
  anchor=d.key;
}

// ---- wiring ----------------------------------------------------------------
board.addEventListener('pointerdown',begin);
board.addEventListener('pointermove',move);
board.addEventListener('pointerup',end);
board.addEventListener('pointercancel',end);
board.addEventListener('scroll',redraw,{passive:true});
board.addEventListener('click',e=>{
  const verb=e.target.closest('[data-verb]');if(!verb)return;
  const key=verb.closest('.sba')?.dataset.key;if(key)voiceVerb([key],verb.dataset.verb);
});
board.addEventListener('pointerover',e=>{
  if(drag)return;
  const row=e.target.closest('.sba'),port=e.target.closest('.sbp[data-port]');
  const next=row?{agent:row.dataset.key}:port?{port:port.dataset.port}:null;
  if(next?.agent!==hover?.agent||next?.port!==hover?.port){hover=next;redraw()}
});
board.addEventListener('pointerleave',()=>{if(hover){hover=null;redraw()}});
// A selection is only ever what is listed: narrowing the list narrows it.
$('sb-filter').oninput=e=>{filter=e.target.value;const shown=new Set(shownAgents().map(a=>a.key));for(const key of [...selected])if(!shown.has(key))selected.delete(key);render()};
$('sb-undo').onclick=()=>{const back=undo;undo=null;$('sb-undo').hidden=true;if(typeof back==='function')back();else if(back)run(back,true)};
$('sb-confirm').onclick=()=>{const h=held;held=null;$('sb-confirm').hidden=true;if(h)run(h.commands,h.undoing,true)};
const unhold=()=>{if(held){held=null;note('')}};
$('sb-mode').onchange=selection;
$('sb-exclusive').onclick=e=>{exclusive=!exclusive;e.currentTarget.setAttribute('aria-pressed',String(exclusive))};
$('sb-repin').onclick=()=>act('/api/switchboard/repin',{},'Slots renumbered');
const probe=keys=>act('/api/switchboard/probe',{agents:keys},`Asked ${keys.length} for their status`);
$('sb-probe').onclick=()=>{const keys=live().filter(a=>a.tts.basis==='assumed'||a.narrate.basis==='assumed').map(a=>a.key);if(keys.length)probe(keys)};
$('sb-do-probe').onclick=()=>{if(selected.size)probe(liveKeys([...selected]))};
$('sb-clear').onclick=()=>{selected.clear();anchor=null;selection();redraw()};
function chosen(select,channel){
  const value=select.value;select.value='';if(!value||!selected.size)return;
  const keys=[...selected];
  if(value.startsWith('sink:')){const port=data.sinks.find(p=>p.id===value.slice(5));if(port)routeTo(keys,[channel],port)}
  else if(value.startsWith('source:')){const port=data.sources.find(p=>p.id===value.slice(7));if(port)plugIn(keys,port)}
  else if(value==='hangup')hangUp(keys);
  else if(value==='mute'||value==='unmute')voiceVerb(keys,value);
  else run([{agents:liveKeys(keys),command:channel,args:value}]);
}
$('sb-do-tts').onchange=e=>chosen(e.target,'tts');
$('sb-do-narrate').onchange=e=>chosen(e.target,'narrate');
$('sb-do-mic').onchange=e=>chosen(e.target,'call');
document.addEventListener('keydown',e=>{
  if(!visible||e.target.matches('input,textarea,select'))return;
  if(e.key==='Escape'){
    if(speech){speechClose();return}
    if(defs){defsClose();return}
    if(held){unhold();return}
    if(drag){const d=drag;drag=null;board.classList.remove('dragging');try{board.releasePointerCapture(d.id)}catch{}for(const node of grid.querySelectorAll('.drop'))node.classList.remove('drop');finish()}
    else if(selected.size){selected.clear();anchor=null;selection();redraw()}
  }else if(e.key==='a'&&(e.metaKey||e.ctrlKey)){e.preventDefault();selected=new Set(rowsNow().map(r=>r.dataset.key));selection();redraw()}
});
new ResizeObserver(()=>{if(visible&&data){measure();redraw()}}).observe(grid);
document.addEventListener('visibilitychange',()=>{if(document.hidden)shut();else open()});
window.agSwitchboard={
  visibility(on){visible=on;if(on){open();if(data){measure();redraw()}}else shut();status()},
  async refresh(){try{const r=await fetch('/api/switchboard?fresh=1',{credentials:'same-origin',cache:'no-store'});if(r.ok)apply(await r.json())}catch{}},
  close(){closed=true;shut()},
};
window.addEventListener('pagehide',shut);
window.addEventListener('pageshow',open);
visible=!$('switchboard').hidden;if(visible)open();
})();
