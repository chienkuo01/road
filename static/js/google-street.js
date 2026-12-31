"use strict";
const accidentColors={A1:"#ce183e",A2:"#f89c31"};
const differentLocations=records=>records.some(p=>p.lat!==records[0].lat||p.lon!==records[0].lon);
// Cluster in screen pixels. The grid only indexes candidates, so a pair on
// opposite sides of a cell boundary can still share one marker.
function clusterAccidents(points,zoom){
 // Preserve space for road names through the city view. Split groups faster
 // at the last few zoom levels, when individual junctions are visible.
 const spacing=Math.min(64,Math.max(15,58-4*(zoom-13)-6*Math.max(0,zoom-16)));
 const cellSize=Math.max(44,spacing),cells=new Map();
 const cell=(x,y)=>x+","+y;
 const radius=group=>{
  const n=group.records.length;
  if(n===1)return group.fatal?6:4.5;
  return n<10?11:n<100?13:n<1000?16:19;
 };
 function insert(group){
  // A merge moves the weighted centre. Recheck its new neighbours before
  // placement so even multi-digit circles never cover another marker.
  while(true){
   const col=Math.floor(group.x/cellSize),row=Math.floor(group.y/cellSize);
   let nearest,bucket,best=Infinity;
   group.radius=radius(group);
   for(let i=col-1;i<=col+1;i++)for(let j=row-1;j<=row+1;j++){
    const candidates=cells.get(cell(i,j));
    if(!candidates)continue;
    for(const other of candidates){
     const distance=(group.x-other.x)**2+(group.y-other.y)**2;
     const gap=Math.max(spacing,group.radius+other.radius+5);
     if(distance<best&&distance<gap*gap){best=distance;nearest=other;bucket=candidates}
    }
   }
   if(!nearest){
    const key=cell(col,row);
    if(!cells.has(key))cells.set(key,new Set());
    cells.get(key).add(group);
    return;
   }
   bucket.delete(nearest);
   // Always append the smaller collection. A busy intersection can hold
   // thousands of records, all of which must survive each zoom level.
   if(nearest.records.length>group.records.length)[group,nearest]=[nearest,group];
   const share=nearest.records.length/(nearest.records.length+group.records.length);
   group.x+=(nearest.x-group.x)*share;
   group.y+=(nearest.y-group.y)*share;
   group.fatal+=nearest.fatal;
   group.records.push(...nearest.records);
  }
 }
 for(const p of points){
  insert({x:p.x,y:p.y,records:p.records.slice(),fatal:p.records.filter(r=>r.category==="A1").length});
 }
 return Array.from(cells.values()).flatMap(bucket=>[...bucket]);
}

function drawAccidentMarker(ctx,hit,scale=1){
 const {x,y,fatal,records}=hit;
 const radius=hit.radius*scale;
 const count=records.length;
 ctx.beginPath();ctx.arc(x,y,radius,0,Math.PI*2);
 if(count===1){
  ctx.fillStyle=fatal?accidentColors.A1:accidentColors.A2;ctx.fill();
  ctx.strokeStyle=fatal?"#fff":"#773a16";ctx.lineWidth=fatal?1.6:1;ctx.stroke();
  return;
 }
 ctx.strokeStyle="#fff";ctx.lineWidth=4.5*scale;ctx.stroke();
 ctx.fillStyle="#2e2d29";ctx.fill();
 ctx.strokeStyle=fatal===count?accidentColors.A1:accidentColors.A2;
 ctx.lineWidth=2.8*scale;ctx.stroke();
 if(fatal>0&&fatal<count){
  const start=-Math.PI/2,angle=2*Math.PI*fatal/count;
  ctx.beginPath();ctx.arc(x,y,radius,start,start+angle);
  ctx.strokeStyle=accidentColors.A1;ctx.stroke();
  // A few cases in a large cluster can occupy less than one screen pixel.
  // Mark that category at twelve o'clock without inflating its arc.
  if(Math.min(fatal,count-fatal)*2*Math.PI*radius/count<3){
   ctx.beginPath();ctx.arc(x,y-radius,2,0,Math.PI*2);
   ctx.fillStyle=fatal<count-fatal?accidentColors.A1:accidentColors.A2;ctx.fill();
  }
 }
 ctx.fillStyle="#fff";
 ctx.fillText(String(count),x,y+.5,radius*2-5*scale);
}

