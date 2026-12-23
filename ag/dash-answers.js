/* The answers experiment: which agent each spoken reply was meant for, as the
 * dash would have picked. What was said is read back from Lifetail for the
 * picks on screen and kept nowhere else. */
(()=>{
'use strict';
const $=id=>document.getElementById(id);
const node=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
const strip=$('ans'),list=$('ans-list'),state=$('ans-state'),toggle=$('ans-toggle');
const keys=$('ans-keys'),keysState=$('ans-keys-state');
const FEW=30;
const KEYS={'':'The keys light when an agent reads you a question.',asking:'A question is waiting on the keyboard.',
  answered:'You answered the last one on the keyboard.',left:'The last one wasn’t answered here.'};
const WHY={named:'you said its name',moved:'you moved it there',last:'it spoke last',judged:'you were answering it',
  shared_name:'several agents have that name',several:'two had just spoken',not_meant:'not said to an agent',
  telepath:'Telepath took it',marked:'part of something else',hook:'a Lifetail hook took it'};
const ASIDE={nobody_spoke:'no agent had just spoken',echo:'an agent’s own voice',call:'you were on a call',late:'heard too late',
  telepath:'said to Telepath',marked:'in a meeting or push to talk',hook:'taken by a Lifetail hook',undone:'you said no'};
const SENT={waiting:'sending…',sent:'sent',stopped:'stopped, not sent',moved:'moved, not sent here',taken:'Dispatch had it',
  failed:'not sent, still in Dispatch',unsure:'sent, no answer came'};
let view=null,source=null,visible=false,offered=false,open=false;
const words=new Map();
async function post(path,body){
  const r=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-ag-dash':'1'},body:JSON.stringify(body)});
  const said=await r.json().catch(()=>({}));
  if(!r.ok)throw Error(said.error||`HTTP ${r.status}`);
  return said;
}
const count=(n,one,many)=>`${n} ${n===1?one:many}`;
const failed=error=>window.agDashToast?.(String(error.message||error),'bad');
function apply(next){view=next;render()}
function clock(ms){return new Date(ms).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false})}
function said(pick,at){
  if(words.has(pick.id)){at.textContent=words.get(pick.id);return}
  at.textContent=`${pick.words} words`;
  words.set(pick.id,at.textContent);
  post('/api/answers/words',{pick:pick.id}).then(r=>{words.set(pick.id,r.text?`“${r.text}”`:at.textContent)}).catch(()=>words.delete(pick.id))
    .finally(()=>{const now=list.querySelector(`[data-id="${CSS.escape(pick.id)}"] .ans-words`);if(now&&words.has(pick.id))now.textContent=words.get(pick.id)});
}
function row(pick){
  const e=node('article','ans-pick');e.dataset.id=pick.id;
  const head=node('div','ans-to'),when=node('time','',clock(pick.at_ms));when.dateTime=new Date(pick.at_ms).toISOString();
  head.append(when,pick.to?node('b','',pick.to.title):node('span','ans-none','Nobody'),node('span','ans-why',WHY[pick.why]||pick.why));
  const after=pick.after?.[0];
  if(after){
    const gap=after.gap_ms<0?'while it spoke':`${(after.gap_ms/1000).toFixed(1)} s after it stopped`;
    const same=pick.to&&after.session===pick.to.session&&after.host===pick.to.host;
    head.append(node('span','ans-gap',same?gap:`${after.title}: ${gap}`));
  }
  if(pick.sent)head.append(node('span','ans-sent'+(['failed','unsure'].includes(pick.sent)?' bad':''),SENT[pick.sent]||pick.sent));
  const text=node('div','ans-words');said(pick,text);
  if(pick.sent==='waiting'){
    const stop=node('button','ans-stop','Stop');stop.type='button';
    stop.onclick=()=>post('/api/answers/set',{pick:pick.id,stop:true}).catch(failed);
    e.append(head,text,stop);return e;
  }
  const verdict=node('div','seg ans-verdict');verdict.setAttribute('role','group');verdict.setAttribute('aria-label','Was this right?');
  for(const [value,label] of [['right','Right'],['wrong','Wrong']]){
    const b=node('button','',label);b.type='button';b.setAttribute('aria-pressed',String(pick.verdict===value));
    b.onclick=()=>post('/api/answers/set',{pick:pick.id,verdict:pick.verdict===value?null:value}).catch(failed);
    verdict.append(b);
  }
  e.append(head,text,verdict);
  return e;
}
function render(){
  strip.hidden=!offered||!view;
  if(strip.hidden||!visible)return;
  keys.hidden=!view.keys;
  if(view.keys){
    const {on,state:how}=view.keys,trouble=on&&!(how in KEYS);
    for(const b of keys.querySelectorAll('[data-keys]'))b.setAttribute('aria-pressed',String((b.dataset.keys==='on')===on));
    keysState.classList.toggle('bad',trouble);
    keysState.textContent=!on?'Off. Questions are read as usual.':trouble?`Read as usual: ${how}`:KEYS[how];
  }
  const on=view.mode!=='off';
  for(const b of strip.querySelectorAll('[data-mode]'))b.setAttribute('aria-pressed',String(b.dataset.mode===view.mode));
  // Offered where the dash may send, once enough picks are judged.
  const judged=view.right+view.wrong,send=strip.querySelector('[data-mode=send]'),short=Math.max(0,(view.send_after||0)-judged);
  send.hidden=!view.send_after;send.disabled=short>0&&view.mode!=='send';
  send.title=send.disabled?`Judge ${count(short,'more pick','more picks')} first`:'Send each reply to the agent picked, two seconds after';
  const trouble=on&&![view.lifetail,view.pulse].every(s=>['listening','connecting','none'].includes(s));
  state.classList.toggle('bad',trouble);
  if(!on)state.textContent=view.total?'Off. Nothing is listened to.':'Writes down which agent you were answering. Sends nothing.';
  else if(trouble)state.textContent=view.lifetail!=='listening'&&view.lifetail!=='connecting'?`Lifetail: ${view.lifetail}`:`Player: ${view.pulse}`;
  else if(view.lifetail!=='listening')state.textContent='Connecting…';
  else state.textContent=view.mode==='send'?'Listening. Sends after two seconds: say “no” to stop it.':'Listening. Sends nothing.';
  $('ans-score').textContent=view.total?count(view.total,'pick','picks')+(judged?` · ${view.right} of ${judged} right`:''):'';
  toggle.hidden=!view.total;toggle.textContent=open?'Hide picks':'Show picks';toggle.setAttribute('aria-expanded',String(open));
  list.hidden=!open||!view.total;
  if(list.hidden)return;
  const top=list.scrollTop,rows=view.picks.slice(0,FEW).map(row);
  const left=Object.entries(view.aside).filter(([,n])=>n).sort((a,b)=>b[1]-a[1]).map(([why,n])=>`${ASIDE[why]||why} ${n}`);
  if(left.length)rows.push(node('div','ans-aside','Left alone: '+left.join(' · ')));
  list.replaceChildren(...rows);list.scrollTop=top;
}
function connect(){
  if(source||!visible||!offered||document.hidden)return;
  const es=source=new EventSource('/api/answers/events');
  es.addEventListener('answers',event=>{if(source===es)apply(JSON.parse(event.data))});
}
function close(){source?.close();source=null}
for(const b of strip.querySelectorAll('[data-mode]'))b.onclick=()=>post('/api/answers/set',{mode:b.dataset.mode}).catch(failed);
for(const b of keys.querySelectorAll('[data-keys]'))b.onclick=()=>post('/api/answers/set',{keys:b.dataset.keys==='on'}).catch(failed);
toggle.onclick=()=>{open=!open;render()};
document.addEventListener('visibilitychange',()=>{if(document.hidden)close();else connect()});
window.addEventListener('pagehide',close);
window.addEventListener('pageshow',connect);
window.agAnswers={
  offer(value){offered=!!value;if(offered)connect();else{close();render()}},
  visibility(value){visible=value;if(value){connect();render()}else close()},
};
visible=!$('tts').hidden;
})();
