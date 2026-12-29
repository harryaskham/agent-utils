/* ag: what every page shares. The theme is set before the first paint; the
 * rest is helpers (elements, icons, numbers) and the bridge between the dash
 * and a viewer it frames. */
const ag=(()=>{
'use strict';
const root=document.documentElement;
// ---- theme: the system's, until one is chosen; shared by every ag page here.
const KEY='ag.theme',system=matchMedia('(prefers-color-scheme: light)');
const stored=()=>{try{const t=localStorage.getItem(KEY);return t==='light'||t==='dark'?t:null}catch{return null}};
const listeners=new Set();
function paint(){const t=stored()||(system.matches?'light':'dark');if(root.dataset.theme!==t){root.dataset.theme=t;for(const f of listeners)f(t)}return t}
paint();
system.addEventListener('change',paint);
addEventListener('storage',e=>{if(e.key===KEY||e.key===null)paint()});
const theme={
  get:()=>root.dataset.theme,
  set(t){try{localStorage.setItem(KEY,t)}catch{}root.dataset.theme=t;for(const f of listeners)f(t)},
  toggle(){theme.set(theme.get()==='light'?'dark':'light')},
  onchange(f){listeners.add(f)},
  /** A button that switches the theme and shows which it will switch to. */
  button(b){const draw=()=>{b.replaceChildren(icon(theme.get()==='light'?'moon':'sun'));b.title=theme.get()==='light'?'Dark theme':'Light theme'};b.addEventListener('click',theme.toggle);listeners.add(draw);draw()},
};
// ---- elements
const $=id=>document.getElementById(id);
function el(tag,props,...kids){
  const e=document.createElement(tag);
  if(props)for(const[k,v]of Object.entries(props)){
    if(v===undefined||v===null||v===false)continue;
    if(k==='class')e.className=v;else if(k==='text')e.textContent=v;else if(k.startsWith('on'))e[k]=v;else e.setAttribute(k,v===true?'':v);
  }
  for(const kid of kids)if(kid!==null&&kid!==undefined&&kid!==false)e.append(kid);
  return e;
}
// ---- icons: one family, a 16px grid, 1.5px round strokes (class f fills).
const ICONS={
  choices:'<path d="M2.5 3.5h11v7.5H7.6l-3.1 2.5V11h-2z"/>',
  health:'<path d="M1.5 8.5h2.8l1.7-4.5 3 8.5 1.7-4h3.8"/>',
  mail:'<rect x="2" y="3.5" width="12" height="9" rx="1.5"/><path d="M2.5 4.6L8 8.9l5.5-4.3"/>',
  wake:'<path d="M9.2 1.8L3.6 9h4.1l-.9 5.2L12.4 7H8.3z"/>',
  sessions:'<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M4.8 6.3l2 1.7-2 1.7M8.6 9.9h2.6"/>',
  stop:'<rect x="4" y="4" width="8" height="8" rx="1.2"/>',
  edit:'<path d="M3 13l.6-2.9 7.3-7.3a1.2 1.2 0 0 1 1.7 0l.6.6a1.2 1.2 0 0 1 0 1.7L5.9 12.4zM9.9 3.8l2.3 2.3"/>',
  send:'<path d="M13.6 2.4L7 9M13.6 2.4L9.4 13.6 7 9 2.4 6.6z"/>',
  loops:'<path d="M2.8 7.2A5.3 5.3 0 0 1 12.4 4.6M13 2.2v2.9h-2.9M13.2 8.8a5.3 5.3 0 0 1-9.6 2.6M3 13.8v-2.9h2.9"/>',
  speech:'<path d="M2.5 6.5v3M5.25 4v8M8 2.5v11M10.75 5v6M13.5 6.5v3"/>',
  switchboard:'<circle cx="3.5" cy="4.5" r="1.6"/><circle cx="12.5" cy="11.5" r="1.6"/><path d="M5.1 4.5c4.4 0 1.4 7 5.8 7"/>',
  images:'<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2.4 11.2l3.3-3.4 2.6 2.7 1.9-1.9 3.4 3.4"/><circle class="f" cx="10.6" cy="6" r="1"/>',
  audio:'<path d="M6 11.8V4.2l7-1.7v7.8"/><circle cx="4.4" cy="11.8" r="1.6"/><circle cx="11.4" cy="10.3" r="1.6"/>',
  canvases:'<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M4.6 5.2h2.8v2.8H4.6zM9.6 5.4h2M9.6 7.6h2M4.6 10.6h7"/>',
  refresh:'<path d="M13.4 8a5.4 5.4 0 1 1-1.6-3.8M13.4 2.4v3.2h-3.2"/>',
  sun:'<circle cx="8" cy="8" r="2.8"/><path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1"/>',
  moon:'<path d="M13.3 9.6A5.6 5.6 0 0 1 6.4 2.7a5.6 5.6 0 1 0 6.9 6.9z"/>',
  search:'<circle cx="7" cy="7" r="4.4"/><path d="M10.3 10.3L13.8 13.8"/>',
  close:'<path d="M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8"/>',
  left:'<path d="M9.8 3.2L5 8l4.8 4.8"/>',
  right:'<path d="M6.2 3.2L11 8l-4.8 4.8"/>',
  down:'<path d="M3.2 6l4.8 4.8L12.8 6"/>',
  up:'<path d="M8 13V3.2M3.8 7.2L8 3l4.2 4.2"/>',
  back:'<path d="M13 8H3.2M7.2 3.8L3 8l4.2 4.2"/>',
  plus:'<path d="M8 3v10M3 8h10"/>',
  minus:'<path d="M3 8h10"/>',
  fit:'<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',
  download:'<path d="M8 2.4v8M4.6 7.2L8 10.6l3.4-3.4M2.6 13.4h10.8"/>',
  external:'<path d="M9.2 2.6h4.2v4.2M13.2 2.8L7.6 8.4M11.4 9.6v2.8a1 1 0 0 1-1 1H3.6a1 1 0 0 1-1-1V5.6a1 1 0 0 1 1-1h2.8"/>',
  info:'<circle cx="8" cy="8" r="5.6"/><path d="M8 7.4v3.4M8 5.1v.2"/>',
  play:'<path class="f" d="M4.8 2.9v10.2L13 8z"/>',
  pause:'<path class="f" d="M4 3h2.8v10H4zM9.2 3H12v10H9.2z"/>',
  prev:'<path class="f" d="M12.4 3.2v9.6L6 8z"/><path d="M4.2 3.4v9.2"/>',
  next:'<path class="f" d="M3.6 3.2v9.6L10 8z"/><path d="M11.8 3.4v9.2"/>',
  filter:'<path d="M2.4 4.6h6.2M12.2 4.6h1.4M2.4 11.4h1.4M7.4 11.4h6.2"/><circle cx="10.4" cy="4.6" r="1.7"/><circle cx="5.6" cy="11.4" r="1.7"/>',
  nodes:'<rect x="2.4" y="2.8" width="11.2" height="4" rx="1"/><rect x="2.4" y="9.2" width="11.2" height="4" rx="1"/><path d="M4.8 4.8h.1M4.8 11.2h.1"/>',
  check:'<path d="M3 8.6l3.2 3.2L13 4.8"/>',
  alert:'<path d="M8 2.4l6 10.4H2zM8 6.6v2.9M8 11.3v.1"/>',
  undo:'<path d="M3.2 6.4h6.4a3.5 3.5 0 0 1 0 7H6.4M6.2 3.4l-3 3 3 3"/>',
  copy:'<rect x="5.4" y="5.4" width="8" height="8" rx="1.5"/><path d="M10.6 5.2V3.6a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1.6"/>',
  volume:'<path d="M2.6 6.2v3.6h2.4L8.4 13V3L5 6.2zM10.8 5.8a3.2 3.2 0 0 1 0 4.4M12.6 4a5.8 5.8 0 0 1 0 8"/>',
  mic:'<rect x="6" y="2" width="4" height="7.4" rx="2"/><path d="M3.6 7.6a4.4 4.4 0 0 0 8.8 0M8 12v2"/>',
};
const NS='http://www.w3.org/2000/svg';
function icon(name,cls){
  const s=document.createElementNS(NS,'svg');s.setAttribute('viewBox','0 0 16 16');s.setAttribute('class','ic'+(cls?' '+cls:''));s.setAttribute('aria-hidden','true');
  s.innerHTML=ICONS[name]||'';return s;
}
/** `<i data-ic="name">` in a page's markup becomes that icon. */
function hydrate(scope=document){for(const i of scope.querySelectorAll('i[data-ic]'))i.replaceWith(icon(i.dataset.ic,i.className))}
// ---- numbers
/** The reader asked for no motion: an e-ink screen, or a device with its animations turned off (Android answers
 * `reduce` where its animation scale is 0). A clock that counts seconds is motion there: each second is a repaint,
 * and on e-ink a flash. Pages count ages by the minute while it matches and write a text only where it differs. */
const calm=matchMedia('(prefers-reduced-motion: reduce)');
/** Writes `text` into `e` only where it differs: the same words written again are still a change to the page. */
const put=(e,text)=>{if(e&&e.textContent!==text)e.textContent=text};
const drawn=new WeakMap();
/** Makes the children of `box` these rows, each `[what, draw]`: `what` is all that the row shows, and one that shows what
 * it showed before keeps its element. A list drawn whole at every change costs a page that stays open memory WebKit
 * does not give back (bd-0f0535), and takes the reader's selection and focus with it. */
function rows(box,list){
  const before=drawn.get(box)||new Map(),now=new Map();
  for(const[what,draw]of list){let key=JSON.stringify(what);while(now.has(key))key+=' ';now.set(key,before.get(key)||draw())}
  for(const[key,e]of before)if(!now.has(key))e.remove();
  let at=box.firstChild;
  for(const e of now.values())if(e===at)at=at.nextSibling;else box.insertBefore(e,at);
  while(at){const next=at.nextSibling;at.remove();at=next}
  drawn.set(box,now);
}
const ago=ms=>{if(!ms)return'never';const s=Math.max(0,Math.round((Date.now()-ms)/1000));return s<60?(calm.matches?'just now':s+'s ago'):s<3600?Math.round(s/60)+'m ago':s<86400?Math.round(s/3600)+'h ago':Math.round(s/86400)+'d ago'};
const size=n=>n>=1048576?(n/1048576).toFixed(1)+' MiB':Math.max(1,Math.ceil(n/1024))+' KiB';
const pad=n=>String(n).padStart(2,'0');
const sameDay=(a,b)=>a.getFullYear()===b.getFullYear()&&a.getMonth()===b.getMonth()&&a.getDate()===b.getDate();
/** Today, Yesterday, then "Mon 30 Nov" (with the year once it differs). */
function day(date,now=new Date()){
  if(sameDay(date,now))return'Today';
  const y=new Date(now);y.setDate(y.getDate()-1);if(sameDay(date,y))return'Yesterday';
  return date.toLocaleDateString(undefined,{weekday:'short',day:'numeric',month:'short',...(date.getFullYear()===now.getFullYear()?{}:{year:'numeric'})});
}
const time=date=>pad(date.getHours())+':'+pad(date.getMinutes());
// ---- a viewer framed by the dash: it hides its own title and theme switch,
// and shows the dash's sync state and actions in its one bar.
const embedded=(()=>{try{return window.parent!==window&&window.parent.location.origin===location.origin}catch{return false}})();
if(embedded)root.classList.add('embedded');
const hostHandlers=new Set();
addEventListener('message',e=>{
  if(!embedded||e.source!==window.parent||e.origin!==location.origin)return;
  if(e.data&&e.data.type==='ag-host')for(const f of hostHandlers)f(e.data);
});
const host={
  embedded,
  on(f){hostHandlers.add(f)},
  tell(action,more){if(embedded)window.parent.postMessage({type:'ag-viewer',action,...more},location.origin)},
  /** The sync cluster in a viewer's bar: what the dash last said, Pause (the
   * viewer holds newer syncs itself) and Pull. Returns `{paused}`. */
  sync(box,opts={}){
    const ctl={paused:false};
    if(!embedded||!box)return ctl;
    const status=el('span',{class:'status',role:'status'});
    const pause=el('button',{class:'icon ghost hold',onclick:()=>{ctl.paused=!ctl.paused;draw();opts.changed?.(ctl)}});
    const pull=el('button',{class:'icon ghost','aria-label':'Pull now',title:'Pull now',onclick:()=>host.tell('pull')},icon('refresh'));
    function draw(){
      pause.setAttribute('aria-pressed',String(ctl.paused));pause.replaceChildren(icon(ctl.paused?'play':'pause'));
      const label=ctl.paused?'Resume updates':'Hold this view still';pause.title=label;pause.setAttribute('aria-label',label);
    }
    draw();box.replaceChildren(status,pause,pull);
    host.on(m=>{
      const s=m.sync;if(!s)return;
      // (The dash says this again at each tick: only what differs is written.)
      const text=s.text||'',cls='status'+(s.error?' bad':'');
      if(status.textContent!==text){status.textContent=text;status.title=text}
      if(status.className!==cls)status.className=cls;
      pull.disabled=!s.enabled||!!s.busy;pull.classList.toggle('spin',!!s.busy);
    });
    return ctl;
  },
};
/** A panel that opens under a button and closes on Escape or a press elsewhere. */
function popover(button,panel){
  const close=()=>{panel.hidden=true;button.setAttribute('aria-expanded','false')};
  const open=()=>{
    panel.hidden=false;button.setAttribute('aria-expanded','true');
    const b=button.getBoundingClientRect(),w=panel.offsetWidth,box=(panel.offsetParent||document.body).getBoundingClientRect();
    panel.style.top=(b.bottom-box.top+6)+'px';
    panel.style.left=Math.max(8,Math.min(b.right-box.left-w,innerWidth-w-8-box.left))+'px';
  };
  close();
  button.addEventListener('click',e=>{e.stopPropagation();panel.hidden?open():close()});
  document.addEventListener('pointerdown',e=>{if(!panel.hidden&&!panel.contains(e.target)&&!button.contains(e.target))close()});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!panel.hidden){close();button.focus();e.stopPropagation()}},true);
  return{open,close};
}
/** Pan and zoom one image in a stage: wheel and pinch about the pointer,
 * drag, double press for fit or actual size. `swipe(dir)` fires for a
 * horizontal fling at fit scale (-1 back, 1 on), `changed()` after each move. */