// Keep the number visible, flipping to a vertical layout on narrow maps.
function groupTipPosition(x,y,radius,mapWidth,mapHeight,width,height,back){
 const gap=radius+12,pad=8;
 const clamp=(value,max)=>Math.max(pad,Math.min(value,max-pad));
 const right=x+gap+width<=mapWidth-pad,left=x-gap-width>=pad;
 if(right||left){
  const placeRight=right&&(!left||x<mapWidth/2);
  const top=clamp(y-height/2,mapHeight-height);
  const start=placeRight?x+gap:x-gap-width;
  if(!back||start>=back.right+pad||top>=back.bottom+pad){
   return {left:start,top,arrow:placeRight?"left":"right",tip:clamp(y-top,height)};
  }
 }
 const start=clamp(x-width/2,mapWidth-width);
 const minTop=back&&start<back.right+pad?back.bottom+pad:pad;
 const above=y>(mapHeight-pad+minTop)/2;
 return {left:start,top:above?y-gap-height:Math.max(minTop,y+gap),arrow:above?"bottom":"top",tip:clamp(x-start,width)};
}

// Transform the existing bitmap during zoom. Repaint at full resolution at rest.
function createAccidentLayer(OverlayView,map,onSelect){
 class AccidentLayer extends OverlayView {
  constructor(){
   super();
   this.canvas=document.createElement("canvas");
   this.canvas.style.cssText="position:absolute;left:0;top:0;z-index:5;pointer-events:none;transform-origin:0 0";
   this.points=[];
   this.hits=[];
   this.setMap(map);
  }
  onAdd(){this.getPanes().overlayMouseTarget.append(this.canvas)}
  onRemove(){this.canvas.remove()}
  draw(){
   if(!this.points.length)return;
   if(this.waiting||!this.anchor){this.paint();return}
   const projection=this.getProjection();
   const pixel=projection.fromLatLngToDivPixel(this.anchor);
   this.scale=projection.getWorldWidth()/this.worldWidth;
   this.x=pixel.x-this.anchorX*this.scale;
   this.y=pixel.y-this.anchorY*this.scale;
   this.canvas.style.transform=`translate3d(${this.x}px,${this.y}px,0) scale(${this.scale})`;
  }
  replace(points){
   // Project coincident records just once, even when the user zooms all the way in.
   const coordinates=new Map();
   for(const p of points){
    const key=p.lat+","+p.lon;
    const group=coordinates.get(key);
    if(!group)coordinates.set(key,{lat:p.lat,lon:p.lon,records:[p]});
    else group.records.push(p);
   }
   this.points=[...coordinates.values()];
   this.hits=[];
   if(points.length)this.paint();
   else this.canvas.hidden=true;
  }
  paint(){
   const projection=this.getProjection();
   const {clientWidth:w,clientHeight:h}=map.getDiv();
   if(!projection||!w||!h){this.waiting=true;return}
   this.waiting=false;
   this.anchor=map.getCenter();
   this.worldWidth=projection.getWorldWidth();
   const center=projection.fromLatLngToDivPixel(this.anchor);
   this.left=Math.round(center.x-w/2);
   this.top=Math.round(center.y-h/2);
   const canvas=this.canvas,ratio=Math.min(window.devicePixelRatio||1,2);
   this.anchorX=center.x-this.left;
   this.anchorY=center.y-this.top;
   this.draw();
   canvas.style.width=w+"px";
   canvas.style.height=h+"px";
   const width=Math.round(w*ratio),height=Math.round(h*ratio);
   if(canvas.width!==width||canvas.height!==height){
    canvas.width=width;canvas.height=height;
   }
   const ctx=canvas.getContext("2d");
   ctx.setTransform(ratio,0,0,ratio,0,0);
   ctx.clearRect(0,0,w,h);
   const projected=this.points.map(point=>{
    const pixel=projection.fromLatLngToDivPixel(new google.maps.LatLng(point.lat,point.lon));
    return {x:pixel.x-this.left,y:pixel.y-this.top,records:point.records};
   });
   this.hits=clusterAccidents(projected,map.getZoom());
   const scale=mapSymbolScale();
   ctx.textAlign="center";ctx.textBaseline="middle";ctx.font="bold "+(12*scale)+"px Arial";
   for(const hit of this.hits)drawAccidentMarker(ctx,hit,scale);
   canvas.hidden=false;
  }
  select(latLng){
   if(this.canvas.hidden||!latLng||!this.hits.length)return;
   const pixel=this.getProjection().fromLatLngToDivPixel(latLng);
   const x=(pixel.x-this.x)/this.scale,y=(pixel.y-this.y)/this.scale;
   let best=Infinity,nearest;
   for(const hit of this.hits){
    const distance=(x-hit.x)**2+(y-hit.y)**2;
    if(distance<=best&&distance<=(hit.radius+5)**2){best=distance;nearest=hit}
   }
   if(nearest)onSelect(nearest);
  }
 }
 return new AccidentLayer();
}

