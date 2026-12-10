/* Granules: adresse du poêle (Base Adresse Nationale), température extérieure et historique Open-Meteo.
 * - Température instantanée : un appel léger après l'affichage, cache 15 min, jamais bloquant.
 * - Historique : jours où le feu ou les radiateurs étaient allumés, plus WIN jours de part et d'autre.
 *   Cache local par poêle (gr_meteo_<id>) ; si la synchro GitHub est configurée, miroir meteo/<id>.json.
 *   Récupéré sur geste utilisateur (choix d'adresse ou bouton), jamais au démarrage.
 * - Affichage, sur deux graphes :
 *   · Évolution : une couche par mois (médiane et moyenne en traits pleins, min et max en pointillés).
 *   · Suivi des allumages : grWeatherFeu(svg, bornes) appelé par index.html ; une valeur par barre
 *     (jour, semaine ou mois selon la bascule de ce graphe).
 *   La couche est en pixels, calée sur le rectangle réel du SVG (matrice écran du SVG).
 */
(function(){
  'use strict';
  const $=id=>document.getElementById(id), DAY=864e5, SM=7, WIN=30, STALE=24*3600e3;
  const PT=14, PB=24;            // marges du graphe Évolution (unités du viewBox, hauteur 200)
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
  // Quatre nuances de vert, lisibles sur fond clair et sombre.
  const STYLE=[
    {p:'med', cls:'--wx-med', w:2.6, dash:'',    dot:true},
    {p:'mean',cls:'--wx-mean',w:2,   dash:'',    dot:true},
    {p:'min', cls:'--wx-min', w:1.4, dash:'4 3', dot:false},
    {p:'max', cls:'--wx-max', w:1.4, dash:'1 3', dot:false}
  ];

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
  // Jours chauffés, élargis de WIN jours de part et d'autre, jusqu'à aujourd'hui.
  function targetDays(){
    const today=keyOf(Date.now()), out=new Set();
    for(const k of heatingDays(stoveData())){
      const d=dateOf(k);
      for(let o=-WIN;o<=WIN;o++){const n=new Date(d);n.setDate(n.getDate()+o);const nk=keyOf(+n);if(nk<=today)out.add(nk)}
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
  // Passé (veille et avant) : une entrée journalière, stockée une fois, jamais refaite.
  // Aujourd'hui : rafraîchi à chaque geste (horaire), car la journée n'est pas finie.
  // À actualiser : les 7 derniers jours passés, si le cache a plus de 24 h (retard de l'archive).
  function plan(cache){
    const targets=targetDays(), today=keyOf(Date.now()), recent=keyOf(Date.now()-7*DAY);
    const past=[...targets].filter(d=>d<today).sort();
    const missing=past.filter(d=>!cache.days[d]);
    const stale=Date.now()-(cache.updated||0)>STALE;
    const refresh=stale?past.filter(d=>d>=recent&&cache.days[d]):[];
    const toFetch=[...new Set([...missing,...refresh])].sort();
    return {missing, refresh, toFetch, today:targets.has(today)};
  }

  /* ---------- Réseau ---------- */
  // Passé : archive quotidienne (moyenne, min, max). Pas de médiane sans l'horaire.
  async function fetchArchive(c,days){
    const url=`https://archive-api.open-meteo.com/v1/archive?latitude=${c.lat}&longitude=${c.lon}&timezone=auto`+
      `&daily=temperature_2m_mean,temperature_2m_min,temperature_2m_max&start_date=${days[0]}&end_date=${days[days.length-1]}`;
    const r=await fetch(url);if(!r.ok)throw Error('archive indisponible (HTTP '+r.status+')');
    const j=(await r.json()).daily||{}, out={};
    (j.time||[]).forEach((d,i)=>{
      const m=j.temperature_2m_mean?.[i], lo=j.temperature_2m_min?.[i], hi=j.temperature_2m_max?.[i];
      if(Number.isFinite(m))out[d]={med:null,mean:m,min:Number.isFinite(lo)?lo:null,max:Number.isFinite(hi)?hi:null};
    });
    return out;
  }
  // Aujourd'hui : relevés horaires déjà passés (médiane, moyenne, min, max).
  async function fetchToday(c){
    const url=`https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}&timezone=auto`+
      `&hourly=temperature_2m&forecast_days=1`;
    const r=await fetch(url);if(!r.ok)throw Error('météo indisponible (HTTP '+r.status+')');
    const h=(await r.json()).hourly||{}, today=keyOf(Date.now()), now=Date.now(), vs=[];
    (h.time||[]).forEach((t,i)=>{
      const v=h.temperature_2m?.[i];
      if(t.slice(0,10)===today && Number.isFinite(v) && +new Date(t)<=now)vs.push(v);
    });
    if(!vs.length)return null;
    return {med:median(vs),mean:mean(vs),min:Math.min(...vs),max:Math.max(...vs)};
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
        const cache=mergeCache(local,remote);
        // Rotation : on retire les jours hors champ (plus de chauffe ni de marge de WIN jours).
        const field=targetDays();
        for(const k of Object.keys(cache.days))if(!field.has(k))delete cache.days[k];
        const p=plan(cache);
        if(p.toFetch.length){
          setStatus(`Récupération de ${p.toFetch.length} jour(s)…`);
          Object.assign(cache.days,await fetchArchive(c,p.toFetch));
        }
        if(p.today){
          setStatus('Température du jour…');
          const t=await fetchToday(c);
          if(t)cache.days[keyOf(Date.now())]=t;
        }
        cache.updated=Date.now();
        put(cacheKey(),cache);                  // local d'abord : rien ne se perd si le réseau lâche
        local=cache;
        if(!synced)return done('enregistrée sur cet appareil.');
        const same=remote&&remote.lat===c.lat&&remote.lon===c.lon&&Object.keys(remote.days||{}).length===Object.keys(cache.days).length;
        if(same&&!p.toFetch.length&&!p.today)return done('déjà à jour sur GitHub.');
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
    finally{busy=false;updateChartStatus();updateCacheInfo();refreshCharts()}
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
  // Tuile « extérieur » du 4e bloc de l'accueil : icône thermomètre et chiffre, ou tiret sans adresse.
  const THERMO='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-2px"><path d="M14 14.76V4.5a2.5 2.5 0 0 0-5 0v10.26a4.5 4.5 0 1 0 5 0z"/></svg>';
  function showHome(){
    const el=$('wxTileN'), tile=$('wxTile');if(!el||!tile)return;
    if(!coords()){
      if(el.dataset.v!=='–'){el.dataset.v='–';el.textContent='–'}
      tile.onclick=()=>{if(typeof goView==='function')goView('set')};
      return;
    }
    tile.onclick=null;
    if(nowTemp==null){if(el.dataset.v!=='–'){el.dataset.v='–';el.textContent='–'}return}
    const txt=Math.round(nowTemp)+'°';
    // Comparer à un attribut : textContent ne reflète pas l'icône, et une réécriture déclencherait l'observer du body en boucle.
    if(el.dataset.v!==txt){el.dataset.v=txt;el.innerHTML=THERMO+' '+txt}
  }
  function updateChartStatus(){
    showHome();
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
      :n?`${n} jours de température (±${WIN} j autour des jours chauffés) · médiane et moyenne (traits pleins), min et max (pointillés)`
      :'historique à mettre à jour dans Réglages';
    const txt=`🌡️ ${now}${hist}`;
    if(el.textContent!==txt)el.textContent=txt;
  }
  function injectStyle(){
    if($('wxStyle'))return;
    const s=document.createElement('style');s.id='wxStyle';
    s.textContent=':root{--wx-med:#2f4f3c;--wx-mean:#5d8a6e;--wx-min:#9dbba8;--wx-max:#c3d9cb}'+
      '@media (prefers-color-scheme:dark){:root{--wx-med:#d7e8dc;--wx-mean:#9cc2a8;--wx-min:#6e9480;--wx-max:#4f6f5b}}';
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

  /* ---------- Statistiques par période ---------- */
  // Un jour : ses propres valeurs (médiane seulement si horaire). Plusieurs jours : médiane des valeurs journalières (médiane du jour si connue, sinon moyenne du jour), moyenne des moyennes.
  function statsOf(days){
    const ok=days.filter(d=>Number.isFinite(d.mean));
    if(!ok.length)return null;
    const mins=ok.map(d=>d.min).filter(Number.isFinite), maxs=ok.map(d=>d.max).filter(Number.isFinite);
    return {
      med:ok.length===1?(Number.isFinite(ok[0].med)?ok[0].med:null):median(ok.map(d=>Number.isFinite(d.med)?d.med:d.mean)),
      mean:mean(ok.map(d=>d.mean)),
      min:mins.length?Math.min(...mins):null,
      max:maxs.length?Math.max(...maxs):null
    };
  }
  function monthlyStats(cache){
    const groups=new Map();
    for(const k of Object.keys(cache.days)){
      const d=dateOf(k), mk=monthKey(d.getFullYear(),d.getMonth());
      if(!groups.has(mk))groups.set(mk,[]);
      groups.get(mk).push(cache.days[k]);
    }
    const out=new Map();
    for(const [mk,days] of groups){const s=statsOf(days);if(s)out.set(mk,s)}
    return out;
  }
  // Jours présents dans le cache entre a (inclus) et b (exclu), en millisecondes.
  function daysBetween(cache,a,b){
    const out=[]; const end=keyOf(b-1);
    for(let d=dateOf(keyOf(a)); keyOf(d)<=end; d=new Date(d.getFullYear(),d.getMonth(),d.getDate()+1,12)){
      const v=cache.days[keyOf(d)]; if(v)out.push(v);
    }
    return out;
  }

  /* ---------- Dessin : couche en pixels calée sur le SVG ---------- */
  // Matrice écran du SVG : convertit les coordonnées du viewBox en pixels de la couche.
  function layerFor(svg){
    const m=svg.getScreenCTM(), r=svg.getBoundingClientRect(), host=svg.parentElement;
    const P=(x,y)=>[m.a*x+m.c*y+m.e-r.left, m.b*x+m.d*y+m.f-r.top];
    return {P, r, host};
  }
  function mountLayer(svg,body){
    const {r,host}=layerFor(svg), hr=host.getBoundingClientRect();
    host.style.position='relative';
    const left=r.left-hr.left+host.scrollLeft-host.clientLeft, top=r.top-hr.top+host.scrollTop-host.clientTop;
    const layer=document.createElement('div');
    layer.className='wxLayer';
    layer.style.cssText=`position:absolute;left:${left}px;top:${top}px;width:${r.width}px;height:${r.height}px;pointer-events:none;overflow:hidden`;
    layer.innerHTML=`<svg width="${r.width}" height="${r.height}" viewBox="0 0 ${r.width} ${r.height}" style="display:block">${body}</svg>`;
    host.appendChild(layer);
  }
  // series : [{solid, pts:[{x, s}]}] ; x en unités du viewBox ; s = {med,mean,min,max} ou null (rupture).
  function paint(svg,series,top,bottom){
    const vb=svg.viewBox.baseVal, {P}=layerFor(svg);
    const segs=[];
    for(const sp of STYLE)for(const se of series){
      let cur=[];
      const flush=()=>{if(cur.length)segs.push({sp,pts:cur,solid:se.solid});cur=[]};
      for(const q of se.pts){const v=q&&q.s?q.s[sp.p]:null;if(Number.isFinite(v))cur.push({x:q.x,v});else flush()}
      flush();
    }
    const all=segs.flatMap(s=>s.pts.map(p=>p.v));
    if(!all.length)return false;
    let lo=Math.floor(Math.min(...all)/5)*5, hi=Math.ceil(Math.max(...all)/5)*5; if(hi-lo<10)hi=lo+10;
    const Yv=v=>top+(bottom-top)*(1-(v-lo)/(hi-lo));
    let body='';
    for(let i=0;i<=4;i++){
      const v=lo+(hi-lo)*i/4, [px,py]=P(vb.width-2,Yv(v));
      body+=`<text x="${px}" y="${py+3}" text-anchor="end" font-size="10" style="fill:var(--wx-mean)">${Math.round(v)}°</text>`;
    }
    for(const s of segs){
      const op=s.solid?1:.45;
      const d=s.pts.map((p,i)=>{const [x,y]=P(p.x,Yv(p.v));return `${i?'L':'M'}${x},${y}`}).join(' ');
      body+=`<path d="${d}" fill="none" style="stroke:var(${s.sp.cls})" stroke-width="${s.sp.w}"${s.sp.dash?` stroke-dasharray="${s.sp.dash}"`:''} stroke-linejoin="round" stroke-linecap="round" opacity="${op}"/>`;
      if(s.sp.dot||s.pts.length===1)s.pts.forEach(p=>{const [x,y]=P(p.x,Yv(p.v));body+=`<circle cx="${x}" cy="${y}" r="2.4" style="fill:var(${s.sp.cls})" opacity="${op}"/>`});
    }
    mountLayer(svg,body);
    return true;
  }
  /* Évolution : colonnes du graphe, avec la géométrie de index.html (chartAire, renderChart). */
  function firstSacTs(){
    const s=(stoveData().events||[]).filter(e=>e.t==='sac'&&!e.del).map(e=>e.ts);
    return s.length?Math.min(...s):null;
  }
  function seasonStartYear(ts){const d=new Date(ts);return d.getMonth()>=SM?d.getFullYear():d.getFullYear()-1}
  function evolutionColumns(svgW){
    const now=Date.now(), first=firstSacTs();
    if(first==null)return [];
    if(typeof cview!=='undefined'&&cview==='aire'){
      const cols=[], start=new Date(first);
      for(let d=new Date(start.getFullYear(),start.getMonth(),1), i=0; +d<=now; d=new Date(d.getFullYear(),d.getMonth()+1,1), i++){
        cols.push({c:18+i*46,yy:d.getFullYear(),m:d.getMonth()});
      }
      return [{solid:true,cols}];
    }
    const gw=(svgW-6)/12, curY=seasonStartYear(now), firstY=seasonStartYear(first), out=[];
    for(let y=Math.max(firstY,curY-2);y<=curY;y++){
      const cols=[];
      for(let i=0;i<12;i++){const m=(SM+i)%12, yy=y+(SM+i>11?1:0);cols.push({c:3+gw*i+gw/2,yy,m})}
      out.push({solid:y===curY,cols});
    }
    return out;
  }
  function drawEvolution(){
    removeLayers('#chart');
    const chart=$('chart');if(!chart)return;
    const svg=[...chart.querySelectorAll('svg[viewBox]')].sort((a,b)=>b.viewBox.baseVal.width-a.viewBox.baseVal.width)[0];
    if(!svg)return;
    if(roObs){roObs.disconnect();roObs.observe(svg)}
    updateChartStatus();
    const cache=localCache();
    if(!Object.keys(cache.days).length||!coords())return;
    const r=svg.getBoundingClientRect();if(!r.width||!r.height)return;
    const mon=monthlyStats(cache), vb=svg.viewBox.baseVal;
    const series=evolutionColumns(vb.width).map(s=>({solid:s.solid,pts:s.cols.map(c=>({x:c.c,s:mon.get(monthKey(c.yy,c.m))||null}))}));
    paint(svg,series,PT,vb.height-PB);
  }
  /* Suivi des allumages : une barre par période (jour, semaine ou mois), comme renderFeuStats. */
  window.grWeatherFeu=function(svg,bounds){
    removeLayers('#feuStats');
    if(!svg||!bounds||!bounds.length)return;
    const cache=localCache();
    if(!Object.keys(cache.days).length||!coords())return;
    const vb=svg.viewBox.baseVal, step=(vb.width-20)/bounds.length;
    const series=[{solid:true,pts:bounds.map((b,i)=>({x:10+i*step+step/2,s:statsOf(daysBetween(cache,b.a,b.b))}))}];
    // Le graphe des barres s'étend jusqu'à la ligne de base (y = 122 dans son viewBox 150).
    paint(svg,series,14,vb.height-28);
    const card=svg.closest('.card');
    if(card&&!card.querySelector('.wxNote'))card.insertAdjacentHTML('beforeend','<div class="note wxNote" style="margin:4px 6px 0">Température : médiane et moyenne (traits pleins), min et max (pointillés)</div>');
  };
  function removeLayers(scope){document.querySelectorAll(scope+' .wxLayer').forEach(n=>n.remove())}
  function refreshCharts(){scheduleDraw();if(typeof renderStats==='function'&&$('feuStats'))renderStats()}
  function scheduleDraw(){clearTimeout(chartTimer);chartTimer=setTimeout(drawEvolution,60)}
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
