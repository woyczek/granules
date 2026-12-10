/* Granules: adresse du poêle (Base Adresse Nationale), température extérieure et historique Open-Meteo.
 * - Température instantanée : un appel léger après l'affichage, cache 15 min, jamais bloquant.
 * - Historique : jours où le feu ou les radiateurs étaient allumés, plus WIN jours éteints de part et d'autre.
 *   Cache local par poêle (gr_meteo_<id>) ; si la synchro GitHub est configurée, miroir meteo/<id>.json.
 *   Récupéré sur geste utilisateur (choix d'adresse ou bouton), jamais au démarrage.
 * - Affichage : une couche en pixels, calée sur le SVG du graphe Évolution, dans les 4 vues.
 *   Médiane en trait plein, min et max en pointillés. Pas de déformation : la couche a la taille réelle du SVG.
 */
(function(){
  'use strict';
  const $=id=>document.getElementById(id), DAY=864e5, SM=7, WIN=3, STALE=24*3600e3;
  const TEMP='#2f9e44';          // vert de la charte (--ok) ; SVG ne résout pas var()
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
  // Une seule source de vérité : le cache du stockage. Chaque étape le relit, rien n'est gardé en mémoire.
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
        if(!synced)return done(cache,'enregistrée sur cet appareil.');
        const same=remote&&remote.lat===c.lat&&remote.lon===c.lon&&Object.keys(remote.days||{}).length===Object.keys(cache.days).length;
        if(same)return done(cache,'déjà à jour sur GitHub.');
        setStatus('Envoi sur GitHub…');
        const body={message:'Météo '+stoveId()+' '+new Date().toLocaleDateString('fr-FR'),content:b64enc(JSON.stringify(cache))};
        if(sha)body.sha=sha;
        const put2=await gh(cfg,'PUT',body,path);
        if(put2.status===200||put2.status===201)return done(cache,'synchronisée sur GitHub.');
        if(put2.status!==409&&put2.status!==422)throw Error('GitHub a répondu '+put2.status);
        // conflit : on relit le distant et on recommence avec le local déjà complété
      }
      throw Error('conflit persistant, réessaie');
    }catch(e){setStatus('Mise à jour impossible : '+e.message)}
    finally{busy=false;updateChartStatus();updateCacheInfo();scheduleDraw()}
  }
  function done(cache,where){
    setStatus('Historique à jour, '+where);
    updateCacheInfo();scheduleDraw();
  }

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
    const hist=busy?'historique en cours de mise à jour…'
      :n?`${n} jours de température (feu ou radiateurs, ±${WIN} j) · médiane en trait plein, min et max en pointillés`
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
    // Chaînes : setSetting (index.html) ignore les nombres négatifs ou nuls.
    saveSetting('weatherAddress',label);saveSetting('weatherLat',String(lat));saveSetting('weatherLon',String(lon));
    $('weatherAddress').value=label;$('weatherSuggestions').replaceChildren();
    $('weatherSelected').textContent=`Lieu enregistré : ${label}`;
    nowTemp=null;updateCacheInfo();refreshNow();updateHistory();
  }

  /* ---------- Couche sur le graphe Évolution ---------- */
  // Mois affichés par le graphe : même logique que index.html (chartAire, renderChart).
  function firstSacTs(){
    const s=(stoveData().events||[]).filter(e=>e.t==='sac'&&!e.del).map(e=>e.ts);
    return s.length?Math.min(...s):null;
  }
  function seasonStartYear(ts){const d=new Date(ts);return d.getMonth()>=SM?d.getFullYear():d.getFullYear()-1}
  // Retourne des séries : {x:[...], keys:[...]} alignées sur les colonnes du graphe.
  function layoutSeries(svgW){
    const now=Date.now(), first=firstSacTs();
    if(first==null)return [];
    if(typeof cview!=='undefined'&&cview==='aire'){
      const start=new Date(first);start.setDate(1);start.setHours(0,0,0,0);
      const keys=[],x=[];
      for(let d=new Date(start.getFullYear(),start.getMonth(),1), i=0; +d<=now; d=new Date(d.getFullYear(),d.getMonth()+1,1), i++){
        keys.push(monthKey(d.getFullYear(),d.getMonth()));x.push(18+i*46);
      }
      return [{x,keys,solid:true}];
    }
    const gw=(svgW-6)/12, curY=seasonStartYear(now), firstY=seasonStartYear(first);
    const out=[];
    for(let y=Math.max(firstY,curY-2);y<=curY;y++){
      const keys=[],x=[];
      for(let i=0;i<12;i++){
        const m=(SM+i)%12, yy=y+(SM+i>11?1:0);
        keys.push(monthKey(yy,m));x.push(3+gw*i+gw/2);
      }
      out.push({x,keys,solid:y===curY});
    }
    return out;
  }
  // Par mois : médiane des moyennes journalières, min des minima, max des maxima.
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
      out.set(mk,{med:median(g.means),min:g.mins.length?Math.min(...g.mins):null,max:g.maxs.length?Math.max(...g.maxs):null});
    }
    return out;
  }
  function removeLayers(){document.querySelectorAll('#chart .wxLayer').forEach(n=>n.remove())}
  function draw(){
    removeLayers();
    const chart=$('chart');if(!chart)return;
    const svg=[...chart.querySelectorAll('svg[viewBox]')].sort((a,b)=>b.viewBox.baseVal.width-a.viewBox.baseVal.width)[0];
    if(!svg)return;
    if(roObs){roObs.disconnect();roObs.observe(svg)}
    const cache=localCache(), vals=monthly(cache);
    updateChartStatus();
    if(!vals.size||!coords())return;
    const r=svg.getBoundingClientRect();if(!r.width||!r.height)return;
    const vb=svg.viewBox.baseVal, sx=r.width/vb.width, sy=r.height/vb.height;
    const series=layoutSeries(vb.width);
    const all=series.flatMap(s=>s.keys.map(k=>vals.get(k)).filter(Boolean).flatMap(v=>[v.med,v.min,v.max]).filter(Number.isFinite));
    if(!all.length)return;
    let lo=Math.floor(Math.min(...all)/5)*5, hi=Math.ceil(Math.max(...all)/5)*5; if(hi-lo<10)hi=lo+10;
    const Y=v=>(PT+(HV-PT-PB)*(1-(v-lo)/(hi-lo)))*sy;
    const X=x=>x*sx;
    const W=r.width, Hpx=r.height;
    let body='';
    for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4;body+=`<text x="${W-2}" y="${Y(v)+3}" text-anchor="end" font-size="10" fill="${TEMP}">${Math.round(v)}°</text>`}
    series.forEach(s=>{
      const op=s.solid?1:.4;
      const pts=s.keys.map((k,i)=>{const v=vals.get(k);return v?{x:X(s.x[i]),med:v.med,min:v.min,max:v.max}:null});
      // trois tracés : médiane (plein), min et max (pointillés)
      const line=(prop,dash)=>{
        const p=pts.filter(q=>q&&Number.isFinite(q[prop]));
        if(p.length<1)return '';
        const d=p.map((q,i)=>`${i?'L':'M'}${q.x},${Y(q[prop])}`).join(' ');
        return `<path d="${d}" fill="none" stroke="${TEMP}" stroke-width="${dash?1.4:2.4}" stroke-dasharray="${dash||''}" stroke-linejoin="round" stroke-linecap="round" opacity="${op*(dash?.7:1)}"/>`;
      };
      body+=line('min','4 3')+line('max','4 3')+line('med','');
      pts.forEach(q=>{if(q&&Number.isFinite(q.med))body+=`<circle cx="${q.x}" cy="${Y(q.med)}" r="2.6" fill="${TEMP}" opacity="${op}"/>`});
    });
    const layer=document.createElement('div');
    layer.className='wxLayer';
    const host=svg.parentElement;
    host.style.position='relative';
    layer.style.cssText=`position:absolute;left:${svg.offsetLeft}px;top:${svg.offsetTop}px;width:${W}px;height:${Hpx}px;pointer-events:none;overflow:hidden`;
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
