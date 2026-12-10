/* Granules: adresse du poêle (Base Adresse Nationale), température extérieure et historique Open-Meteo.
 * - Température instantanée : un appel léger après l'affichage, cache 15 min, jamais bloquant.
 * - Historique : jours où le feu ou les radiateurs étaient allumés, plus WIN jours de part et d'autre.
 *   Cache local par poêle (gr_meteo_<id>) ; si la synchro GitHub est configurée, miroir meteo/<id>.json.
 *   Récupéré sur geste utilisateur (choix d'adresse ou bouton), jamais au démarrage.
 * - Affichage : une couche en pixels, calée sur le SVG du graphe Évolution, dans les 4 vues.
 *   Deux granularités : « Par mois » (médiane et moyenne des moyennes journalières, min, max)
 *   et « Par jour » (moyenne, min et max de chaque jour, placés dans leur mois).
 */
(function(){
  'use strict';
  const $=id=>document.getElementById(id), DAY=864e5, SM=7, WIN=30, STALE=24*3600e3, GK='gr_wx_gran';
  const PT=14, PB=24, HV=200;    // marges du graphe Évolution (unités du viewBox)
  const parse=k=>{try{return JSON.parse(localStorage.getItem(k))}catch(_){return null}};
  const put=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
  const pad=n=>String(n).padStart(2,'0');
  const keyOf=ts=>{const d=new Date(ts);return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`};
  const dateOf=k=>{const [y,m,d]=k.split('-').map(Number);return new Date(y,m-1,d,12)};
  const monthKey=(y,m)=>`${y}-${pad(m+1)}`;
  const num=v=>v==null||v===''?NaN:Number(v);
  const validCoord=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a)<=90&&Math.abs(b)<=180;
  const b64enc=s=>btoa(unescape(encodeURIComponent(s)));
  const b64dec=s=>decodeURIComponent(escape(atob(s.replace(/\s/g,''))));
  const fmt=t=>t.toFixed(1).replace('.',',');
  const median=a=>{const s=[...a].sort((x,y)=>x-y),n=s.length;return n%2?s[(n-1)/2]:(s[n/2-1]+s[n/2])/2};
  const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;

  let chartTimer=0, hookedChart=null, addressTimer=0, addressRequest=0, busy=false, nowTemp=null, roObs=null;

  /* ---------- Réglages du poêle courant ---------- */
  function cfgNow(){return parse('gr_cfg')||{}}
  function stoveId(){return cfgNow().cur||'main'}
  function stoveDataKey(){const id=stoveId();return id==='main'?'gr_data':'gr_data_'+id}
  function stoveData(){return parse(stoveDataKey())||{events:[],settings:{}}}
  function settings(){return stoveData().settings||{}}
  function coords(){const s=settings(),lat=num(s.weatherLat),lon=num(s.weatherLon);return validCoord(lat,lon)?{lat,lon}:null}
  function saveSetting(k,v){
    if(typeof setSetting==='function'){setSetting(k,v);return}
    const key=stoveDataKey(), d=parse(key)||{events:[],settings:{}};
    d.settings=d.settings||{};d.settings[k]=v;d.settings.u=Date.now();put(key,d);
  }
  const gran=()=>localStorage.getItem(GK)==='day'?'day':'month';

  /* ---------- Jours cibles ---------- */
  // Jours avec feu ou radiateurs allumés (le feu : chaque événement vaut jusqu'au suivant).
  function heatingDays(data){
    const ev=(data.events||[]).filter(e=>!e.del).sort((a,b)=>a.ts-b.ts), spans=[], now=Date.now();
    const fe=ev.filter(e=>e.t==='feu');
    fe.forEach((e,i)=>{if(e.k!=='off')spans.push([e.ts,fe[i+1]?fe[i+1].ts:now])});
    let start=null;
    ev.filter(e=>e.t==='on'||e.t==='off').forEach(e=>{
      if(e.t==='on'&&start===null)start=e.ts;
      else if(e.t==='off'&&start!==null){spans.push([start,e.ts]);start=null}
    });
    if(start!==null)spans.push([start,now]);
    const days=new Set();
    for(const [a,b] of spans){
      const d=new Date(a);d.setHours(12,0,0,0);
      for(let t=+d;t<=b+12*3600e3;){days.add(keyOf(t));t+=DAY}
    }
    return days;
  }
  // Jours chauffés, élargis de WIN jours de part et d'autre, passés uniquement.
  function targetDays(){
    const today=keyOf(Date.now()), out=new Set();
    for(const k of heatingDays(stoveData())){
      const d=dateOf(k);
      for(let o=-WIN;o<=WIN;o++){const n=new Date(d);n.setDate(n.getDate()+o);const nk=keyOf(+n);if(nk<today)out.add(nk)}
    }
    return out;
  }

  /* ---------- Cache local ---------- */
  const cacheKey=()=>'gr_meteo_'+stoveId().replace(/[^\w-]/g,'_');
  function localCache(){
    const c=coords(), cache=parse(cacheKey());
    if(!c||!cache||cache.lat!==c.lat||cache.lon!==c.lon)return {lat:c?c.lat:null,lon:c?c.lon:null,updated:0,days:{}};
    cache.days=cache.days||{};return cache;
  }
  function mergeCache(local,remote){
    const c=coords(), ok=remote&&remote.lat===c.lat&&remote.lon===c.lon;
    return {lat:c.lat,lon:c.lon,updated:0,days:{...(ok?remote.days:{}),...local.days}};
  }
  // Manquants : jours cibles absents du cache. À actualiser : les 7 derniers jours, si le cache a plus de 24 h.
  function plan(cache){
    const targets=targetDays(), today=keyOf(Date.now()), recent=keyOf(Date.now()-7*DAY);
    const missing=[...targets].filter(d=>!cache.days[d]).sort();
    const stale=Date.now()-(cache.updated||0)>STALE;
    const refresh=stale?[...targets].filter(d=>d>=recent&&d<today&&cache.days[d]).sort():[];
    return {missing, refresh, toFetch:[...new Set([...missing,...refresh])].sort()};
  }

  /* ---------- Réseau ---------- */
  async function fetchArchive(c,days){
    const url=`https://archive-api.open-meteo.com/v1/archive?latitude=${c.lat}&longitude=${c.lon}&timezone=auto`+
      `&daily=temperature_2m_mean,temperature_2m_min,temperature_2m_max&start_date=${days[0]}&end_date=${days[days.length-1]}`;
    const r=await fetch(url);if(!r.ok)throw Error('archive indisponible (HTTP '+r.status+')');
    const d=(await r.json()).daily||{}, want=new Set(days), out={};
    (d.time||[]).forEach((t,i)=>{
      const m=d.temperature_2m_mean?.[i];
      if(want.has(t)&&Number.isFinite(m))out[t]={mean:m,min:d.temperature_2m_min?.[i],max:d.temperature_2m_max?.[i]};
    });
    return out;
  }
  const remotePath=()=>`meteo/${stoveId().replace(/[^\w-]/g,'_')}.json`;
  function gh(cfg,method,body,path){
    return fetch(`https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${path}`+(method==='GET'?'?t='+Date.now():''),{
      method,cache:'no-store',
      headers:{'Authorization':'Bearer '+cfg.token,'Accept':'application/vnd.github+json'},
      body:body?JSON.stringify(body):undefined
    });
  }

  /* ---------- Historique (geste utilisateur uniquement) ---------- */
  // Une seule source de vérité : le cache stocké, relu à chaque étape.
  async function updateHistory(){
    if(busy)return;
    const c=coords();
    if(!c)return setStatus('Choisis d\'abord une adresse.');
    if(!navigator.onLine)return setStatus('Pas de réseau : à refaire plus tard.');
    busy=true;updateChartStatus();
    const cfg=cfgNow(), synced=!!(cfg.token&&cfg.owner&&cfg.repo), path=remotePath();
    try{
      let local=localCache();
      for(let attempt=0;attempt<3;attempt++){
        let remote=null, sha=null;
        if(synced){
          setStatus('Lecture du cache GitHub…');
          const g=await gh(cfg,'GET',null,path);
          if(g.status===200){const j=await g.json();sha=j.sha;remote=JSON.parse(b64dec(j.content))}
          else if(g.status!==404)throw Error('GitHub a répondu '+g.status);
        }
        const cache=mergeCache(local,remote), p=plan(cache);
        if(p.toFetch.length){
          setStatus(`Récupération de ${p.toFetch.length} jour(s)…`);
          Object.assign(cache.days,await fetchArchive(c,p.toFetch));
        }
        cache.updated=Date.now();
        put(cacheKey(),cache);                  // local d'abord : rien ne se perd si le réseau lâche
        local=cache;
        if(!synced)return done('enregistrée sur cet appareil.');
        const same=remote&&remote.lat===c.lat&&remote.lon===c.lon&&Object.keys(remote.days||{}).length===Object.keys(cache.days).length;
        if(same)return done('déjà à jour sur GitHub.');
        setStatus('Envoi sur GitHub…');
        const body={message:'Météo '+stoveId()+' '+new Date().toLocaleDateString('fr-FR'),content:b64enc(JSON.stringify(cache))};
        if(sha)body.sha=sha;
        const res=await gh(cfg,'PUT',body,path);
        if(res.status===200||res.status===201)return done('synchronisée sur GitHub.');
        if(res.status!==409&&res.status!==422)throw Error('GitHub a répondu '+res.status);
        // conflit : on relit le distant et on recommence avec le local déjà complété
      }
      throw Error('conflit persistant, réessaie');
    }catch(e){setStatus('Mise à jour impossible : '+e.message)}
    finally{busy=false;updateChartStatus();updateCacheInfo();scheduleDraw()}
  }
  function done(where){setStatus('Historique à jour, '+where)}

  /* ---------- Température extérieure instantanée ---------- */
  async function refreshNow(){
    const c=coords();if(!c){nowTemp=null;return}
    const k=`gr_now_${c.lat.toFixed(3)}_${c.lon.toFixed(3)}`, hit=parse(k);
    if(hit&&Date.now()-hit.at<15*60e3){nowTemp=hit.t;return updateChartStatus()}
    if(!navigator.onLine)return;
    const ctl=new AbortController(), timer=setTimeout(()=>ctl.abort(),3000);
    try{
      const r=await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}&current=temperature_2m`,{signal:ctl.signal});
      if(!r.ok)return;
      const t=(await r.json()).current?.temperature_2m;
      if(Number.isFinite(t)){put(k,{at:Date.now(),t});nowTemp=t;updateChartStatus()}
    }catch(_){/* silencieux : la météo ne doit jamais gêner l'app */}
    finally{clearTimeout(timer)}
  }

  /* ---------- Interface ---------- */
  function setStatus(msg){const el=$('weatherStatus');if(el)el.textContent=msg}
  function updateCacheInfo(){
    const el=$('weatherCache');if(!el)return;
    if(!coords()){el.textContent='';return}
    const cache=localCache(), n=Object.keys(cache.days).length, p=plan(cache);
    const when=cache.updated?' · mise à jour le '+new Date(cache.updated).toLocaleDateString('fr-FR'):'';
    const todo=p.missing.length?` · ${p.missing.length} jour(s) manquant(s)`:(p.refresh.length?' · à actualiser':'');
    el.textContent=(n?n+' jours en cache'+when:'Aucun historique en cache')+todo;
  }
  function updateChartStatus(){
    const el=$('weatherChartStatus');if(!el)return;
    if(!coords()){
      if(!$('weatherConfigure')){
        el.innerHTML='<span>🌡️ Température non configurée</span> <button type="button" class="btn ghost" id="weatherConfigure" style="padding:4px 10px;font-size:13px;margin-left:6px">Ajouter l’adresse</button>';
        $('weatherConfigure').addEventListener('click',()=>{if(typeof goView==='function')goView('set')});
      }
      return;
    }
    const cache=localCache(), n=Object.keys(cache.days).length;
    const now=nowTemp!=null?`Extérieur maintenant : ${fmt(nowTemp)} °C · `:'';
    const legend=gran()==='day'
      ?'par jour : moyenne (trait plein), min et max (pointillés)'
      :'par mois : médiane et moyenne (traits pleins), min et max (pointillés)';
    const hist=busy?'historique en cours de mise à jour…'
      :n?`${n} jours de température (±${WIN} j autour des jours chauffés) · ${legend}`
      :'historique à mettre à jour dans Réglages';
    const txt=`🌡️ ${now}${hist}`;
    if(el.textContent!==txt)el.textContent=txt;
    syncSeg();
  }
  function syncSeg(){document.querySelectorAll('#wxSeg button').forEach(b=>b.classList.toggle('on',b.dataset.wg===gran()))}
  function injectStyle(){
    if($('wxStyle'))return;
    const s=document.createElement('style');s.id='wxStyle';
    // Quatre verts distincts, lisibles sur fond clair et sombre (mêmes règles que l'app).
    s.textContent=':root{--wx-med:#052e16;--wx-mean:#22c55e;--wx-min:#4ade80;--wx-max:#86efac}'+
      '@media (prefers-color-scheme:dark){:root{--wx-med:#bbf7d0;--wx-mean:#4ade80;--wx-min:#22c55e;--wx-max:#15803d}}';
    document.head.appendChild(s);
  }
  function addSettings(){
    injectStyle();
    const host=$('v-set');if(host&&!$('weatherSettings')){
      host.insertAdjacentHTML('afterbegin',`<div class="card" id="weatherSettings"><div class="ttl"><span class="pas blue">°C</span>Météo extérieure</div><div class="note">Recherche l’adresse du poêle en France via la Base Adresse Nationale.</div><label for="weatherAddress">Adresse</label><input id="weatherAddress" type="search" autocomplete="street-address" placeholder="Ex. 10 rue de la Paix, Paris"><div id="weatherSuggestions" role="listbox" style="display:grid;gap:6px;margin-top:8px"></div><div class="note" id="weatherSelected"></div><button class="btn ghost wide" id="weatherUpdate" style="margin-top:8px">Mettre à jour l’historique</button><div class="note" id="weatherCache"></div><div class="note" id="weatherStatus"></div></div>`);
      const s=settings();$('weatherAddress').value=s.weatherAddress||'';
      if(coords())$('weatherSelected').textContent=s.weatherAddress?`Lieu enregistré : ${s.weatherAddress}`:'Coordonnées météo enregistrées.';
      $('weatherAddress').addEventListener('input',()=>{clearTimeout(addressTimer);const q=$('weatherAddress').value.trim();$('weatherSuggestions').replaceChildren();if(q.length<3){setStatus('Saisis au moins 3 caractères.');return}setStatus('Recherche d’adresse…');addressTimer=setTimeout(()=>searchAddress(q),350)});
      $('weatherUpdate').onclick=updateHistory;
      updateCacheInfo();
    }
    const chart=$('chart'),card=chart?.closest('.card');
    if(card&&!$('weatherChartStatus')){
      card.insertAdjacentHTML('afterend','<div class="seg" id="wxSeg" style="margin:8px 0 0"><button type="button" data-wg="month">Par mois</button><button type="button" data-wg="day">Par jour</button></div><div class="note" id="weatherChartStatus" role="status" style="padding:0 6px"></div>');
      $('wxSeg').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;localStorage.setItem(GK,b.dataset.wg);updateChartStatus();scheduleDraw()});
    }
    updateChartStatus();
  }
  async function searchAddress(q){
    const request=++addressRequest;
    try{
      const r=await fetch(`https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=5`,{headers:{Accept:'application/json'}});
      if(!r.ok)throw Error('Adresse indisponible');
      const j=await r.json();if(request!==addressRequest)return;
      const list=$('weatherSuggestions');list.replaceChildren();
      (j.features||[]).forEach(f=>{
        const label=f.properties?.label,c=f.geometry?.coordinates;if(!label||!Array.isArray(c)||c.length<2)return;
        const b=document.createElement('button');b.type='button';b.className='btn ghost';b.style.cssText='text-align:left;font-size:14px;padding:10px';b.textContent=label;
        b.onclick=()=>selectAddress(label,Number(c[1]),Number(c[0]));list.appendChild(b);
      });
      setStatus(list.childElementCount?'Choisis une adresse dans la liste.':'Aucune adresse trouvée.');
    }catch(_){if(request===addressRequest)setStatus('Service Adresse indisponible. Réessaie plus tard.')}
  }
  // Le choix d'une adresse est un geste : on récupère alors l'historique manquant.
  function selectAddress(label,lat,lon){
    if(!validCoord(lat,lon))return;
    // Chaînes : setSetting (index.html) ignore les nombres négatifs ou nuls.
    saveSetting('weatherAddress',label);saveSetting('weatherLat',String(lat));saveSetting('weatherLon',String(lon));
    $('weatherAddress').value=label;$('weatherSuggestions').replaceChildren();
    $('weatherSelected').textContent=`Lieu enregistré : ${label}`;
    nowTemp=null;updateCacheInfo();refreshNow();updateHistory();
  }

  /* ---------- Couche sur le graphe Évolution ---------- */
  function firstSacTs(){
    const s=(stoveData().events||[]).filter(e=>e.t==='sac'&&!e.del).map(e=>e.ts);
    return s.length?Math.min(...s):null;
  }
  function seasonStartYear(ts){const d=new Date(ts);return d.getMonth()>=SM?d.getFullYear():d.getFullYear()-1}
  // Colonnes du graphe, avec la même géométrie que index.html (chartAire, renderChart).
  function columns(svgW){
    const now=Date.now(), first=firstSacTs();
    if(first==null)return [];
    if(typeof cview!=='undefined'&&cview==='aire'){
      const cols=[], start=new Date(first);
      for(let d=new Date(start.getFullYear(),start.getMonth(),1), i=0; +d<=now; d=new Date(d.getFullYear(),d.getMonth()+1,1), i++){
        cols.push({x0:18+i*46-23,w:46,c:18+i*46,yy:d.getFullYear(),m:d.getMonth()});
      }
      return [{solid:true,cols}];
    }
    const gw=(svgW-6)/12, curY=seasonStartYear(now), firstY=seasonStartYear(first), out=[];
    for(let y=Math.max(firstY,curY-2);y<=curY;y++){
      const cols=[];
      for(let i=0;i<12;i++){
        const m=(SM+i)%12, yy=y+(SM+i>11?1:0);
        cols.push({x0:3+gw*i,w:gw,c:3+gw*i+gw/2,yy,m});
      }
      out.push({solid:y===curY,cols});
    }
    return out;
  }
  // Par mois : médiane et moyenne des moyennes journalières, min des minima, max des maxima.
  function monthly(cache){
    const groups=new Map();
    for(const k of Object.keys(cache.days)){
      const d=dateOf(k), mk=monthKey(d.getFullYear(),d.getMonth()), v=cache.days[k];
      let g=groups.get(mk);if(!g)groups.set(mk,g={means:[],mins:[],maxs:[]});
      if(Number.isFinite(v.mean))g.means.push(v.mean);
      if(Number.isFinite(v.min))g.mins.push(v.min);
      if(Number.isFinite(v.max))g.maxs.push(v.max);
    }
    const out=new Map();
    for(const [mk,g] of groups){
      if(!g.means.length)continue;
      out.set(mk,{med:median(g.means),mean:mean(g.means),min:g.mins.length?Math.min(...g.mins):null,max:g.maxs.length?Math.max(...g.maxs):null});
    }
    return out;
  }
  // Segments de points pour une propriété, sans relier deux séries ni deux trous.
  // Mois : un point par colonne. Jour : un point par jour, placé dans sa colonne (1 → dernier jour).
  function segments(columnsList,prop,cache,mon,granularity){
    const segs=[];
    for(const s of columnsList){
      let cur=[];
      const push=(x,v)=>{if(Number.isFinite(v))cur.push({x,v});else{if(cur.length)segs.push({pts:cur,solid:s.solid});cur=[]}};
      for(const col of s.cols){
        if(granularity==='month'){
          const g=mon.get(monthKey(col.yy,col.m));
          push(col.c,g?g[prop]:null);
        }else{
          if(prop==='med')continue;                      // pas de médiane journalière : l'archive donne déjà une moyenne
          const dim=new Date(col.yy,col.m+1,0).getDate();
          for(let dd=1;dd<=dim;dd++){
            const d=cache.days[`${monthKey(col.yy,col.m)}-${pad(dd)}`];
            push(col.x0+(dd-0.5)/dim*col.w, d?d[prop]:null);
          }
        }
      }
      if(cur.length)segs.push({pts:cur,solid:s.solid});
    }
    return segs;
  }
  function removeLayers(){document.querySelectorAll('#chart .wxLayer').forEach(n=>n.remove())}
  function draw(){
    removeLayers();
    const chart=$('chart');if(!chart)return;
    const svg=[...chart.querySelectorAll('svg[viewBox]')].sort((a,b)=>b.viewBox.baseVal.width-a.viewBox.baseVal.width)[0];
    if(!svg)return;
    if(roObs){roObs.disconnect();roObs.observe(svg)}
    const cache=localCache();
    updateChartStatus();
    if(!Object.keys(cache.days).length||!coords())return;
    const r=svg.getBoundingClientRect();if(!r.width||!r.height)return;
    const vb=svg.viewBox.baseVal, sx=r.width/vb.width, sy=r.height/vb.height;
    const g=gran(), cols=columns(vb.width), mon=monthly(cache);
    // Propriétés tracées : mois → médiane, moyenne, min, max ; jour → moyenne, min, max.
    const spec=g==='month'
      ?[{p:'med',cls:'--wx-med',w:2.6,dash:''},{p:'mean',cls:'--wx-mean',w:2,dash:''},{p:'min',cls:'--wx-min',w:1.4,dash:'4 3'},{p:'max',cls:'--wx-max',w:1.4,dash:'1 3'}]
      :[{p:'mean',cls:'--wx-mean',w:2.2,dash:''},{p:'min',cls:'--wx-min',w:1.4,dash:'4 3'},{p:'max',cls:'--wx-max',w:1.4,dash:'1 3'}];
    const data=spec.map(sp=>({...sp,segs:segments(cols,sp.p,cache,mon,g)}));
    const all=data.flatMap(d=>d.segs.flatMap(s=>s.pts.map(p=>p.v)));
    if(!all.length)return;
    let lo=Math.floor(Math.min(...all)/5)*5, hi=Math.ceil(Math.max(...all)/5)*5; if(hi-lo<10)hi=lo+10;
    const Y=v=>(PT+(HV-PT-PB)*(1-(v-lo)/(hi-lo)))*sy;
    const X=x=>x*sx, W=r.width, Hpx=r.height;
    let body='';
    for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4;body+=`<text x="${W-2}" y="${Y(v)+3}" text-anchor="end" font-size="10" style="fill:var(--wx-mean)">${Math.round(v)}°</text>`}
    for(const d of data){
      for(const s of d.segs){
        const op=s.solid?1:.45;
        const path=s.pts.map((p,i)=>`${i?'L':'M'}${X(p.x)},${Y(p.v)}`).join(' ');
        body+=`<path d="${path}" fill="none" style="stroke:var(${d.cls})" stroke-width="${d.w}"${d.dash?` stroke-dasharray="${d.dash}"`:''} stroke-linejoin="round" stroke-linecap="round" opacity="${op}"/>`;
        if(g==='month'&&(d.p==='med'||d.p==='mean'))s.pts.forEach(p=>{body+=`<circle cx="${X(p.x)}" cy="${Y(p.v)}" r="2.4" style="fill:var(${d.cls})" opacity="${op}"/>`});
      }
    }
    const layer=document.createElement('div');
    layer.className='wxLayer';
    const host=svg.parentElement;
    host.style.position='relative';
    // offsetLeft/offsetTop n'existent pas sur un SVG : on part des rectangles, en tenant compte du défilement de l'hôte.
    const hr=host.getBoundingClientRect();
    const left=r.left-hr.left+host.scrollLeft-host.clientLeft, top=r.top-hr.top+host.scrollTop-host.clientTop;
    layer.style.cssText=`position:absolute;left:${left}px;top:${top}px;width:${W}px;height:${Hpx}px;pointer-events:none;overflow:hidden`;
    layer.innerHTML=`<svg width="${W}" height="${Hpx}" viewBox="0 0 ${W} ${Hpx}" style="display:block">${body}</svg>`;
    host.appendChild(layer);
  }
  function scheduleDraw(){clearTimeout(chartTimer);chartTimer=setTimeout(draw,60)}
  // Le graphe n'observe que ses enfants directs : la couche (imbriquée) ne relance pas de dessin.
  function watchChart(){
    const root=$('chart');if(!root||root===hookedChart)return;
    hookedChart=root;
    new MutationObserver(scheduleDraw).observe(root,{childList:true});
    if('ResizeObserver' in window)roObs=roObs||new ResizeObserver(scheduleDraw);
  }

  /* ---------- Démarrage : cache local uniquement, aucune requête d'historique ---------- */
  addSettings();watchChart();scheduleDraw();
  (window.requestIdleCallback||(f=>setTimeout(f,1200)))(()=>refreshNow());
  document.querySelectorAll('#segPeriod button,#segView button,#segUnit button').forEach(b=>b.addEventListener('click',()=>setTimeout(scheduleDraw,120)));
  new MutationObserver(()=>{addSettings();watchChart()}).observe(document.body,{childList:true,subtree:true});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){watchChart();scheduleDraw();refreshNow()}});
})();
