/*
 * Granules — météo intégrée au graphe Évolution
 * Ce bloc reste compatible avec l'application monopage existante.
 * Il ajoute une courbe/zone de température directement dans #chart
 * et sauvegarde les coordonnées dans les settings du poêle courant.
 */
(function(){
  'use strict';
  const DAY=864e5;
  const $=id=>document.getElementById(id);
  const esc=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let weather=null, loading=false, chartTimer=null;

  function load(k){try{return JSON.parse(localStorage.getItem(k));}catch(e){return null}}
  function stoveSettings(){
    const cfg=load('gr_cfg')||{};
    const data=load(cfg.cur==='main'||!cfg.cur?'gr_data':'gr_data_'+cfg.cur);
    return data?.settings||{};
  }
  function saveStoveSetting(k,v){
    if(typeof setSetting==='function'){setSetting(k,v);return}
    const cfg=load('gr_cfg')||{}, key=cfg.cur==='main'||!cfg.cur?'gr_data':'gr_data_'+cfg.cur;
    const data=load(key)||{events:[],settings:{}};data.settings[k]=v;data.settings.u=Date.now();localStorage.setItem(key,JSON.stringify(data));
  }
  function addSettings(){
    if($('weatherSettings'))return;
    const set=$('v-set'); if(!set)return;
    set.insertAdjacentHTML('afterbegin',`<div class="card" id="weatherSettings">
      <div class="ttl"><span class="pas blue" style="margin-right:9px">°C</span>Météo extérieure</div>
      <div class="note">Coordonnées utilisées pour afficher la température sur les statistiques de ce poêle.</div>
      <label>Latitude</label><input id="wLat" type="number" min="-90" max="90" step="0.0001">
      <label>Longitude</label><input id="wLon" type="number" min="-180" max="180" step="0.0001">
      <button class="btn blue wide" id="wSave">Enregistrer et afficher sur le graphe</button>
      <div class="note" id="wStatus"></div>
    </div>`);
    const s=stoveSettings();$('wLat').value=s.weatherLat??'';$('wLon').value=s.weatherLon??'';
    $('wSave').onclick=()=>{
      const lat=Number($('wLat').value),lon=Number($('wLon').value);
      if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180){$('wStatus').textContent='Latitude ou longitude invalide.';return}
      saveStoveSetting('weatherLat',lat);saveStoveSetting('weatherLon',lon);
      weather=null;$('wStatus').textContent='Coordonnées enregistrées.';refresh();
    };
  }
  function dateKey(d){const p=n=>String(n).padStart(2,'0');return d.getFullDate?d.getFullDate():`${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`}
  function iso(d){const p=n=>String(n).padStart(2,'0');return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`}
  async function refresh(){
    addSettings();const s=stoveSettings(),lat=Number(s.weatherLat),lon=Number(s.weatherLon);
    if(!Number.isFinite(lat)||!Number.isFinite(lon)||loading)return;
    const key=`gr_weather_overlay_${lat.toFixed(3)}_${lon.toFixed(3)}`;
    const cached=load(key);if(cached&&Date.now()-cached.at<6*3600e3){weather=cached.data;scheduleDraw();return}
    loading=true;
    try{
      const end=new Date(),start=new Date(end);start.setFullYear(start.getFullYear()-2);
      const p=`latitude=${lat}&longitude=${lon}&timezone=auto&daily=temperature_2m_mean,temperature_2m_min,temperature_2m_max&start_date=${iso(start)}&end_date=${iso(end)}`;
      const r=await fetch(`https://archive-api.open-meteo.com/v1/archive?${p}`);if(!r.ok)throw Error('Météo indisponible');
      const j=await r.json(),d=j.daily||{};
      weather={time:d.time||[],mean:d.temperature_2m_mean||[],min:d.temperature_2m_min||[],max:d.temperature_2m_max||[]};
      localStorage.setItem(key,JSON.stringify({at:Date.now(),data:weather}));
      if($('wStatus'))$('wStatus').textContent=`Données météo chargées : ${weather.time.length} jours.`;
      scheduleDraw();
    }catch(e){if($('wStatus'))$('wStatus').textContent='Météo inaccessible pour le moment.'}
    finally{loading=false}
  }

  // Convertit les données mensuelles/annuelles existantes en points météo alignés sur le graphe.
  function findRange(){
    if(typeof mVal==='function'&&typeof selM!=='undefined'&&selM){
      const a=new Date(selM.y,selM.m,1).getTime(),b=new Date(selM.y,selM.m+1,1).getTime();return[a,b]
    }
    if(typeof periodRange==='function'){const r=periodRange();return r}
    return[Date.now()-365*DAY,Date.now()]
  }
  function aggregate(){
    if(!weather)return null;
    const [a,b]=findRange(),buckets=new Map();
    for(let i=0;i<weather.time.length;i++){
      const d=new Date(weather.time[i]+'T12:00:00'),t=d.getTime();if(t<a||t>b)continue;
      let key;if(typeof cview!=='undefined'&&cview==='aire'||typeof cview==='undefined'){key=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`}
      else key=iso(d);
      const mean=weather.mean[i],min=weather.min[i],max=weather.max[i];if(!buckets.has(key))buckets.set(key,{time:d,mean:[],min:[],max:[]});
      const q=buckets.get(key);if(Number.isFinite(mean))q.mean.push(mean);if(Number.isFinite(min))q.min.push(min);if(Number.isFinite(max))q.max.push(max);
    }
    return [...buckets.values()].map(q=>({time:q.time,mean:q.mean.length?q.mean.reduce((a,b)=>a+b,0)/q.mean.length:null,min:q.min.length?Math.min(...q.min):null,max:q.max.length?Math.max(...q.max):null})).sort((a,b)=>a.time-b.time);
  }
  function drawOverlay(){
    const svg=$('chart')?.querySelector('svg');if(!svg||!weather)return;
    const old=svg.querySelector('#temperatureOverlay');if(old)old.remove();
    const group=document.createElementNS('http://www.w3.org/2000/svg','g');group.id='temperatureOverlay';group.setAttribute('pointer-events','none');
    const rows=aggregate();if(!rows.length)return;
    const vb=svg.viewBox?.baseVal;if(!vb||!vb.width)return;
    const W=vb.width,H=200,PT=14,PB=24,left=30,right=W-10;
    const temps=rows.flatMap(r=>[r.min,r.max,r.mean].filter(Number.isFinite));if(!temps.length)return;
    let lo=Math.floor(Math.min(...temps)/5)*5,hi=Math.ceil(Math.max(...temps)/5)*5;if(hi-lo<10)hi=lo+10;
    const x=i=>rows.length===1?(left+right)/2:left+(i/(rows.length-1))*(right-left);
    const y=v=>PT+(1-(v-lo)/(hi-lo))*(H-PT-PB);
    // axe droit température
    for(let i=0;i<=4;i++){
      const v=lo+(hi-lo)*i/4,yy=y(v);
      const t=document.createElementNS('http://www.w3.org/2000/svg','text');t.setAttribute('x',W-2);t.setAttribute('y',yy+3);t.setAttribute('text-anchor','end');t.setAttribute('fill','#2b7de9');t.setAttribute('font-size','9');t.textContent=`${Math.round(v)}°`;
      group.appendChild(t);
    }
    if(rows.every(r=>Number.isFinite(r.min)&&Number.isFinite(r.max))){
      const upper=rows.map((r,i)=>`${i?'L':'M'}${x(i)},${y(r.max)}`).join(' ');
      const lower=rows.slice().reverse().map((r,j)=>{const i=rows.length-1-j;return`L${x(i)},${y(r.min)}`}).join(' ');
      const area=document.createElementNS('http://www.w3.org/2000/svg','path');area.setAttribute('d',`${upper} ${lower} Z`);area.setAttribute('fill','#2b7de9');area.setAttribute('opacity','.12');group.appendChild(area);
    }
    const pts=rows.map((r,i)=>r.mean!=null?[x(i),y(r.mean)]:null).filter(Boolean);
    if(pts.length){
      const path=document.createElementNS('http://www.w3.org/2000/svg','path');const d=pts.map((p,i)=>`${i?'L':'M'}${p[0]},${p[1]}`).join(' ');path.setAttribute('d',d);path.setAttribute('fill','none');path.setAttribute('stroke','#2b7de9');path.setAttribute('stroke-width','2.5');path.setAttribute('stroke-linejoin','round');path.setAttribute('stroke-linecap','round');group.appendChild(path);
      pts.forEach(p=>{const c=document.createElementNS('http://www.w3.org/2000/svg','circle');c.setAttribute('cx',p[0]);c.setAttribute('cy',p[1]);c.setAttribute('r','2.5');c.setAttribute('fill','#2b7de9');c.setAttribute('stroke','var(--card)');c.setAttribute('stroke-width','1');group.appendChild(c)});
    }
    svg.appendChild(group);
  }
  function scheduleDraw(){clearTimeout(chartTimer);chartTimer=setTimeout(drawOverlay,40)}
  addSettings();refresh();
  document.querySelectorAll('#segPeriod button,#segView button,#segUnit button').forEach(b=>b.addEventListener('click',()=>setTimeout(scheduleDraw,80)));
  const ro=new MutationObserver(()=>{const svg=$('chart');if(svg&&svg.dataset.weatherHook!=='1'){svg.dataset.weatherHook='1';new MutationObserver(scheduleDraw).observe(svg,{childList:true,subtree:true})}});ro.observe(document.body,{childList:true,subtree:true});
})();
