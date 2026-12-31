"use strict";

// Keep a district live as reports arrive. A marker represents precisely the
// events it contained at the time of the click, even after the map zooms.
function reportFocus(items,region){
 if(region){
  const {city,district}=region;
  return {city,name:city+district,includes:item=>item.city===city&&item.district===district};
 }
 const ids=new Set(items.map(i=>i.uid));
 const first=items[0];
 const city=first&&items.every(i=>i.city===first.city)?first.city:"";
 const district=city&&items.every(i=>i.district===first.district)?first.district:"";
 return {city,ids,name:city+(district||"")||"所選位置",includes:item=>ids.has(item.uid)&&(!city||item.city===city)};
}

function sameReportMarker(a,b){
 return !!a?.ids&&!!b?.ids&&a.city===b.city&&a.ids.size===b.ids.size&&
  [...a.ids].every(id=>b.ids.has(id));
}

// At the national scale each number belongs to one county. At closer scales
// group by display distance, respecting the district boundaries on the county map.
function groupReportPoints(points,level){
 const groups=[];
 for(const {position,pixel,item} of points){
  const match=groups.find(g=>g.items[0].city===item.city&&
   (level!=="district"||g.items[0].district===item.district)&&
   (level==="national"||g.pixel.distanceTo(pixel)<27));
  if(match)match.items.push(item);
  else groups.push({position,pixel,items:[item]});
 }
 return groups;
}

// Adjacent counties can be closer than a marker width. Move the overview
// symbol only, keeping the original location for street views and alerts.
function overviewOffset(pixel,radius,placed,size){
 const fits=(x,y)=>x>=radius&&x<=size.x-radius&&y>=radius&&y<=size.y-radius&&
  placed.every(p=>Math.hypot(p.x-x,p.y-y)>=radius+p.radius+3);
 if(fits(pixel.x,pixel.y)||pixel.x<0||pixel.y<0||pixel.x>size.x||pixel.y>size.y)return [0,0];
 for(let r=6;r<=96;r+=6){
  for(let i=0;i<16;i++){
   const dx=Math.round(r*Math.cos(i*Math.PI/8)),dy=Math.round(r*Math.sin(i*Math.PI/8));
   if(fits(pixel.x+dx,pixel.y+dy))return [dx,dy];
  }
 }
 return [0,0];
}

// At street level only real or address-estimated points set the camera.
// An administrative outline can otherwise pull a small cluster back to county scale.
function reportCamera(positions,project,size){
 const pixels=positions.map(p=>project(p,19));
 const xs=pixels.map(p=>p.x),ys=pixels.map(p=>p.y);
 const dx=Math.max(...xs)-Math.min(...xs),dy=Math.max(...ys)-Math.min(...ys);
 const together=pixels.every(p=>Math.hypot(p.x-pixels[0].x,p.y-pixels[0].y)<27);
 const scale=Math.min(Math.max(1,size.x-88)/Math.max(1,dx),Math.max(1,size.y-100)/Math.max(1,dy));
 const zoom=together?17:Math.max(6,Math.min(19,Math.floor(19+Math.log2(scale))));
 return {zoom,together};
}