/* Load the official JS API once for both maps, even on a simultaneous first visit. */
let mapsLibrary;
function loadGoogleMaps(){
 if(!mapsLibrary)mapsLibrary=(async()=>{
  const response=await fetch(ROADINSIGHT_CONFIG.googleConfigUrl,{cache:"no-store",signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error("Google 設定讀取失敗");
  const data=await response.json();if(!data.enabled||!data.key)throw Error("尚未設定 Google Maps 金鑰");
  await new Promise((resolve,reject)=>{
   const script=document.createElement("script");
   const callback="__roadGoogleReady";
   const readyTimeout=setTimeout(()=>reject(Error("Google Maps API 載入逾時")),12000);
   window[callback]=()=>{clearTimeout(readyTimeout);resolve()};
   window.gm_authFailure=()=>{
    clearTimeout(readyTimeout);
    reject(Error("Google Maps 驗證失敗"));
    window.dispatchEvent(new Event("roadinsight:google-error"));
   };
   const url=new URL("https://maps.googleapis.com/maps/api/js");
   url.search=new URLSearchParams({key:data.key,loading:"async",callback,v:"quarterly",language:"zh-TW",region:"TW"});
   script.async=true;script.src=url.toString();
   script.onerror=()=>{clearTimeout(readyTimeout);reject(Error("Google Maps API 無法載入"))};
   document.head.append(script);
  });
  return google.maps.importLibrary("maps");
 })().catch(error=>{mapsLibrary=null;throw error});
 return mapsLibrary;
}
class GoogleStreetMap {
 constructor(callbacks){
  this.cb=callbacks;this.shell=document.getElementById("google-map-shell");
  this.node=document.getElementById("google-map");this.notice=document.getElementById("provider-status");
  this.active=false;this.pending=false;this.epoch=0;this.queryEpoch=0;
  this.previousViews=[];
  this.timer=null;this.map=null;
  window.addEventListener("roadinsight:google-error",()=>this.fail("Google Maps 驗證失敗。請檢查金鑰與網站限制。"));
  window.addEventListener("roadinsight:theme",()=>{
   if(!this.map)return;
   this.map.setOptions({styles:roadTheme.streetStyles()});
   this.setBoundaries();
  });
  document.getElementById("google-locator").addEventListener("click",()=>this.cb.reset());
 }
 noticeText(message=""){this.notice.textContent=message;this.notice.hidden=!message}
 async open(center,zoom,flightMs=0){
  if(this.active||this.pending)return;
  if(!ROADINSIGHT_CONFIG.googleEnabled){this.fail("尚未設定 Google Maps 金鑰。");return}
  this.pending=true;const epoch=++this.epoch;this.noticeText();
  this.shell.parentElement.classList.add("street-loading");
  this.readyTimer=setTimeout(()=>{
   if(epoch===this.epoch&&this.pending)this.fail("Google Maps 載入逾時，請重試。");
  },12000);
  const revealAt=performance.now()+flightMs;
  try{
   // When switching districts, finish fading out before moving the reused map.
   const fadeOut=this.shell.getAnimations().map(animation=>animation.finished);
   const [{Map:GoogleMap,Data,InfoWindow,OverlayView}]=await Promise.all([loadGoogleMaps(),Promise.allSettled(fadeOut)]);
   if(epoch!==this.epoch)return;
   this.shell.classList.add("preparing");this.shell.inert=true;this.shell.hidden=false;
   this.cb.drawLocator();
   const location={lat:center.lat,lng:center.lng},level=Math.min(19,Math.max(6,zoom));
   this.districtView={center:location,zoom:level};
   const previous=this.map?.getCenter();
   const sameView=previous&&this.map.getZoom()===level&&
    Math.abs(previous.lat()-location.lat)<1e-6&&Math.abs(previous.lng()-location.lng)<1e-6;
   if(!this.map){
    this.map=new GoogleMap(this.node,{center:location,zoom:level,mapTypeId:"roadmap",clickableIcons:false,styles:roadTheme.streetStyles(),
      minZoom:6,maxZoom:19,isFractionalZoomEnabled:true,streetViewControl:false,fullscreenControl:false,
      mapTypeControl:false,scaleControl:true,gestureHandling:"greedy",keyboardShortcuts:true});
    this.countyData=new Data({map:this.map});
    this.districtData=new Data({map:this.map});
    this.shade=districtShade(this.map);
    this.info=new InfoWindow({maxWidth:370,headerDisabled:true});
    this.pointLayer=createAccidentLayer(OverlayView,this.map,async group=>{
     if(group.records.length>1){this.openGroup(group);return}
     const selection=this.selection=Symbol();
     const p=group.records[0];
     const content=await this.cb.pointTip(p);
     if(!this.active||selection!==this.selection)return;
     const close=document.createElement("button");
     close.type="button";close.className="map-card-close";close.textContent="×";
     close.setAttribute("aria-label","關閉事故詳情");
     close.addEventListener("click",()=>this.dismissSelection());
     content.prepend(close);
     this.info.setOptions({minWidth:Math.max(0,Math.min(342,this.node.clientWidth-32))});
     this.info.setContent(content);
     this.info.setPosition({lat:p.lat,lng:p.lon});
     this.info.open({map:this.map,shouldFocus:false});
    });
    this.map.addListener("click",event=>{
     if(!this.active)return;
     this.dismissSelection();
     this.pointLayer.select(event.latLng);
    });
    // Maps can swallow the second click during a quick double tap or auto-pan.
    // Dismiss before gesture handling, leaving the popup and its controls alone.
    document.addEventListener("pointerdown",event=>{
     if(!this.active||event.button!==0||this.groupTip?.contains(event.target)||
        event.target.closest(".gm-style-iw, .accident-card, #theme-toggle"))return;
     this.dismissSelection();
    },true);
    document.addEventListener("keydown",event=>{if(event.key==="Escape")this.dismissSelection()});
    this.map.addListener("bounds_changed",()=>this.clearGroup());
    this.info.addListener("closeclick",()=>{this.selection=null});
    this.map.addListener("idle",()=>{
     if(this.active)this.refresh();
     else if(this.onTilesReady&&this.map.getBounds()){
      // Cached views may settle without another tilesloaded event.
      clearTimeout(this.idleTimer);
      this.idleTimer=setTimeout(this.onTilesReady,250);
     }
    });
    this.map.addListener("tilesloaded",()=>this.onTilesReady?.());
    this.map.addListener("dragstart",()=>this.cancelQuery());
    this.map.addListener("zoom_changed",()=>{
     this.cancelQuery();
    });
    const national=this.cb.nationalGeo();if(national)this.countyData.addGeoJson(national);
   }
   let adjusted=false;
   const reveal=()=>{
    if(epoch!==this.epoch||!this.pending||this.onTilesReady!==reveal)return;
    // The first tiles can settle at a different zoom while the map initializes.
    // Correct once, while the street map is still hidden and cannot be dragged.
    if(!adjusted&&Math.abs(this.map.getZoom()-level)>.5){
     adjusted=true;
     clearTimeout(this.idleTimer);
     this.idleTimer=setTimeout(reveal,600);
     this.map.moveCamera({center:location,zoom:level});
     return;
    }
    this.onTilesReady=null;
    clearTimeout(this.idleTimer);
    clearTimeout(this.readyTimer);
    this.readyTimer=setTimeout(()=>requestAnimationFrame(()=>this.activate(epoch)),Math.max(0,revealAt-performance.now()));
   };
   this.onTilesReady=reveal;
   if(sameView&&this.map.getBounds())reveal();
   else if(previous)this.map.moveCamera({center:location,zoom:level});
   this.setBoundaries();
  }catch(e){
   if(epoch===this.epoch)this.fail("Google Maps 無法載入。請檢查網路、金鑰設定及用量。");
  }
 }
 activate(epoch){
  if(!this.pending||epoch!==this.epoch)return;
  clearTimeout(this.readyTimer);this.pending=false;this.active=true;
  // The sidebar can change width while the first tiles are loading.
  this.fitDistrict();
  this.shell.parentElement.classList.remove("street-loading");
  this.shell.inert=false;this.shell.classList.remove("preparing");this.noticeText();
  this.loadPoints();
 }
 fitDistrict(){
  const next=this.cb.districtCamera();
  if(Math.abs(this.districtView.zoom-next.zoom)<.001)return;
  this.districtView=next;
  this.map.moveCamera(next);
 }
 resizeDistrict(){
  const current=this.map.getCenter(),initial=this.districtView;
  // Preserve a user's street, cluster or intersection when toggling rankings.
  if(current&&!this.previousViews.length&&Math.abs(this.map.getZoom()-initial.zoom)<.01&&
     Math.abs(current.lat()-initial.center.lat)<.00001&&Math.abs(current.lng()-initial.center.lng)<.00001){
   this.fitDistrict();
  }
  this.refresh();
 }
 setBoundaries(){
  if(!this.districtData)return;
  const geo=this.cb.districtGeo(),state=this.cb.state(),palette=roadTheme.colors;
  this.districtData.forEach(f=>this.districtData.remove(f));
  if(geo)this.districtData.addGeoJson(geo);
  const district=geo?.features.find(f=>this.cb.norm(f.properties.name)===state.district);
  this.shade(district);
  const shaded=palette.dark&&district;
  this.countyData.setStyle(f=>{
    const active=this.cb.norm(f.getProperty("name"))===state.city;
    return {clickable:false,fillColor:"#262922",fillOpacity:active||shaded?0:.36,
      strokeColor:palette.ink,strokeWeight:active?2.8:1.5,strokeOpacity:shaded?.16:active?.9:.46};
  });
  this.districtData.setStyle(f=>{
    const active=this.cb.norm(f.getProperty("name"))===state.district;
    return {clickable:false,fillColor:"#262922",fillOpacity:active||shaded?0:.31,
      strokeColor:active?palette.accent:palette.ink,strokeOpacity:active?1:shaded?.18:.53,
      strokeWeight:active?3.5:1.5,zIndex:active?2:1};
  });
 }
 cancelQuery(){
  clearTimeout(this.timer);++this.queryEpoch;
  if(this.controller)this.controller.abort();
 }
 openGroup(group){
  const {records}=group;
  const canZoom=this.map.getZoom()<18.95&&differentLocations(records);
  const tip=this.groupTip=this.cb.groupTip(group,canZoom,()=>{
   this.clearGroup();
   if(!canZoom){this.cb.showGroup(records);return}
   const bounds=new google.maps.LatLngBounds();
   for(const p of records)bounds.extend({lat:p.lat,lng:p.lon});
   this.previousViews.push({center:this.map.getCenter(),zoom:this.map.getZoom()});
   this.cb.updateBackButton();
   this.map.fitBounds(bounds,48);
  });
  this.shell.append(tip);
  const box=this.shell.getBoundingClientRect(),canvas=this.pointLayer.canvas.getBoundingClientRect();
  const back=document.getElementById("back").getBoundingClientRect();
  const scale=this.pointLayer.scale;
  const pos=groupTipPosition(canvas.left-box.left+group.x*scale,canvas.top-box.top+group.y*scale,
   group.radius*scale,box.width,box.height,tip.offsetWidth,tip.offsetHeight,{right:back.right-box.left,bottom:back.bottom-box.top});
  tip.style.left=pos.left+"px";
  tip.style.top=pos.top+"px";
  tip.dataset.arrow=pos.arrow;
  tip.style.setProperty("--tip",pos.tip+"px");
  tip.focus({preventScroll:true});
 }
 restoreView(){
  const view=this.previousViews.pop();
  if(!view)return false;
  this.dismissSelection();
  this.map.moveCamera(view);
  this.cb.updateBackButton();
  return true;
 }
 clearGroup(){
  this.groupTip?.remove();
  this.groupTip=null;
 }
 dismissSelection(){
  this.clearGroup();
  // A click on empty space must cancel a detail request that is still loading.
  if(!this.selection)return;
  this.selection=null;
  this.info.close();
 }
 clearPoints(){
  this.dismissSelection();
  this.cancelQuery();
  this.pointCache=null;
  this.pointLayer?.replace([]);
 }
 close(){
  ++this.epoch;this.active=false;this.pending=false;
  this.previousViews.length=0;
  clearTimeout(this.readyTimer);clearTimeout(this.idleTimer);this.clearPoints();
  this.onTilesReady=null;
  this.shell.parentElement.classList.remove("street-loading");
  this.shell.inert=true;
  this.shell.classList.add("preparing");this.noticeText();
 }
 fail(message){
  if(!this.cb.state().district)return;
  this.cb.fallback();
  this.noticeText(message);
 }
 refresh(){
  if(!this.active)return;
  clearTimeout(this.timer);this.timer=setTimeout(()=>this.loadPoints(),110);
 }
 async loadPoints(){
  if(!this.active)return;
  const b=this.map.getBounds(),state=this.cb.state();if(!b||!state.district)return;
  this.cancelQuery();const epoch=this.queryEpoch;
  const sw=b.getSouthWest(),ne=b.getNorthEast();
  // Only a complete response can serve smaller views of the same selection.
  const cache=this.pointCache;
  if(cache&&cache.city===state.city&&cache.district===state.district&&cache.category===state.category&&cache.cause===state.cause&&
     cache.bounds.contains(sw)&&cache.bounds.contains(ne)){
   const points=cache.points.filter(p=>p.lat>=sw.lat()&&p.lat<=ne.lat()&&p.lon>=sw.lng()&&p.lon<=ne.lng());
   this.showPoints(points);
   return;
  }
  const params=new URLSearchParams({south:sw.lat(),west:sw.lng(),north:ne.lat(),east:ne.lng(),city:state.city,district:state.district,category:state.category});
  if(state.cause)params.set("cause",state.cause);
  this.controller=new AbortController();
  try{
   const response=await fetch("/api/points?"+params,{signal:this.controller.signal}),data=await response.json();
   if(!this.active||epoch!==this.queryEpoch)return;
   if(!data.ok){this.pointLayer.replace([]);this.cb.status(data.error);return}
   if(data.too_many){
    this.cb.status("伺服器仍在使用舊版事故點限制，請重新啟動 Flask。");
    return;
   }
   this.pointCache={...state,bounds:b,points:data.points};
   this.showPoints(data.points);
  }catch(e){if(this.active&&epoch===this.queryEpoch&&e.name!=="AbortError")this.cb.status("事故位置載入失敗。")}
 }
 showPoints(points){
  this.pointLayer.replace(points);
  this.cb.status("畫面內 "+this.cb.fmt(points.length)+" 件");
 }
}
