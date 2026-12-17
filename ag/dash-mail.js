/* Active pi-daemon A2A mailboxes across the fleet: which agents hold unread
 * mail, whether a wake is scheduled, and controls to read the full text,
 * wake idle agents (so
 * pi-daemon delivers every held message into a turn) or cancel held mail
 * without waking them.
 *
 * One EventSource while the tab is visible; the dash reads the fleet on the
 * slow background sweep for the badge and every 10 s while someone watches. */
(()=>{
'use strict';
const{$,el,icon,ago,size,put}=ag;
const root=$('mail'),list=$('ml-list'),detail=$('ml-detail');
const narrow=matchMedia('(max-width:900px)');
/** Waking more mailboxes than this at once is confirmed with a second press. */
const CONFIRM_OVER=8;

let data=null,source=null,visible=false,closed=false,busy=false,pending=null;
let activeKey=null;
let checked=new Set(),anchor=null;
let filterMode='unread'; // unread | idle | all
let sortBy='urgent';     // urgent | oldest | most | node
let query='';
let msgFilter='held';    // held | all (per active mailbox; auto-adjusts when pending===0)
let armed='',armTimer=0;
let result=null;         // {action, ok, sent, failed, receipts, text}
const fullCache=new Map(); // `${session}\u001f${id}` -> full text
const expanded=new Set();  // `${session}\u001f${id}`
const loading=new Set();

// ---- data helpers ----------------------------------------------------------
const byKey=key=>data?.mailboxes.find(m=>m.key===key);
const checkedMailboxes=()=>(data?.mailboxes||[]).filter(m=>checked.has(m.key));
const msgKey=(session,id)=>session+'\u001f'+id;
const shortId=id=>String(id||'').slice(0,8);
const firstLine=text=>{
  for(const line of String(text||'').split('\n')){const t=line.trim();if(t)return t}
  return '';
};
function deliveryBadge(item,cls){
  const held=item.state==='held',due=item.wake_at_ms;
  let style='next',text=item.deliver,title=null;
  if(item.deliver==='soon'&&held){
    if(due){
      const at=new Date(due),late=due<=data.observed_ms;
      style=late?'late':'now';
      text=late?'overdue':'wake '+at.toLocaleTimeString([],{hourCycle:'h23'});
      title='Scheduled wake: '+at.toLocaleString();
    }else{
      text='soon · no timer';
      title='No wake scheduled by this message. It waits for the next turn.';
    }
  }else if(item.deliver==='next-turn'){
    text='next turn';
    title='Does not start a turn';
  }else if(item.deliver==='now'){
    style='now';
    title='Starts a turn even when idle';
  }
  return el('span',{class:cls+' '+style,text,title});
}

// A timed message starts a turn that reads the whole mailbox. Ignore old read tasks.
function pendingDelivery(m){
  const held=m.items.filter(i=>i.state==='held');
  return held.filter(i=>i.wake_at_ms).sort((a,b)=>a.wake_at_ms-b.wake_at_ms)[0]
    ||held.find(i=>i.deliver==='soon')||held[0];
}
const stateLabel=s=>s==='held'?'held':s;
const expiresLabel=ms=>{
  if(!ms)return '';
  const diff=ms-Date.now();
  if(diff<=0)return 'expired';
  const m=Math.round(diff/60000);
  if(m<60)return `expires in ${Math.max(1,m)}m`;
  const h=Math.floor(m/60);
  if(h<24)return `expires in ${h}h`;
  return `expires in ${Math.floor(h/24)}d`;
};

function filtered(){
  if(!data)return[];
  const q=query.trim().toLowerCase();
  let rows=data.mailboxes.filter(m=>{
    if(filterMode==='unread'&&m.pending===0)return false;
    if(filterMode==='idle'&&!m.idle_pending)return false;
    if(!q)return true;
    if(`${m.title} ${m.host} ${m.id} ${m.cwd}`.toLowerCase().includes(q))return true;
    if((m.senders||[]).some(s=>s.toLowerCase().includes(q)))return true;
    return (m.items||[]).some(i=>`${i.from||''} ${i.text||''} ${i.id}`.toLowerCase().includes(q));
  });
  rows=rows.slice();
  if(sortBy==='oldest'){
    rows.sort((a,b)=>(b.pending>0)-(a.pending>0)||((a.oldest_pending_at_ms||Infinity)-(b.oldest_pending_at_ms||Infinity))||b.pending-a.pending||a.title.localeCompare(b.title));
  }else if(sortBy==='most'){
    rows.sort((a,b)=>b.pending-a.pending||(b.idle_pending-a.idle_pending)||((b.newest_pending_at_ms||0)-(a.newest_pending_at_ms||0))||a.title.localeCompare(b.title));
  }else if(sortBy==='node'){
    rows.sort((a,b)=>a.host.localeCompare(b.host)||(b.idle_pending-a.idle_pending)||b.pending-a.pending||a.title.localeCompare(b.title));
  }else{
    rows.sort((a,b)=>(b.idle_pending-a.idle_pending)||((b.pending>0)-(a.pending>0))||((b.newest_pending_at_ms||b.last_mail_at_ms||0)-(a.newest_pending_at_ms||a.last_mail_at_ms||0))||a.host.localeCompare(b.host)||a.title.localeCompare(b.title));
  }
  return rows;
}

function apply(next){
  if(busy){pending=next;return}
  data=next;pending=null;
  for(const k of [...checked])if(!byKey(k))checked.delete(k);
  const rows=filtered();
  if(activeKey&&!byKey(activeKey))activeKey=null;
  if(!activeKey&&!narrow.matches&&rows.length){
    activeKey=rows[0].key;
    msgFilter=rows[0].pending>0?'held':'all';
  }
  if(!rows.length&&narrow.matches)root.classList.remove('open');
  render();
}

function open(){
  if(source||closed||!visible||document.hidden)return;
  source=new EventSource('/api/mail/events');
  source.addEventListener('mail',e=>{try{apply(JSON.parse(e.data))}catch{}status()});
  source.onopen=status;source.onerror=status;
}
function shut(){source?.close();source=null}

function status(){
  const s=$('ml-status');let text='',cls='';
  if(!data)text=source&&source.readyState===2?'Not connected':'Reading mailboxes…';
  else{
    const failed=data.nodes.filter(n=>n.state==='error');
    const parts=[];
    if(data.idle_mailboxes){
      parts.push(`${data.idle_mailboxes} idle`);
      cls='warn';
    }
    parts.push(`${data.pending} held`);
    parts.push(`${data.mailboxes.length} mailbox${data.mailboxes.length===1?'':'es'}`);
    text=parts.join(' · ');
    const offline=data.nodes.filter(n=>n.state==='offline').length;
    if(offline)text+=` · ${offline} offline`;
    const skipped=data.nodes.reduce((sum,n)=>sum+(n.skipped||0),0);
    const unchecked=data.nodes.reduce((n,x)=>n+(x.unchecked||0),0);
    if(unchecked)text+=` · ${unchecked} unchecked`;
    if(skipped){text+=` · ${skipped} unreadable`;cls='warn'}
    if(failed.length){text+=` · ${failed.map(n=>n.host).join(', ')} not read`;cls='warn'}
    if(visible&&source&&source.readyState!==1){text+=' · reconnecting';cls='warn'}
  }
  put(s,text);s.title=text;s.className='status'+(cls?' '+cls:'');
}

function disarm(){armed='';clearTimeout(armTimer)}
function arm(what){
  if(armed===what){disarm();return true}
  armed=what;clearTimeout(armTimer);armTimer=setTimeout(()=>{armed='';render()},5000);render();return false;
}

// ---- rendering: left ledger ------------------------------------------------
function renderFilterButtons(){
  const box=$('ml-filter-mode');
  const counts=data?{
    unread:data.mailboxes.filter(m=>m.pending>0).length,
    idle:data.mailboxes.filter(m=>m.idle_pending).length,
    all:data.mailboxes.length,
  }:{unread:0,idle:0,all:0};
  const specs=[['unread','Unread',counts.unread],['idle','Idle',counts.idle],['all','All',counts.all]];
  for(const b of box.children){
    const spec=specs.find(s=>s[0]===b.dataset.v);if(!spec)continue;
    b.setAttribute('aria-pressed',String(filterMode===spec[0]));
    put(b,data?`${spec[1]} (${spec[2]})`:spec[1]);
  }
}

function mailboxRow(m){
  const isCurrent=activeKey===m.key,isChecked=checked.has(m.key);
  const stateCls=m.idle_pending?'idle-held':m.pending>0?'work-held':m.working?'working':'quiet';
  const r=el('div',{
    class:'mr '+stateCls,
    role:'option',
    'aria-selected':String(isChecked),
    'aria-current':isCurrent?'true':null,
    'data-key':m.key,
  });
  const box=el('input',{type:'checkbox',class:'sk','aria-label':'Select '+m.title});
  box.checked=isChecked;

  const head=el('div',{class:'mr-top'},
    el('b',{class:'mr-name',text:m.title,title:`${m.title}\n${m.key}${m.cwd?'\n'+m.cwd:''}`}),
    el('small',{class:'mr-host',text:m.host}),
    m.pending>=64
      ?el('span',{class:'mr-cnt hot',title:'Mailbox is at pi-daemon’s 64-message held limit; new non-waking mail is rejected',text:`${m.pending} full`})
      :m.pending>0
        ?el('span',{class:'mr-cnt'+(m.idle_pending?' hot':''),text:`${m.pending} held`})
        :el('span',{class:'mr-cnt quiet',text:`${m.read} read`}),
  );

  const meta=el('div',{class:'mr-meta'});
  if(m.working){
    meta.append(el('span',{class:'mr-live work'},el('span',{class:'dot ok'}),'working'));
  }else if(m.pending>0){
    meta.append(el('span',{class:'mr-live idle'},el('span',{class:'dot warn'}),'idle'));
  }else{
    meta.append(el('span',{class:'mr-live'},'idle'));
  }
  const delivery=pendingDelivery(m);
  if(delivery)meta.append(deliveryBadge(delivery,'mr-del'));
  const waitMs=m.oldest_pending_at_ms||m.last_mail_at_ms;
  if(waitMs){
    const pre=m.pending>1?'oldest ':'';
    meta.append(el('span',{class:'mr-age','data-ago':waitMs,'data-pre':pre,text:pre+ago(waitMs),title:new Date(waitMs).toLocaleString()}));
  }

  const lead=(m.items||[]).find(i=>i.state==='held')||(m.items||[])[0];
  let snip=null;
  if(lead){
    const who=lead.from||'unnamed';
    const line=firstLine(lead.text)||'(empty)';
    snip=el('div',{class:'mr-snip'},el('strong',{text:who+': '}),line);
  }

  const main=el('div',{class:'mr-main'},head,meta,snip);
  r.append(box,main);
  return r;
}

function renderList(rows){
  const kids=[];
  if(!data){
    list.replaceChildren(el('div',{class:'empty'},icon('mail'),el('strong',{text:'Reading mailboxes…'})));
    return;
  }
  if(rows.length){
    const all=el('input',{type:'checkbox',class:'sk','aria-label':'Select every mailbox shown'});
    const n=rows.filter(m=>checked.has(m.key)).length;
    all.checked=n===rows.length;all.indeterminate=n>0&&n<rows.length;
    all.onchange=()=>{for(const m of rows)all.checked?checked.add(m.key):checked.delete(m.key);disarm();render()};
    kids.push(el('div',{class:'ml-head'},all,el('span',{class:'label',text:`${rows.length} mailbox${rows.length===1?'':'es'}`}),el('span',{class:'label',text:'Held'})));
  }
  if(sortBy==='node'){
    const nodes=data.nodes.slice().sort((a,b)=>a.host.localeCompare(b.host));
    for(const node of nodes){
      const mine=rows.filter(m=>m.host===node.host);
      if(!mine.length&&node.state!=='error')continue;
      const head=el('div',{class:'sn'+(node.state==='error'?' error':'')});
      if(mine.length){
        const box=el('input',{type:'checkbox',class:'sk','aria-label':'Select every mailbox on '+node.host});
        const n=mine.filter(m=>checked.has(m.key)).length;
        box.checked=n===mine.length;box.indeterminate=n>0&&n<mine.length;
        box.onchange=()=>{for(const m of mine)box.checked?checked.add(m.key):checked.delete(m.key);disarm();render()};
        const heldHere=mine.reduce((sum,m)=>sum+m.pending,0);
        head.append(el('label',null,box,el('span',{class:'node',text:node.host})),el('span',{class:'n',text:heldHere?`${heldHere} held`:`${mine.length}`}));
      }else head.append(el('span',{class:'node',text:node.host}),el('span',{class:'n',text:node.error||'not read'}));
      kids.push(head);
      for(const m of mine)kids.push(mailboxRow(m));
    }
  }else{
    const errored=data.nodes.filter(n=>n.state==='error');
    for(const node of errored){
      kids.push(el('div',{class:'sn error'},el('span',{class:'node',text:node.host}),el('span',{class:'n',text:node.error||'not read'})));
    }
    for(const m of rows)kids.push(mailboxRow(m));
  }

  if(!rows.length){
    const title=query.trim()?'No mailbox matches':data.nodes.some(n=>n.unchecked)?'No matches in checked mailboxes':filterMode==='idle'?'No idle agents holding unread mail':filterMode==='unread'?'No unread held mail':'No active mailboxes';
    const sub=filterMode!=='all'&&data.mailboxes.length>0?`${data.mailboxes.length} active mailbox${data.mailboxes.length===1?'':'es'} in All`:'';
    const empty=el('div',{class:'empty'},icon(filterMode==='all'||query.trim()?'mail':'check'),el('strong',{text:title}),sub?el('span',{class:'mono',text:sub}):null);
    if(filterMode!=='all'&&data.mailboxes.length>0){
      empty.append(el('button',{class:'ghost',text:'Show all active',onclick:()=>{filterMode='all';render()}}));
    }
    kids.push(empty);
  }
  list.replaceChildren(...kids);
}

// ---- rendering: right inspector --------------------------------------------
function renderReceipt(){
  if(!result)return null;
  const box=el('div',{class:'se-res '+(result.failed?'bad':'ok'),role:'status'});
  box.append(el('b',null,icon(result.failed?'alert':'check'),result.text));
  for(const r of result.receipts||[]){
    if(!r.ok)box.append(el('div',{text:`${r.agent}: ${r.error||'refused'}`}));
    else for(const n of r.notices||[])box.append(el('span',{text:`${r.agent}: ${n}`}));
  }
  return box;
}

function renderMessage(m,item){
  const k=msgKey(m.key,item.id);
  const isHeld=item.state==='held';
  const railCls=isHeld?'held':(item.state==='read'&&item.wakes?'waking':item.state);
  const card=el('article',{class:'mm '+railCls,'data-task':item.id});

  const meta=el('div',{class:'mm-meta'});
  meta.append(el('b',{class:'mm-from',text:item.from||'unnamed',title:item.from_url||item.from||null}));
  meta.append(el('span',{class:'mm-tag '+item.state,text:stateLabel(item.state)}));
  meta.append(deliveryBadge(item,'mm-del'));
  if(item.at_ms){
    meta.append(el('time',{'data-ago':item.at_ms,text:ago(item.at_ms),title:new Date(item.at_ms).toLocaleString()}));
  }
  const exp=expiresLabel(item.expires_at_ms);
  if(exp&&isHeld)meta.append(el('span',{class:'mm-exp',text:exp,title:new Date(item.expires_at_ms).toLocaleString()}));
  meta.append(el('span',{class:'mm-id',text:shortId(item.id),title:'Task '+item.id}));
  if(item.reference_task_ids?.length){
    meta.append(el('span',{class:'mm-ref',text:'re '+shortId(item.reference_task_ids[0]),title:'References '+item.reference_task_ids.join(', ')}));
  }

  if(isHeld){
    const acts=el('span',{class:'mm-acts'});
    acts.append(el('button',{
      class:'ghost mm-wake',
      disabled:busy,
      title:'Wake this agent now and prioritize this message (all held messages in its mailbox enter the turn)',
      onclick:()=>actWake([m.key],item.id),
    },icon('wake'),'Wake'));
    const cancelId='cancel:'+k;
    const isArmed=armed===cancelId;
    acts.append(el('button',{
      class:'danger '+(isArmed?'armed':'ghost'),
      disabled:busy,
      title:'Cancel this held message without waking the agent',
      text:isArmed?'Cancel?':'Cancel',
      onclick:()=>{if(arm(cancelId))actCancelOne(m.key,item.id)},
    }));
    meta.append(acts);
  }

  const isExpanded=expanded.has(k);
  const full=fullCache.get(k);
  const bodyText=isExpanded&&full!==undefined?full:item.text;
  const body=el('div',{class:'mm-body'+(isExpanded?' full':''),text:bodyText||'(empty message)'});

  card.append(meta,body);

  if(item.more){
    const isLoading=loading.has(k);
    const btn=el('button',{
      class:'ghost mm-more',
      disabled:isLoading,
      text:isLoading?'Loading full message…':isExpanded?'Show less':`Show full message (${size(item.bytes)})`,
      onclick:()=>toggleFull(m.key,item.id),
    });
    card.append(btn);
  }
  return card;
}

function renderDetail(rows){
  const m=activeKey?byKey(activeKey):null;
  if(!m){
    const none=el('div',{class:'empty'},icon('mail'),el('strong',{text:rows.length?'Select a mailbox':'All quiet'}));
    detail.replaceChildren(none);
    return;
  }

  const wrap=el('div',{class:'ml-dwrap'});
  const at=rows.findIndex(x=>x.key===m.key);
  const back=el('div',{class:'ml-back'},
    el('button',{class:'ghost',onclick:()=>{root.classList.remove('open')}},icon('back'),'Mail'),
    el('span',{class:'spacer'}),
    at>=0?el('span',{class:'mono',text:`${at+1} / ${rows.length}`}):null,
    at>=0?el('button',{class:'icon ghost','aria-label':'Previous mailbox',disabled:at<=0,onclick:()=>step(-1)},icon('left')):null,
    at>=0?el('button',{class:'icon ghost','aria-label':'Next mailbox',disabled:at<0||at>=rows.length-1,onclick:()=>step(1)},icon('right')):null,
  );
  wrap.append(back);

  const dhead=el('div',{class:'ml-dhead'});
  const titleRow=el('div',{class:'ml-dtitle'},
    el('h2',{text:m.title}),
    el('span',{class:'node host',text:m.host}),
    m.working
      ?el('span',{class:'ml-state work'},el('span',{class:'dot ok'}),'working')
      :el('span',{class:'ml-state'+(m.pending>0?' idle':'')},el('span',{class:'dot '+(m.pending>0?'warn':'off')}),'idle'),
  );
  dhead.append(titleRow);
  if(m.cwd)dhead.append(el('div',{class:'cwd',text:m.cwd}));

  const stats=[];
  if(m.pending)stats.push(`${m.pending} held`);
  const delivery=pendingDelivery(m);
  if(delivery&&!delivery.wake_at_ms&&!delivery.wakes)stats.push('waiting for next turn');
  if(m.read)stats.push(`${m.read} read`);
  if(m.canceled)stats.push(`${m.canceled} canceled`);
  if(m.expired)stats.push(`${m.expired} expired`);
  if(m.oldest_pending_at_ms)stats.push(`oldest ${ago(m.oldest_pending_at_ms)}`);
  dhead.append(el('div',{class:'ml-dstats',text:stats.join(' · ')}));

  const acts=el('div',{class:'ml-dacts'});
  if(m.pending>0){
    acts.append(el('button',{
      class:'primary',
      disabled:busy,
      title:'Start a turn on this agent so pi-daemon delivers every non-expired held message',
      onclick:()=>actWake([m.key]),
    },icon('wake'),`Wake · deliver ${m.pending} held`));
    const caId='cancel_all:'+m.key;
    const isArmed=armed===caId;
    acts.append(el('button',{
      class:'danger'+(isArmed?' armed':''),
      disabled:busy,
      title:'Cancel every held message in this mailbox without waking the agent',
      text:isArmed?`Confirm cancel ${m.pending} held`:'Cancel all held',
      onclick:()=>{if(arm(caId))actCancelAll([m.key])},
    }));
  }
  dhead.append(acts);
  wrap.append(dhead);

  const rec=renderReceipt();
  if(rec)wrap.append(rec);

  const heldItems=(m.items||[]).filter(i=>i.state==='held');
  const allItems=m.items||[];
  const showMode=heldItems.length===0?'all':msgFilter;
  if(heldItems.length>0&&allItems.length>heldItems.length){
    const sub=el('div',{class:'ml-subbar'});
    const seg=el('div',{class:'seg',role:'group','aria-label':'Messages shown'});
    for(const[v,label]of[['held',`Held (${heldItems.length})`],['all',`All (${allItems.length})`]]){
      seg.append(el('button',{'aria-pressed':String(showMode===v),text:label,onclick:()=>{msgFilter=v;render()}}));
    }
    sub.append(seg);
    wrap.append(sub);
  }

  const shownItems=showMode==='held'?heldItems:allItems;
  const msgs=el('div',{class:'ml-msgs'});
  if(!shownItems.length){
    msgs.append(el('div',{class:'empty'},icon('check'),el('strong',{text:'No held messages left'})));
  }else{
    for(const item of shownItems)msgs.append(renderMessage(m,item));
  }
  wrap.append(msgs);
  detail.replaceChildren(wrap);
}

// ---- floating bulk selection bar -------------------------------------------
function renderSelection(){
  const bar=$('ml-selection'),picks=checkedMailboxes();
  const n=picks.length;
  bar.classList.toggle('idle',n===0||(n===1&&!narrow.matches));
  if(!n)return;
  const heldSum=picks.reduce((s,m)=>s+m.pending,0);
  put($('ml-sel-count'),`${n} selected`+(heldSum?` · ${heldSum} held`:''));
  const wakeBtn=$('ml-sel-wake'),cancelBtn=$('ml-sel-cancel');
  const wakeTargets=picks.filter(m=>m.pending>0);
  wakeBtn.disabled=busy||wakeTargets.length===0;
  const bulkWakeArmed=armed==='bulk_wake';
  wakeBtn.textContent=bulkWakeArmed?`Confirm wake ${wakeTargets.length}`:`Wake${wakeTargets.length?` (${wakeTargets.length})`:''}`;
  cancelBtn.disabled=busy||wakeTargets.length===0;
  const bulkCancelArmed=armed==='bulk_cancel';
  cancelBtn.classList.toggle('armed',bulkCancelArmed);
  cancelBtn.textContent=bulkCancelArmed?`Confirm cancel ${heldSum} held`:'Cancel held';
}

function render(){
  status();
  renderFilterButtons();
  const rows=filtered();
  renderList(rows);
  renderDetail(rows);
  renderSelection();
}

// ---- actions ---------------------------------------------------------------
async function toggleFull(session,id){
  const k=msgKey(session,id);
  if(expanded.has(k)){expanded.delete(k);render();return}
  if(fullCache.has(k)){expanded.add(k);render();return}
  loading.add(k);render();
  try{
    const r=await fetch(`/api/mail/message?session=${encodeURIComponent(session)}&id=${encodeURIComponent(id)}`,{credentials:'same-origin',cache:'no-store'});
    if(r.status===401)throw new Error('Session expired');
    const body=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(body.error||('HTTP '+r.status));
    fullCache.set(k,body.text??'');
    expanded.add(k);
  }catch(e){
    window.agDashToast?.(e.message,'bad');
  }finally{
    loading.delete(k);render();
  }
}

async function runAct(payload,verb){
  if(busy)return;
  busy=true;disarm();render();
  try{
    const r=await fetch('/api/mail/act',{
      method:'POST',
      credentials:'same-origin',
      headers:{'content-type':'application/json','x-ag-dash':'1'},
      body:JSON.stringify(payload),
    });
    if(r.status===401)throw new Error('Session expired');
    const body=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(body.error||('HTTP '+r.status));
    const okText=body.failed
      ?`${verb}: ${body.sent} ok, ${body.failed} failed`
      :`${verb} ${body.sent} ${body.sent===1?'target':'targets'}`;
    result={action:payload.action,ok:!body.failed,sent:body.sent,failed:body.failed,receipts:body.receipts,text:okText};
    if(body.mail){data=body.mail;pending=null}
    window.agDashToast?.(okText,body.failed?'bad':'');
    window.agDashPoll?.(true);
  }catch(e){
    result={action:payload.action,ok:false,sent:0,failed:1,receipts:[],text:e.message};
    window.agDashToast?.(e.message,'bad');
  }finally{
    busy=false;
    if(pending){const next=pending;pending=null;apply(next)}
    else render();
  }
}

function actWake(keys,taskId){
  const targets=keys.filter(k=>byKey(k)?.pending>0);
  if(!targets.length)return;
  if(targets.length>CONFIRM_OVER&&!arm('bulk_wake'))return;
  const payload={sessions:targets,action:'wake'};
  if(taskId&&targets.length===1)payload.task_id=taskId;
  runAct(payload,'Woke');
}

function actCancelOne(session,taskId){
  runAct({sessions:[session],action:'cancel',task_id:taskId},'Canceled');
}

function actCancelAll(keys){
  const targets=keys.filter(k=>byKey(k)?.pending>0);
  if(!targets.length)return;
  runAct({sessions:targets,action:'cancel_all'},'Canceled held mail in');
}

function step(by){
  const rows=filtered();if(!rows.length)return;
  const at=rows.findIndex(m=>m.key===activeKey);
  const next=rows[Math.max(0,Math.min(rows.length-1,(at<0?0:at)+by))];
  if(next){activeKey=next.key;msgFilter=next.pending>0?'held':'all';result=null;disarm();render()}
}

// ---- events ----------------------------------------------------------------
list.addEventListener('click',e=>{
  const r=e.target.closest('.mr');if(!r)return;
  const key=r.dataset.key,keys=[...list.querySelectorAll('.mr')].map(x=>x.dataset.key);
  if(e.target.closest('.sk')||e.metaKey||e.ctrlKey){
    checked.has(key)?checked.delete(key):checked.add(key);anchor=key;disarm();render();return;
  }
  if(e.shiftKey&&anchor&&keys.includes(anchor)){
    const a=keys.indexOf(anchor),b=keys.indexOf(key);
    for(const k of keys.slice(Math.min(a,b),Math.max(a,b)+1))checked.add(k);
    getSelection()?.removeAllRanges();disarm();render();return;
  }
  activeKey=key;anchor=key;
  const m=byKey(key);
  msgFilter=m&&m.pending>0?'held':'all';
  result=null;disarm();
  if(narrow.matches)root.classList.add('open');
  render();
});

$('ml-filter-mode').addEventListener('click',e=>{
  const b=e.target.closest('button');if(!b)return;
  filterMode=b.dataset.v;disarm();
  const rows=filtered();
  if(!narrow.matches&&(!activeKey||!rows.some(m=>m.key===activeKey))){
    activeKey=rows[0]?.key||null;
    if(rows[0])msgFilter=rows[0].pending>0?'held':'all';
  }
  render();
});
$('ml-sort').onchange=e=>{sortBy=e.target.value;render()};
$('ml-search').oninput=e=>{query=e.target.value;render()};
$('ml-sel-wake').onclick=()=>{
  const targets=checkedMailboxes().filter(m=>m.pending>0).map(m=>m.key);
  actWake(targets);
};
$('ml-sel-cancel').onclick=()=>{
  const targets=checkedMailboxes().filter(m=>m.pending>0).map(m=>m.key);
  if(!targets.length)return;
  if(arm('bulk_cancel'))actCancelAll(targets);
};
$('ml-sel-clear').onclick=()=>{checked.clear();disarm();render()};

document.addEventListener('keydown',e=>{
  if(!visible||closed)return;
  if(e.target.matches('input,textarea,select')){
    if(e.key==='Escape')e.target.blur();
    return;
  }
  if(e.metaKey||e.ctrlKey||e.altKey)return;
  if(e.key==='j'||e.key==='ArrowDown'){step(1);e.preventDefault()}
  else if(e.key==='k'||e.key==='ArrowUp'){step(-1);e.preventDefault()}
  else if(e.key==='/'){$('ml-search').focus();e.preventDefault()}
  else if(e.key==='Escape'){
    if(armed){disarm();render()}
    else if(checked.size){checked.clear();render()}
    else if(narrow.matches&&root.classList.contains('open')){root.classList.remove('open')}
  }
});

document.addEventListener('visibilitychange',()=>{if(document.hidden)shut();else open()});
narrow.addEventListener('change',()=>{if(!narrow.matches)root.classList.remove('open');render()});

window.agMail={
  visibility(on){visible=!!on;if(visible){open();render()}else shut()},
  refresh(){
    if(closed)return;
    fetch('/api/mail?fresh=1',{credentials:'same-origin',cache:'no-store'})
      .then(r=>r.ok?r.json():null)
      .then(next=>{if(next)apply(next)})
      .catch(()=>{});
  },
  close(){closed=true;shut()},
};
window.addEventListener('pagehide',shut);
window.addEventListener('pageshow',open);
visible=!root.hidden;if(visible)open();
})();