// The overview stays mounted underneath, retaining its filters, bounds and zoom.
class ReportStreetMap {
 constructor({groups,popup,locate,onFocus,focusedItems,parentScope,returnToParent}){
  this.groups=groups;
  this.popup=popup;
  this.locate=locate;
  this.onFocus=onFocus;
  this.focusedItems=focusedItems;
  this.parentScope=parentScope;
  this.returnToParent=returnToParent;
  this.previousViews=[];
  this.list=$("live-list");
  this.node=$("report-street");
  this.stage=this.node.parentElement;
  this.status=$("report-map-status");
  this.back=$("report-back");
  this.back.addEventListener("click",()=>this.goBack());
  window.addEventListener("roadinsight:theme",()=>{
   if(!this.map)return;
   this.map.setOptions({styles:roadTheme.streetStyles()});
   this.shade(this.current?.districtFeature);
   this.styleAreas();
  });
  this.epoch=0;
  window.addEventListener("roadinsight:google-error",()=>{
   this.unauthorized=true;
   if(this.current)this.fail();
  });
 }
 updateBack(){
  const target=this.current&&!this.current.districtFeature?this.current.scope:this.parentScope();
  this.back.hidden=!target&&!this.previousViews.length;
  this.back.textContent=this.previousViews.length?"← 返回上一層":"← 返回"+target+"總覽";
 }
 resizeDistrict(zoom){
  const initial=this.current?.districtCamera;
  const center=this.map?.getCenter();
  // Never pull a manually panned or zoomed street back to the district overview.
  if(!initial||!center||zoom===initial.zoom||Math.abs(this.map.getZoom()-initial.zoom)>.01||
    Math.abs(center.lat()-initial.center.lat)>.00001||Math.abs(center.lng()-initial.center.lng)>.00001)return;
  initial.zoom=zoom;
  this.map.setZoom(zoom);
 }
 rememberView(nextFocus){
  if(!this.current){
   this.overviewScroll=this.list.scrollTop;
   return;
  }
  // Reopening a popup or superseding a pending lookup isn't another level.
  if(this.pending||sameReportMarker(this.current.focus,nextFocus))return;
  this.previousViews.push({
   view:this.current,scroll:this.list.scrollTop,
   camera:{center:this.map.getCenter(),zoom:this.map.getZoom()}
  });
 }
 cancelPending(){
  ++this.epoch;
  clearTimeout(this.timeout);
  clearTimeout(this.tileTimer);
  this.pending=false;
  this.info?.close();
 }
 goBack(){
  if(!this.current||this.current.districtFeature){
   if(this.parentScope())this.returnToParent();
   return;
  }
  const last=this.previousViews.pop();
  if(!last){
   this.close();
   this.list.scrollTop=this.overviewScroll;
   return;
  }
  // Restore the actual camera and reapply the old selection to the latest
  // feed. Don't rerun address lookups or resurrect expired report rows.
  this.cancelPending();
  this.current=last.view;
  this.updateBack();
  this.status.textContent=this.current.warning||"";
  this.onFocus();
  this.list.scrollTop=last.scroll;
  this.map.moveCamera(last.camera);
  this.update(this.focusedItems());
 }
 build({Map:GoogleMap,InfoWindow,OverlayView},camera){
  this.map=new GoogleMap(this.node,{...camera,mapTypeId:"roadmap",minZoom:6,maxZoom:19,isFractionalZoomEnabled:true,styles:roadTheme.streetStyles(),
   mapTypeControl:false,streetViewControl:false,fullscreenControl:false,clickableIcons:false,
   gestureHandling:"greedy",scaleControl:true,tilt:0});
  this.info=new InfoWindow({maxWidth:320,headerDisabled:true,pixelOffset:new google.maps.Size(0,-12)});
  // Google auto-pans to the map edge, but cannot see the return buttons above it.
  this.info.addListener("domready",()=>{
   const content=this.info.getContent();
   if(!this.current||!content?.isConnected)return;
   const actions=this.back.parentElement.getBoundingClientRect();
   const box=content.getBoundingClientRect();
   const overlap=actions.bottom+14-box.top;
   if(overlap>0&&box.left<actions.right+14&&box.right>actions.left){
    this.map.panBy(0,-Math.ceil(overlap));
   }
  });
  this.shade=districtShade(this.map);
  this.styleAreas();
  this.map.data.addListener("click",event=>{
   if(this.info.getContent()?.isConnected){this.info.close();return}
   const area=this.current?.areas?.[event.feature.getProperty("reportArea")];
   if(area)this.locate(area.items);
  });
  const street=this;
  this.layer=new class extends OverlayView {
   onAdd(){
    this.root=document.createElement("div");
    this.getPanes().overlayMouseTarget.append(this.root);
    this.draw();
   }
   onRemove(){this.root.remove()}
   draw(){
    if(!this.root||!street.current)return;
    const projection=this.getProjection();
    if(!projection||!Number.isFinite(street.map.getZoom()))return;
    const zoom=street.map.getZoom();
    if(this.zoom!==zoom){
     this.zoom=zoom;
     this.pins=street.groups(zoom);
     const nodes=this.pins.map(pin=>{
      const dot=text(pin.items.length>1?String(pin.items.length):"","button");
      dot.className=pin.className;
      dot.type="button";
      dot.title=pin.label;
      dot.setAttribute("aria-label",pin.label);
      pin.location=new google.maps.LatLng(...pin.position);
      OverlayView.preventMapHitsAndGesturesFrom(dot);
      dot.addEventListener("click",()=>street.locate(pin.items));
      pin.dot=dot;
      if(pin.caption){
       const label=text(pin.caption,"span");
       label.className="street-caption";
       dot.append(label);
      }
      return dot;
     });
     this.root.replaceChildren(...nodes);
    }
    for(const pin of this.pins){
     const pixel=projection.fromLatLngToDivPixel(pin.location);
     if(pixel)pin.dot.style.transform="translate("+pixel.x+"px,"+pixel.y+"px) translate(-50%,-50%)";
    }
    // The initial map idle event can precede mounting the overlay.
    if(street.pending&&street.ready)queueMicrotask(()=>street.reveal());
   }
  }();
  this.layer.setMap(this.map);
  this.map.addListener("click",()=>this.info.close());
  this.map.addListener("zoom_changed",()=>this.info.close());
  this.map.addListener("idle",()=>{
   const bounds=this.map.getBounds();
   if(bounds)for(const pin of this.layer.pins||[])pin.dot.tabIndex=bounds.contains(pin.location)?0:-1;
   this.reveal();
  });
  this.map.addListener("tilesloaded",()=>this.readyToShow());
 }
 showDetails(pin,preferred){
  const content=this.popup(pin.items,preferred);
  const close=text("×","button");
  close.type="button";
  close.className="report-popup-close";
  close.setAttribute("aria-label","關閉通報詳情");
  close.addEventListener("click",()=>this.info.close());
  content.prepend(close);
  this.info.setPosition(pin.location);
  this.info.setContent(content);
  this.info.open({map:this.map,shouldFocus:false});
 }
 styleAreas(){
  this.map.data.setStyle(feature=>feature.getProperty("reportArea")==null?
   {clickable:false,strokeColor:roadTheme.colors.accent,strokeWeight:2.5,strokeOpacity:.95,fillColor:roadTheme.colors.accent,fillOpacity:.055}:
   {fillColor:"#ffbf42",fillOpacity:.09,strokeColor:roadTheme.colors.warning,strokeWeight:2,strokeOpacity:.9});
 }
 drawAreas(){
  if(!this.map)return;
  // Keep the detailed district outline mounted through all playback frames.
  const district=this.current?.districtFeature;
  if(district&&this.outlined===district)return;
  this.shade(district);
  this.outlined=district;
  this.map.data.forEach(feature=>this.map.data.remove(feature));
  if(district){
   this.map.data.addGeoJson(district);
   return;
  }
  this.current?.areas?.forEach(({feature},index)=>{
   if(feature)this.map.data.addGeoJson({...feature,properties:{reportArea:index}});
  });
 }
 update(items){
  if(!this.current||!this.layer)return;
  if(items&&this.current.areas?.length){
   const latest=new Map(items.map(i=>[i.uid,i]));
   for(const area of this.current.areas){
    area.items=area.items.map(i=>latest.get(i.uid)).filter(i=>i?.approx&&i.city===area.city&&
     (area.district?i.anchor?.level==="district"&&i.district===area.district:i.anchor?.level==="city"));
   }
   this.current.areas=this.current.areas.filter(area=>area.items.length);
  }
  if(items)this.drawAreas();
  this.layer.zoom=null;
  this.layer.draw();
  if(!this.pending)this.info.close();
 }
 readyToShow(){
  this.ready=true;
  this.reveal();
 }
 reveal(){
  if(!this.pending||!this.ready||!this.current?.cameraReady||!this.map.getBounds()||!this.layer.pins)return;
  if(this.layer.zoom!==this.map.getZoom())return;
  clearTimeout(this.tileTimer);
  clearTimeout(this.timeout);
  this.pending=false;
  this.status.textContent=this.current.warning||"";
  this.stage.classList.add("show-streets");
  this.node.inert=false;
  $("live-map").inert=true;
  const {item}=this.current;
  if(item){
   const pin=this.layer.pins.find(g=>g.items.some(i=>i.uid===item.uid))||
    this.current.areas?.find(g=>g.items.some(i=>i.uid===item.uid));
   if(pin)this.showDetails(pin,item);
  }
 }
 async open({center,zoom,scope,fallback,prepare,lookup,focus,districtFeature}){
  this.rememberView(focus);
  const epoch=++this.epoch;
  this.current={fallback,focus,scope,districtFeature};
  this.onFocus();
  this.pending=true;
  this.ready=false;
  this.updateBack();
  this.status.textContent=lookup?"正在用 Google 地圖查詢地址…":"載入 Google 地圖中…";
  this.info?.close();
  // A new address lookup may take several seconds. Retire the old scope
  // immediately so its pins cannot be clicked during that interval.
  if(this.stage.classList.contains("show-streets")){
   this.drawAreas();
   this.update();
  }
  clearTimeout(this.timeout);
  clearTimeout(this.tileTimer);
  this.timeout=setTimeout(()=>this.fail(),15000);
  if(!config.googleEnabled||this.unauthorized){this.fail();return}
  try{
   const lib=await loadGoogleMaps();
   if(epoch!==this.epoch)return;
   if(prepare){
    const view=await prepare(()=>epoch===this.epoch);
    if(epoch!==this.epoch)return;
    Object.assign(this.current,view);
    center=view.center;zoom=view.zoom;
   }
   const camera={center:{lat:center.lat,lng:center.lng},zoom:districtFeature?zoom:Math.floor(zoom)};
   if(districtFeature)this.current.districtCamera=camera;
   this.current.cameraReady=true;
   this.ready=false;
   // Keep the overview visible until the streets arrive. A cached camera can
   // settle without another tilesloaded event, so also allow a timed reveal.
   this.tileTimer=setTimeout(()=>this.readyToShow(),1100);
   if(!this.map)this.build(lib,camera);
   else{
    const before=this.map.getCenter();
    const same=before&&before.equals(camera.center)&&this.map.getZoom()===camera.zoom;
    this.map.moveCamera(camera);
    this.update();
    if(same)this.readyToShow();
   }
   this.drawAreas();
  }catch{
   if(epoch===this.epoch)this.fail();
  }
 }
 close(){
  const wasOpen=!!this.current;
  this.cancelPending();
  this.previousViews.length=0;
  this.current=null;
  if(wasOpen)this.onFocus();
  this.drawAreas();
  this.updateBack();
  this.node.inert=true;
  $("live-map").inert=false;
  this.stage.classList.remove("show-streets");
  this.status.textContent="";
 }
 fail(){
  if(!this.current)return;
  const {fallback}=this.current;
  this.close();
  this.status.textContent="街道底圖暫時無法載入，請稍後再試。";
  fallback?.();
 }
}