function panzoom(stage,img,opts={}){
  const v={scale:1,x:0,y:0,fit:true,min:.05,max:16};
  const natural=()=>({w:opts.width?.()||img.naturalWidth||1,h:opts.height?.()||img.naturalHeight||1});
  const fitScale=()=>{const n=natural(),r=stage.getBoundingClientRect(),pad=opts.pad??16;return Math.min((r.width-pad*2)/n.w,(r.height-pad*2)/n.h,opts.maxFit??1)||1};
  function apply(){
    const n=natural(),r=stage.getBoundingClientRect(),w=n.w*v.scale,h=n.h*v.scale;
    // Smaller than the stage: centred. Larger: no edge leaves the stage.
    v.x=w<=r.width?(r.width-w)/2:Math.min(0,Math.max(r.width-w,v.x));
    v.y=h<=r.height?(r.height-h)/2:Math.min(0,Math.max(r.height-h,v.y));
    img.style.width=n.w+'px';img.style.height=n.h+'px';
    img.style.transform=`translate(${v.x}px,${v.y}px) scale(${v.scale})`;
    opts.changed?.(v);
  }
  function fit(){v.scale=fitScale();v.fit=true;v.x=v.y=0;apply()}
  function zoomTo(scale,cx,cy){
    const r=stage.getBoundingClientRect();cx??=r.width/2;cy??=r.height/2;
    const next=Math.max(Math.min(v.min,fitScale()),Math.min(v.max,scale));
    v.x=cx-(cx-v.x)*next/v.scale;v.y=cy-(cy-v.y)*next/v.scale;v.scale=next;v.fit=Math.abs(next-fitScale())<1e-3;apply();
  }
  const points=new Map();let start=null,moved=false,lastTap=0;
  const local=e=>{const r=stage.getBoundingClientRect();return{x:e.clientX-r.left,y:e.clientY-r.top}};
  stage.addEventListener('wheel',e=>{e.preventDefault();const p=local(e);zoomTo(v.scale*Math.exp(-e.deltaY*(e.ctrlKey?.01:.0018)),p.x,p.y)},{passive:false});
  stage.addEventListener('pointerdown',e=>{
    if(e.button!==0||e.target.closest('button,a'))return;
    try{stage.setPointerCapture(e.pointerId)}catch{}points.set(e.pointerId,local(e));moved=false;
    const ps=[...points.values()];
    start=ps.length===2?{d:Math.hypot(ps[0].x-ps[1].x,ps[0].y-ps[1].y),scale:v.scale,cx:(ps[0].x+ps[1].x)/2,cy:(ps[0].y+ps[1].y)/2,x:v.x,y:v.y}:{x:v.x,y:v.y,px:ps[0].x,py:ps[0].y,t:performance.now(),fit:v.fit};
    stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove',e=>{
    if(!points.has(e.pointerId)||!start)return;points.set(e.pointerId,local(e));
    const ps=[...points.values()];
    if(ps.length===2&&start.d){
      const d=Math.hypot(ps[0].x-ps[1].x,ps[0].y-ps[1].y),cx=(ps[0].x+ps[1].x)/2,cy=(ps[0].y+ps[1].y)/2;
      v.x=start.x;v.y=start.y;v.scale=start.scale;zoomTo(start.scale*d/start.d,start.cx,start.cy);v.x+=cx-start.cx;v.y+=cy-start.cy;moved=true;apply();
    }else if(ps.length===1&&start.px!==undefined){
      const dx=ps[0].x-start.px,dy=ps[0].y-start.py;if(Math.hypot(dx,dy)>4)moved=true;
      // At fit scale a sideways drag follows the finger, then flings or springs back.
      if(start.fit&&opts.swipe){img.style.transform=`translate(${v.x+dx}px,${v.y}px) scale(${v.scale})`}
      else{v.x=start.x+dx;v.y=start.y+dy;apply()}
    }
  });
  function up(e){
    if(!points.has(e.pointerId))return;const at=points.get(e.pointerId);points.delete(e.pointerId);
    try{stage.releasePointerCapture(e.pointerId)}catch{}
    if(points.size){const p=[...points.values()][0];start={x:v.x,y:v.y,px:p.x,py:p.y,t:performance.now(),fit:false};return}
    stage.classList.remove('dragging');
    const s=start;start=null;if(!s||s.px===undefined){apply();return}
    const dx=at.x-s.px,dt=performance.now()-s.t;
    if(s.fit&&opts.swipe&&e.type==='pointerup'&&Math.abs(dx)>Math.max(60,stage.clientWidth*.18)&&dt<700){if(opts.swipe(dx<0?1:-1)!==false)return}
    apply();
    if(!moved&&e.type==='pointerup'){
      const now=performance.now();
      if(now-lastTap<320){lastTap=0;if(v.fit)zoomTo(Math.max(1,fitScale()*2.5),at.x,at.y);else fit()}
      else{lastTap=now;opts.tap?.(e)}
    }
  }
  stage.addEventListener('pointerup',up);stage.addEventListener('pointercancel',up);
  new ResizeObserver(()=>{if(img.naturalWidth||opts.width)v.fit?fit():apply()}).observe(stage);
  return{view:v,fit,apply,zoomTo,zoomBy:f=>zoomTo(v.scale*f),actual:()=>zoomTo(1),fitScale};
}
document.readyState==='loading'?document.addEventListener('DOMContentLoaded',()=>hydrate()):hydrate();
return{$,el,icon,hydrate,theme,host,popover,panzoom,ago,size,day,time,pad,calm,put,rows};
})();
