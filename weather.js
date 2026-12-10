/* Granules: adresse du poêle (Base Adresse Nationale), température extérieure et historique Open-Meteo.
 * - Température instantanée : un appel léger après l'affichage, cache 15 min, jamais bloquant.
 * - Historique : seulement les jours où le feu ou les radiateurs étaient allumés.
 *   Cache local par poêle (gr_meteo_<id>) ; si la synchro GitHub est configurée, miroir meteo/<id>.json.
 *   Récupéré sur geste utilisateur (choix d'adresse ou bouton), jamais au démarrage.
 */
(function(){
  'use strict';
  const $=id=>document.getElementById(id), DAY=864e5, NS='http://www.w3.org/2000/svg';
  // Couleur de la charte (--ok) ; les attributs SVG ne résolvent pas var(), d'où la valeur littérale.
  const TEMP='#2f9e44';
  let weather=null, nowTemp=null, busy=false, chartTimer=0, hookedChart=null, addressTimer=0, addressRequest=0;
  const parse=k=>{try{return JSON.parse(localStorage.getItem(k))}catch(_){return null}};
  const put=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
  const pad=n=>String(n).padStart(2,'0');
  const keyOf=ts=>{const d=new Date(ts);return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`};
  const monthKey=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}`;
  const num=v=>v==null||v===''?NaN:Number(v);
  const validCoord=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a)<=90&&Math.abs(b)<=180;
  const b64enc=s=>btoa(unescape(encodeURIComponent(s)));
  const b64dec=s=>decodeURIComponent(escape(atob(s.replace(/\s/g,''))));
  const fmt=t=>t.toFixed(1).replace('.',',');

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

  /* ---------- Jours avec feu ou radiateurs allumés ---------- */
  // Le feu : chaque événement « feu » vaut jusqu'au suivant. Les radiateurs : paires on/off.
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
      const d=new Date(a);d.setHours(0,0,0,0);
      for(let t=+d;t<=b;){
        days.add(keyOf(t));
        const n=new Date(t);n.setDate(n.getDate()+1);n.setHours(0,0,0,0);t=+n;
      }
    }
    return days;
  }

  /* ---------- Cache local et fusion ---------- */
  const cacheKey=()=>'gr_meteo_'+stoveId().replace(/[^\w-]/g,'_');
  // Un cache calculé pour d'autres coordonnées n'est pas réutilisable.
  function localCache(){
    const c=coords(), cache=parse(cacheKey());
    if(!c||!cache||cache.lat!==c.lat||cache.lon!==c.lon)return {lat:c?c.lat:null,lon:c?c.lon:null,updated:0,days:{}};
    cache.days=cache.days||{};return cache;
  }
  // Union des jours ; le local l'emporte. Un distant calculé pour d'autres coordonnées est ignoré.
  function mergeCache(local,remote){
    const c=coords(), ok=remote&&remote.lat===c.lat&&remote.lon===c.lon;
    return {lat:c.lat,lon:c.lon,updated:0,days:{...(ok?remote.days:{}),...local.days}};
  }
  // Jours chauffés, passés, absents du cache, ou des 7 derniers jours (l'archive a du retard).
  function neededDays(cache){
    const today=keyOf(Date.now()), recent=keyOf(Date.now()-7*DAY);
    return [...heatingDays(stoveData())].filter(d=>d<today&&(!cache.days[d]||d>=recent)).sort();
  }
  function weatherFrom(cache){
    if(!cache)return null;
    const ks=Object.keys(cache.days).sort();
    return {time:ks,mean:ks.map(k=>cache.days[k].mean),min:ks.map(k=>cache.days[k].min),max:ks.map(k=>cache.days[k].max)};
  }

  /* ---------- Réseau ---------- */
  async function fetchArchive(c,days){
    const url=`https://archive-api.open-meteo.com/v1/archive?latitude=${c.lat}&longitude=${c.lon}&timezone=auto`+
      `&daily=temperature_2m_mean,temperature_2m_min,temperature_2m_max&start_date=${days[0]}&end_date=${days[days.length-1]}`;
    const r=await fetch(url);if(!r.ok)throw Error('archive indisponible');
    const d=(await r.json()).daily||{}, out={};
    (d.time||[]).forEach((t,i)=>{
      const m=d.temperature_2m_mean?.[i];
      if(Number.isFinite(m))out[t]={mean:m,min:d.temperature_2m_min?.[i],max:d.temperature_2m_max?.[i]};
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
  async function updateHistory(){
    if(busy)return;
    const c=coords();
    if(!c)return setStatus('Choisis d\'abord une adresse.');
    if(!navigator.onLine)return setStatus('Pas de réseau : à refaire plus tard.');
    const cfg=cfgNow(), synced=!!(cfg.token&&cfg.owner&&cfg.repo), path=remotePath();
    busy=true;setStatus('Mise à jour de l\'historique…');updateChartStatus();
    try{
      let local=localCache();
      for(let attempt=0;attempt<3;attempt++){
        let remote=null, sha=null;
        if(synced){
          const g=await gh(cfg,'GET',null,path);
          if(g.status===200){const j=await g.json();sha=j.sha;remote=JSON.parse(b64dec(j.content))}
          else if(g.status!==404)throw Error('GitHub a répondu '+g.status);
        }
        const cache=mergeCache(local,remote), missing=neededDays(cache);
        if(missing.length)Object.assign(cache.days,await fetchArchive(c,missing));
        cache.updated=Date.now();
        put(cacheKey(),cache);                       // local d'abord : rien ne se perd si le réseau lâche
        local=cache;
        if(!synced)return done(cache,'enregistré sur cet appareil.');
        const same=remote&&remote.lat===c.lat&&remote.lon===c.lon&&Object.keys(remote.days||{}).length===Object.keys(cache.days).length;
        if(same)return done(cache,'déjà à jour sur GitHub.');
        const body={message:'Météo '+stoveId()+' '+new Date().toLocaleDateString('fr-FR'),content:b64enc(JSON.stringify(cache))};
        if(sha)body.sha=sha;
        const p=await gh(cfg,'PUT',body,path);
        if(p.status===200||p.status===201)return done(cache,'synchronisé sur GitHub.');
        if(p.status!==409&&p.status!==422)throw Error('GitHub a répondu '+p.status);
        // conflit : on relit le distant et on recommence avec le local déjà complété
      }
      throw Error('conflit, réessaie');
    }catch(e){setStatus('Mise à jour impossible : '+e.message)}
    finally{busy=false;updateChartStatus()}
  }
  function done(cache,where){
    weather=weatherFrom(cache);
    setStatus('Historique à jour : '+where);
    updateCacheInfo();scheduleDraw();
  }

  /* ---------- Température extérieure instantanée ---------- */
  async function refreshNow(){
    const c=coords();if(!c)return;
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
    const cache=localCache(), n=Object.keys(cache.days).length, todo=neededDays(cache).length;
    const when=cache.updated?' · mise à jour le '+new Date(cache.updated).toLocaleDateString('fr-FR'):'';
    el.textContent=(n?n+' jours en cache'+when:'Aucun historique en cache')+(todo?' · '+todo+' jour(s) à récupérer':'');
  }
  function updateChartStatus(){
    const el=$('weatherChartStatus');if(!el)return;
    // Ne réécrire que si le texte change : cette fonction est appelée depuis un observer sur le body.
    if(!coords()){
      if(!$('weatherConfigure')){
        el.innerHTML='<span>🌡️ Température non configurée</span> <button type="button" class="btn ghost" id="weatherConfigure" style="padding:4px 10px;font-size:13px;margin-left:6px">Ajouter l’adresse</button>';
        $('weatherConfigure').addEventListener('click',()=>{if(typeof goView==='function')goView('set')});
      }
      return;
    }
    const now=nowTemp!=null?`Extérieur maintenant : ${fmt(nowTemp)} °C · `:'';
    const hist=busy?'historique en cours de mise à jour…':weather&&weather.time.length
      ?`historique : ${weather.time.length} jours avec feu ou radiateurs allumés`
      :'historique à mettre à jour dans Réglages';
    const txt=`🌡️ ${now}${hist}`;
    if(el.textContent!==txt)el.textContent=txt;
  }
  function addSettings(){
    const host=$('v-set');if(host&&!$('weatherSettings')){
      host.insertAdjacentHTML('afterbegin',`<div class="card" id="weatherSettings"><div class="ttl"><span class="pas blue">°C</span>Météo extérieure</div><div class="note">Recherche l’adresse du poêle en France via la Base Adresse Nationale.</div><label for="weatherAddress">Adresse</label><input id="weatherAddress" type="search" autocomplete="street-address" placeholder="Ex. 10 rue de la Paix, Paris"><div id="weatherSuggestions" role="listbox" style="display:grid;gap:6px;margin-top:8px"></div><div class="note" id="weatherSelected"></div><button class="btn ghost wide" id="weatherUpdate" style="margin-top:8px">Mettre à jour l’historique</button><div class="note" id="weatherCache"></div><div class="note" id="weatherStatus"></div></div>`);
      const s=settings();$('weatherAddress').value=s.weatherAddress||'';
      if(coords())$('weatherSelected').textContent=s.weatherAddress?`Lieu enregistré : ${s.weatherAddress}`:'Coordonnées météo enregistrées.';
      $('weatherAddress').addEventListener('input',()=>{clearTimeout(addressTimer);const q=$('weatherAddress').value.trim();$('weatherSuggestions').replaceChildren();if(q.length<3){setStatus('Saisis au moins 3 caractères.');return}setStatus('Recherche d’adresse…');addressTimer=setTimeout(()=>searchAddress(q),350)});
      $('weatherUpdate').onclick=updateHistory;
      updateCacheInfo();
    }
    const chart=$('chart'),card=chart?.closest('.card');
    if(card&&!$('weatherChartStatus'))card.insertAdjacentHTML('afterend','<div class="note" id="weatherChartStatus" role="status" style="padding:0 6px"></div>');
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
    // Chaînes : setSetting (index.html) ignore les nombres négatifs ou nuls, ce qui perdait les longitudes ouest et 0.
    saveSetting('weatherAddress',label);saveSetting('weatherLat',String(lat));saveSetting('weatherLon',String(lon));
    $('weatherAddress').value=label;$('weatherSuggestions').replaceChildren();
    $('weatherSelected').textContent=`Lieu enregistré : ${label}`;
    weather=weatherFrom(localCache());nowTemp=null;
    updateCacheInfo();refreshNow();updateHistory();
  }

  /* ---------- Dessin sur le graphe Évolution ---------- */
  function byMonth(){
    const m=new Map();if(!weather)return m;
    for(let i=0;i<weather.time.length;i++){
      const d=new Date(`${weather.time[i]}T12:00:00`),k=monthKey(d);
      let x=m.get(k);if(!x)m.set(k,x={sum:0,n:0,min:Infinity,max:-Infinity});
      const a=weather.mean[i],lo=weather.min[i],hi=weather.max[i];
      if(Number.isFinite(a)){x.sum+=a;x.n++}
      if(Number.isFinite(lo))x.min=Math.min(x.min,lo);
      if(Number.isFinite(hi))x.max=Math.max(x.max,hi);
    }
    return m;
  }
  function chartSvg(){const root=$('chart');if(!root)return null;return [...root.querySelectorAll('svg[viewBox]')].filter(s=>s.viewBox.baseVal.width>100).sort((a,b)=>b.viewBox.baseVal.width-a.viewBox.baseVal.width)[0]||null}
  function draw(){
    const svg=chartSvg();if(!svg||!weather)return;
    svg.querySelector('#weatherOverlay')?.remove();
    const vb=svg.viewBox.baseVal,W=vb.width,H=vb.height,group=document.createElementNS(NS,'g');
    group.id='weatherOverlay';group.setAttribute('pointer-events','none');
    const data=byMonth(),points=[];
    if(typeof cview!=='undefined'&&cview==='aire'){
      const list=typeof sacs==='function'?sacs():[];if(!list.length)return;
      const first=new Date(list[0].ts);first.setDate(1);const count=Math.max(1,Math.round((W-16)/46));
      for(let i=0;i<count;i++){const d=new Date(first.getFullYear(),first.getMonth()+i,1),v=data.get(monthKey(d));if(v?.n)points.push({x:18+i*46+23,mean:v.sum/v.n,min:v.min,max:v.max})}
    }else{
      const now=new Date(),sy=now.getMonth()>=7?now.getFullYear():now.getFullYear()-1,gw=(W-6)/12;
      for(let i=0;i<12;i++){const m=(7+i)%12,y=sy+(7+i>=12?1:0),v=data.get(`${y}-${pad(m+1)}`);if(v?.n)points.push({x:3+gw*i+gw/2,mean:v.sum/v.n,min:v.min,max:v.max})}
    }
    if(!points.length){updateChartStatus();return}
    const vals=points.flatMap(p=>[p.mean,p.min,p.max].filter(Number.isFinite));
    let lo=Math.floor(Math.min(...vals)/5)*5,hi=Math.ceil(Math.max(...vals)/5)*5;if(hi-lo<5)hi=lo+5;
    const top=14,bottom=H-28,y=t=>top+(hi-t)/(hi-lo)*(bottom-top);
    for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4,t=document.createElementNS(NS,'text');t.setAttribute('x',W-2);t.setAttribute('y',y(v)+3);t.setAttribute('text-anchor','end');t.setAttribute('fill',TEMP);t.setAttribute('font-size','9');t.textContent=`${Math.round(v)}°`;group.appendChild(t)}
    if(points.length>1&&points.every(p=>Number.isFinite(p.min)&&Number.isFinite(p.max))){
      const d=points.map((p,i)=>`${i?'L':'M'}${p.x},${y(p.max)}`).join(' ')+' '+points.slice().reverse().map(p=>`L${p.x},${y(p.min)}`).join(' ')+' Z';
      const a=document.createElementNS(NS,'path');a.setAttribute('d',d);a.setAttribute('fill',TEMP);a.setAttribute('opacity','.16');group.appendChild(a);
    }
    const line=points.filter(p=>Number.isFinite(p.mean));
    if(line.length){
      const p=document.createElementNS(NS,'path');p.setAttribute('d',line.map((v,i)=>`${i?'L':'M'}${v.x},${y(v.mean)}`).join(' '));p.setAttribute('fill','none');p.setAttribute('stroke',TEMP);p.setAttribute('stroke-width','3');p.setAttribute('stroke-linecap','round');p.setAttribute('stroke-linejoin','round');group.appendChild(p);
      for(const v of line){const c=document.createElementNS(NS,'circle');c.setAttribute('cx',v.x);c.setAttribute('cy',y(v.mean));c.setAttribute('r','3.5');c.setAttribute('fill',TEMP);c.setAttribute('stroke','#fff');c.setAttribute('stroke-width','1.2');group.appendChild(c)}
    }
    svg.appendChild(group);
    const leg=$('chartLeg');if(leg&&!leg.querySelector('.weatherLegend'))leg.insertAdjacentHTML('beforeend',`<span class="weatherLegend"><i class="dot" style="background:${TEMP}"></i>Température moyenne (°C), plage min/max</span>`);
    updateChartStatus();
  }
  function scheduleDraw(){clearTimeout(chartTimer);chartTimer=setTimeout(draw,100)}
  // Le graphe n'observe que ses enfants directs : notre overlay (dans le svg) ne relance pas de dessin.
  function watchChart(){const root=$('chart');if(!root||root===hookedChart)return;hookedChart=root;new MutationObserver(scheduleDraw).observe(root,{childList:true})}

  /* ---------- Démarrage : cache local uniquement, aucune requête d'historique ---------- */
  addSettings();watchChart();
  weather=weatherFrom(localCache());scheduleDraw();
  (window.requestIdleCallback||(f=>setTimeout(f,1200)))(()=>refreshNow());
  document.querySelectorAll('#segPeriod button,#segView button,#segUnit button').forEach(b=>b.addEventListener('click',()=>setTimeout(scheduleDraw,120)));
  new MutationObserver(()=>{addSettings();watchChart()}).observe(document.body,{childList:true,subtree:true});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){watchChart();scheduleDraw();refreshNow()}});
})();
