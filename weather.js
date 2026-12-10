/* Granules: French address lookup + historical outdoor temperature overlay. */
(function(){
  'use strict';
  const $=id=>document.getElementById(id), DAY=864e5;
  let weather=null, loading=false, chartTimer=0, hookedChart=null, addressTimer=0, addressRequest=0;
  const NS='http://www.w3.org/2000/svg', TEMP='#c026d3';
  const parse=k=>{try{return JSON.parse(localStorage.getItem(k))}catch(_){return null}};
  const iso=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const monthKey=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
  function settings(){const c=parse('gr_cfg')||{},d=parse(c.cur==='main'||!c.cur?'gr_data':'gr_data_'+c.cur);return d?.settings||{}}
  function saveSetting(k,v){if(typeof setSetting==='function'){setSetting(k,v);return}const c=parse('gr_cfg')||{},key=c.cur==='main'||!c.cur?'gr_data':'gr_data_'+c.cur,d=parse(key)||{events:[],settings:{}};d.settings=d.settings||{};d.settings[k]=v;d.settings.u=Date.now();localStorage.setItem(key,JSON.stringify(d))}
  function addSettings(){
    const host=$('v-set');if(!host||$('weatherSettings'))return;
    host.insertAdjacentHTML('afterbegin',`<div class="card" id="weatherSettings">
      <div class="ttl"><span class="pas" style="margin-right:9px;background:${TEMP}">°C</span>Météo extérieure</div>
      <div class="note">Recherche l’adresse du poêle en France. Les coordonnées sont obtenues via la Base Adresse Nationale.</div>
      <label for="weatherAddress">Adresse</label><input id="weatherAddress" type="search" autocomplete="street-address" placeholder="Ex. 10 rue de la Paix, Paris">
      <div id="weatherSuggestions" role="listbox" style="display:grid;gap:6px;margin-top:8px"></div>
      <div class="note" id="weatherSelected"></div><div class="note" id="weatherStatus"></div>
    </div>`);
    const s=settings();$('weatherAddress').value=s.weatherAddress||'';
    if(Number.isFinite(Number(s.weatherLat))&&Number.isFinite(Number(s.weatherLon))) $('weatherSelected').textContent=s.weatherAddress?`Lieu enregistré : ${s.weatherAddress}`:'Coordonnées enregistrées pour ce poêle.';
    $('weatherAddress').addEventListener('input',()=>{
      clearTimeout(addressTimer);const q=$('weatherAddress').value.trim();$('weatherSuggestions').replaceChildren();
      if(q.length<3){$('weatherStatus').textContent='Saisis au moins 3 caractères.';return}
      $('weatherStatus').textContent='Recherche d’adresse…';addressTimer=setTimeout(()=>searchAddress(q),350);
    });
  }
  async function searchAddress(q){
    const request=++addressRequest;
    try{
      const url=`https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=5`;
      const r=await fetch(url,{headers:{Accept:'application/json'}});if(!r.ok)throw Error('Adresse indisponible');
      const j=await r.json();if(request!==addressRequest)return;
      const list=$('weatherSuggestions');list.replaceChildren();
      (j.features||[]).forEach(f=>{
        const label=f.properties?.label,coords=f.geometry?.coordinates;if(!label||!Array.isArray(coords)||coords.length<2)return;
        const b=document.createElement('button');b.type='button';b.className='btn ghost';b.style.cssText='text-align:left;font-size:14px;padding:10px';b.textContent=label;
        b.onclick=()=>selectAddress(label,Number(coords[1]),Number(coords[0]));list.appendChild(b);
      });
      $('weatherStatus').textContent=list.childElementCount?'Choisis une adresse dans la liste.':'Aucune adresse trouvée.';
    }catch(_){if(request===addressRequest)$('weatherStatus').textContent='Service Adresse indisponible. Réessaie plus tard.'}
  }
  function selectAddress(label,lat,lon){
    if(!Number.isFinite(lat)||!Number.isFinite(lon))return;
    saveSetting('weatherAddress',label);saveSetting('weatherLat',lat);saveSetting('weatherLon',lon);
    $('weatherAddress').value=label;$('weatherSuggestions').replaceChildren();$('weatherSelected').textContent=`Lieu enregistré : ${label}`;$('weatherStatus').textContent='Chargement de l’historique météo…';weather=null;refresh(true);
  }
  async function refresh(force){
    addSettings();const s=settings(),lat=Number(s.weatherLat),lon=Number(s.weatherLon);
    if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180){scheduleDraw();return}
    const key=`gr_weather_overlay_${lat.toFixed(3)}_${lon.toFixed(3)}`,cached=parse(key);
    if(!force&&cached&&Date.now()-cached.at<6*3600e3){weather=cached.data;scheduleDraw();return}
    if(loading)return;loading=true;
    try{
      const end=new Date(),start=new Date(end);start.setFullYear(start.getFullYear()-2);
      const q=`latitude=${lat}&longitude=${lon}&timezone=auto&daily=temperature_2m_mean,temperature_2m_min,temperature_2m_max&start_date=${iso(start)}&end_date=${iso(end)}`;
      const r=await fetch(`https://archive-api.open-meteo.com/v1/archive?${q}`);if(!r.ok)throw Error('Météo indisponible');
      const j=await r.json(),d=j.daily||{};weather={time:d.time||[],mean:d.temperature_2m_mean||[],min:d.temperature_2m_min||[],max:d.temperature_2m_max||[]};
      localStorage.setItem(key,JSON.stringify({at:Date.now(),data:weather}));
      if($('weatherStatus'))$('weatherStatus').textContent=`Historique météo chargé (${weather.time.length} jours). La courbe violette apparaît dans Stats > Évolution.`;
      scheduleDraw();
    }catch(_){if($('weatherStatus'))$('weatherStatus').textContent='Météo indisponible. Vérifie la connexion et l’adresse choisie.'}
    finally{loading=false}
  }
  function byMonth(){
    const m=new Map();if(!weather)return m;
    for(let i=0;i<weather.time.length;i++){
      const d=new Date(`${weather.time[i]}T12:00:00`),k=monthKey(d);let x=m.get(k);
      if(!x)m.set(k,x={sum:0,n:0,min:Infinity,max:-Infinity});
      const a=weather.mean[i],lo=weather.min[i],hi=weather.max[i];
      if(Number.isFinite(a)){x.sum+=a;x.n++}if(Number.isFinite(lo))x.min=Math.min(x.min,lo);if(Number.isFinite(hi))x.max=Math.max(x.max,hi);
    }return m;
  }
  function chartSvg(){
    const root=$('chart');if(!root)return null;
    return [...root.querySelectorAll('svg[viewBox]')].filter(s=>s.viewBox.baseVal.width>100).sort((a,b)=>b.viewBox.baseVal.width-a.viewBox.baseVal.width)[0]||null;
  }
  function draw(){
    const svg=chartSvg();if(!svg||!weather)return;
    svg.querySelector('#weatherOverlay')?.remove();const vb=svg.viewBox.baseVal,W=vb.width,H=vb.height;
    const group=document.createElementNS(NS,'g');group.id='weatherOverlay';group.setAttribute('pointer-events','none');
    const data=byMonth();let points=[];
    if(typeof cview!=='undefined'&&cview==='aire'){
      const sacList=typeof sacs==='function'?sacs():[];if(!sacList.length)return;
      const first=new Date(sacList[0].ts);first.setDate(1);const count=Math.max(1,Math.round((W-16)/46));
      for(let i=0;i<count;i++){const d=new Date(first.getFullYear(),first.getMonth()+i,1),v=data.get(monthKey(d));if(v?.n)points.push({x:18+i*46+23,mean:v.sum/v.n,min:v.min,max:v.max})}
    }else{
      const now=new Date(),seasonYear=now.getMonth()>=7?now.getFullYear():now.getFullYear()-1,gw=(W-6)/12;
      for(let i=0;i<12;i++){const m=(7+i)%12,y=seasonYear+(7+i>=12?1:0),v=data.get(`${y}-${String(m+1).padStart(2,'0')}`);if(v?.n)points.push({x:3+gw*i+gw/2,mean:v.sum/v.n,min:v.min,max:v.max})}
    }
    if(!points.length)return;
    const temps=points.flatMap(p=>[p.mean,p.min,p.max].filter(Number.isFinite));let lo=Math.floor(Math.min(...temps)/5)*5,hi=Math.ceil(Math.max(...temps)/5)*5;if(hi-lo<5)hi=lo+5;
    const top=14,bottom=H-28,y=t=>top+(hi-t)/(hi-lo)*(bottom-top);
    for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4,t=document.createElementNS(NS,'text');t.setAttribute('x',W-2);t.setAttribute('y',y(v)+3);t.setAttribute('text-anchor','end');t.setAttribute('fill',TEMP);t.setAttribute('font-size','9');t.textContent=`${Math.round(v)}°`;group.appendChild(t)}
    if(points.length>1&&points.every(p=>Number.isFinite(p.min)&&Number.isFinite(p.max))){const d=points.map((p,i)=>`${i?'L':'M'}${p.x},${y(p.max)}`).join(' ')+' '+points.slice().reverse().map(p=>`L${p.x},${y(p.min)}`).join(' ')+' Z',a=document.createElementNS(NS,'path');a.setAttribute('d',d);a.setAttribute('fill',TEMP);a.setAttribute('opacity','.16');group.appendChild(a)}
    const line=points.filter(p=>Number.isFinite(p.mean));if(line.length){const p=document.createElementNS(NS,'path');p.setAttribute('d',line.map((v,i)=>`${i?'L':'M'}${v.x},${y(v.mean)}`).join(' '));p.setAttribute('fill','none');p.setAttribute('stroke',TEMP);p.setAttribute('stroke-width','3');p.setAttribute('stroke-linecap','round');p.setAttribute('stroke-linejoin','round');group.appendChild(p);for(const v of line){const c=document.createElementNS(NS,'circle');c.setAttribute('cx',v.x);c.setAttribute('cy',y(v.mean));c.setAttribute('r','3.5');c.setAttribute('fill',TEMP);c.setAttribute('stroke','#fff');c.setAttribute('stroke-width','1.2');group.appendChild(c)}}
    svg.appendChild(group);
    const leg=$('chartLeg');if(leg&&!leg.querySelector('.weatherLegend'))leg.insertAdjacentHTML('beforeend',`<span class="weatherLegend"><i class="dot" style="background:${TEMP}"></i>Température moyenne (°C), plage min/max</span>`);
  }
  function scheduleDraw(){clearTimeout(chartTimer);chartTimer=setTimeout(draw,80)}
  function watchChart(){const root=$('chart');if(!root||root===hookedChart)return;hookedChart=root;new MutationObserver(scheduleDraw).observe(root,{childList:true})}
  addSettings();watchChart();refresh(false);
  document.querySelectorAll('#segPeriod button,#segView button,#segUnit button').forEach(b=>b.addEventListener('click',()=>setTimeout(scheduleDraw,120)));
  new MutationObserver(()=>{addSettings();watchChart()}).observe(document.body,{childList:true,subtree:true});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){watchChart();scheduleDraw()}});
  setInterval(()=>refresh(true),6*3600e3);
})();
