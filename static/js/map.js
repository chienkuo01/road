"use strict";
const $ = id => document.getElementById(id);
const config = window.ROADINSIGHT_CONFIG;
const map = L.map("map", {trackResize:false,zoomSnap:.05,minZoom:6,maxZoom:19,preferCanvas:true,zoomAnimation:true,fadeAnimation:true}).setView([23.7,120.9],7);
L.control.scale({position:"bottomleft",metric:true,imperial:false,maxWidth:100}).addTo(map);
map.attributionControl.setPrefix(false);
map.attributionControl.addAttribution("行政界線：內政部國土測繪中心");
const districtLabels=L.layerGroup(),countyMap=new Map(),districtMap=new Map();
const geometryCache=new Map();let districtDetail=false,detailPending=false;
map.createPane("nationalContext");map.getPane("nationalContext").style.zIndex=390;
map.createPane("districtContext");map.getPane("districtContext").style.zIndex=405;
// Use native path enter/leave events even on a fast pass across small counties.
const countyRenderer=L.svg({pane:"nationalContext",padding:.12});
const districtRenderer=L.svg({pane:"districtContext",padding:.12});
// Keep the outline above both map renderers without changing hit-test order.
const highlightPane=map.createPane("regionHighlight");
highlightPane.style.cssText="z-index:450;pointer-events:none";
const highlightRenderer=L.svg({pane:"regionHighlight",padding:.12});
const regionOutline=L.polygon([],{
 pane:"regionHighlight",renderer:highlightRenderer,interactive:false,
 color:roadTheme.colors.focus,weight:2.7,opacity:1,fillOpacity:.07,smoothFactor:.15
});
let highlightedRegion=null,tipRegion=null;
function highlightRegion(layer){
 if(!layer||highlightedRegion===layer)return;
 highlightedRegion=layer;
 regionOutline.setLatLngs(layer.getLatLngs()).addTo(map);
}
function clearHighlight(layer){
 if(tipRegion&&(!layer||layer===tipRegion)){
  tipRegion.closeTooltip();
  tipRegion=null;
 }
 if(!highlightedRegion||(layer&&highlightedRegion!==layer))return;
 highlightedRegion=null;
 regionOutline.remove();
}
map.on("movestart moveend",()=>clearHighlight());
map.getContainer().addEventListener("mouseleave",()=>clearHighlight());
function fetchGeo(url){
 if(geometryCache.has(url))return geometryCache.get(url);
 const task=fetch(url,{cache:"default"}).then(r=>{if(!r.ok)throw Error("行政區圖資無法載入");return r.json()}).catch(e=>{geometryCache.delete(url);throw e});
 geometryCache.set(url,task);
 // Bound the in-memory cache; browser HTTP cache still handles revisits.
 if(geometryCache.size>7)geometryCache.delete(geometryCache.keys().next().value);
 return task;
}
let counties,nationalBounds,districtLayer,summary,districtStats,selected="",selectedDistrict="",ready=false,regionVersion=0,summaryVersion=0;
let selectedCause="",causeData,causeController;
const mapTotals=()=>selectedCause?causeData:summary;
const regionTotals=()=>selectedCause?causeData?.regions[selected]:districtStats;
let locatorButton,locatorCanvas,locatorPaths,nationalGeoData,districtGeoData;
const islandViews=new Map(),districtInsets=new Map(),rankRows=new Map();
const islandObserver=new ResizeObserver(drawIslands);
function insetProjection(bounds,width,height,pad){
 const nw=map.project(bounds.getNorthWest(),0),se=map.project(bounds.getSouthEast(),0);
 const scale=Math.min((width-2*pad)/(se.x-nw.x),(height-2*pad)/(se.y-nw.y));
 const ox=(width-scale*(se.x-nw.x))/2,oy=(height-scale*(se.y-nw.y))/2;
 return (lat,lon)=>{
  const p=map.project([lat,lon],0);
  return {x:ox+(p.x-nw.x)*scale,y:oy+(p.y-nw.y)*scale};
 };
}
function countyPath(feature,project){
 const path=new Path2D(),g=feature.geometry,polygons=g.type==="Polygon"?[g.coordinates]:g.coordinates;
 for(const polygon of polygons)for(const ring of polygon){
  ring.forEach(([lon,lat],i)=>{
   const {x,y}=project(lat,lon);
   if(i===0)path.moveTo(x,y);else path.lineTo(x,y);
  });
  path.closePath();
 }
 return path;
}
function setupLocator(geo){
 nationalGeoData=geo;
 const control=L.control({position:"topright"});
 control.onAdd=()=>{
   locatorButton=document.createElement("button");locatorButton.className="taiwan-locator";locatorButton.title="返回全台灣";
   locatorButton.setAttribute("aria-label","返回全台灣");locatorButton.hidden=true;
   locatorCanvas=document.createElement("canvas");locatorCanvas.width=250;locatorCanvas.height=300;
   locatorButton.append(locatorCanvas);L.DomEvent.disableClickPropagation(locatorButton);L.DomEvent.disableScrollPropagation(locatorButton);
   locatorButton.addEventListener("click",reset);return locatorButton;
 };
 control.addTo(map);
 const project=insetProjection(nationalBounds,250,300,14);
 locatorPaths=geo.features.map(f=>[norm(f.properties.name),countyPath(f,project)]);
}
function setupIslands(){
 // Zoom in on each main island group. Selecting it opens the whole county.
 for(const [name,label,sw,ne] of [
  ["連江縣","連江縣（馬祖）",[26.135,119.90],[26.245,120.025]],
  ["金門縣","金門縣",[24.38,118.20],[24.54,118.49]],
  ["澎湖縣","澎湖縣",[23.47,119.445],[23.70,119.71]]
 ]){
  const layer=countyMap.get(name);
  if(!layer)continue;
  const button=text("","button"),canvas=document.createElement("canvas");
  canvas.width=300;canvas.height=200;canvas.setAttribute("aria-hidden","true");
  button.append(canvas,label);
  islandViews.set(name,{button,canvas,bounds:L.latLngBounds(sw,ne)});
  linkCounty(button,name);
  $("islands").append(button);
 }
 for(const {canvas} of islandViews.values())islandObserver.observe(canvas);
 $("islands").hidden=!!selected;
}
function setupDistrictInsets(){
 for(const name of outlyingDistricts[selected]||[]){
  const layer=districtMap.get(name);
  if(!layer)continue;
  const button=text("","button"),canvas=document.createElement("canvas");
  canvas.setAttribute("aria-hidden","true");
  button.append(canvas,name);
  button.onclick=()=>chooseDistrict(name);
  districtInsets.set(name,{button,canvas,bounds:viewBounds(layer)});
  $("islands").append(button);
  islandObserver.observe(canvas);
 }
}
function drawIslands(){
 const views=selected?districtInsets:islandViews;
 for(const [name,{button,canvas,bounds}] of views){
  if(!canvas.clientWidth)continue;
  canvas.width=canvas.clientWidth*2;canvas.height=canvas.clientHeight*2;
  const ctx=canvas.getContext("2d"),count=selected?regionTotals()?.districts[name]:mapTotals()?.cities[name];
  const project=insetProjection(bounds,canvas.width,canvas.height,7);
  const path=countyPath((selected?districtMap:countyMap).get(name).feature,project);
  ctx.fillStyle=color(count);ctx.strokeStyle=roadTheme.colors.line;ctx.lineWidth=1.6;
  ctx.fill(path,"evenodd");ctx.stroke(path);
  if(causeData&&count){
   ctx.save();ctx.clip(path,"evenodd");
   paintCauseDots(ctx,canvas.width,canvas.height,[causeData.regions[selected||name]],project,10,3.6);
   ctx.restore();
  }
  button.title=count==null?name:name+"　"+fmt(count)+" 件";
 }
}
function linkCounty(button,name){
 function highlight(on){
  if(selected)return;
  const layer=countyMap.get(name);
  if(on)highlightRegion(layer);
  else clearHighlight(layer);
  islandViews.get(name)?.button.classList.toggle("highlight",on);
 }
 button.addEventListener("mouseenter",()=>highlight(true));
 button.addEventListener("mouseleave",()=>highlight(false));
 button.addEventListener("focus",()=>highlight(true));
 button.addEventListener("blur",()=>highlight(false));
 button.addEventListener("click",()=>{
  highlight(false);
  if(selected===name)returnCounty();else chooseCounty(name);
 });
}
function drawLocator(){
 if(!locatorButton)return;
 locatorButton.hidden=!selected;
 if(!selected||!locatorPaths)return;
 const ctx=locatorCanvas.getContext("2d");ctx.clearRect(0,0,250,300);
 const palette=roadTheme.colors;
 for(const [name,path] of locatorPaths){
   ctx.fillStyle=name===selected?palette.accent:palette.land;ctx.strokeStyle=name===selected?palette.focus:palette.line;ctx.lineWidth=name===selected?1.9:.7;
   ctx.fill(path,"evenodd");ctx.stroke(path);
 }
}
const fmt=n=>Number(n).toLocaleString("zh-TW"),norm=s=>String(s||"").replaceAll("台","臺");
const status=s=>$("status").textContent=s||"";
const category=()=>$("category-select").value;
const reduced=window.matchMedia("(prefers-reduced-motion: reduce)").matches;
function text(value,tag="div"){const e=document.createElement(tag);e.textContent=value;return e}
function thresholds(district=!!selected){return district?(category()==="A1"?[5,15,30]:[500,2000,4000]):(category()==="A1"?[25,75,125]:[4000,12000,25000])}
function band(n,district){
 const [a,b,c]=thresholds(district);
 return n>=c?3:n>=b?2:n>=a?1:0;
}
function color(n){
 if(selectedCause||n==null)return roadTheme.colors.land;
 return roadTheme.colors.bands[band(n)];
}
function style(f){
 const n=norm(f.properties.name),palette=roadTheme.colors;
 if(selected&&n!==selected)return {color:palette.line,weight:1.1,opacity:palette.dark?.28:.38,
  fillColor:palette.dark?"#131a21":palette.land,fillOpacity:palette.dark?1:.42,smoothFactor:.2};
 // The overview geometry is simplified differently. Let the district paths
 // own the edge once loaded so the coarse county line cannot peek through.
 if(selected)return {color:palette.focus,weight:2.6,opacity:districtLayer?0:1,fillColor:palette.land,fillOpacity:districtLayer?0:.65,smoothFactor:.2};
 return {color:selectedCause?palette.line:palette.edge,weight:1.65,opacity:1,fillColor:color(mapTotals()?.cities[n]),fillOpacity:1,smoothFactor:.2};
}
function districtStyle(f){
 const n=norm(f.properties.name),active=n===selectedDistrict;
 const muted=selectedDistrict&&!active;
 const palette=roadTheme.colors;
 if(muted&&palette.dark)return {color:palette.line,weight:1.2,opacity:.28,fillColor:"#131a21",fillOpacity:1,smoothFactor:.15};
 return {color:active?palette.focus:selectedCause?palette.line:palette.edge,weight:active?2.8:1.55,opacity:muted?.46:1,fillColor:color(regionTotals()?.districts[n]),fillOpacity:muted?.21:1,smoothFactor:.15};
}
function legend(){
 const box=$("legend"),[a,b,c]=thresholds();box.replaceChildren(text(selected?"行政區事故件數":"縣市事故件數","span"));
 box.classList.toggle("street-legend",!!selectedDistrict);
 const colors=roadTheme.colors.bands;
 let entries=(selected?districtStats:summary)?[[colors[0],"0–"+fmt(a-1)],[colors[1],fmt(a)+"–"+fmt(b-1)],[colors[2],fmt(b)+"–"+fmt(c-1)],[colors[3],fmt(c)+"+"]]:[[roadTheme.colors.land,"尚未連線"]];
 if(selectedDistrict||selectedCause){
  box.replaceChildren(text("事故類別","span"));
  entries=[[accidentColors.A1,"A1 死亡事故"],[accidentColors.A2,"A2 傷害事故"]]
   .filter(([,label])=>label.startsWith(category()));
 }
 entries.forEach(([col,label])=>{const s=document.createElement("span"),i=document.createElement("i");i.style.background=col;s.append(i,document.createTextNode(label));box.append(s)});
 if(selectedDistrict)box.append(text(category()?"數字為事故件數":"數字為總件數，外圈顯示兩類占比","span"));
}
function tip(name,number){const d=document.createElement("div");d.append(text(name,"strong"),text(number==null?"資料載入中或未連線":fmt(number)+" 件"));return d}
function bindRegionTip(layer,content){
 layer.bindTooltip(content,{className:"county-tooltip"});
 layer.on("tooltipopen",({tooltip})=>{
  if(layer===countyMap.get(selected)){layer.closeTooltip();return}
  if(tipRegion&&tipRegion!==layer)tipRegion.closeTooltip();
  tipRegion=layer;
  const bounds=viewBounds(layer),size=map.getSize();
  const nw=map.latLngToContainerPoint(bounds.getNorthWest());
  const se=map.latLngToContainerPoint(bounds.getSouthEast());
  const box=tooltip.getElement(),pad=10;
  // Choose the side with the most space. Clamp the tip inside small screens.
  const left=nw.x>size.x-se.x;
  const pos=left?nw.x-pad-box.offsetWidth/2:se.x+pad+box.offsetWidth/2;
  const clamp=(x,limit,width)=>Math.max(width/2+4,Math.min(limit-width/2-4,x));
  tooltip.options.direction="center";
  tooltip.setLatLng(map.containerPointToLatLng([
   clamp(pos,size.x,box.offsetWidth),clamp((nw.y+se.y)/2,size.y,box.offsetHeight)
  ]));
 });
}
function updateBackButton(){
 $("back").hidden=!selected;
 $("back-label").textContent=googleStreet.previousViews.length?"返回上個視角":selectedDistrict?"返回縣市":"返回全台";
}
function showMapFilters(id,primary,cause,settings=""){
 const node=$(id);
 node.replaceChildren(text(primary,"span"));
 if(settings)node.append(text(" · "+settings,"span"));
 if(cause){
  const label=text(cause.replaceAll(",","，"),"span");
  label.className="applied-cause";
  node.append(label);
 }
}
function updateSelection(){
 drawLocator();
 for(const {button} of islandViews.values())button.hidden=!!selected;
 $("islands").hidden=!!selectedDistrict||!!selected&&!districtInsets.size;
 if(selected)drawIslands();
 markRanking();
 refreshCauses();
 updateBackButton();
 $("city-select").value=selected;$("district-select").hidden=!selected;
 $("district-select").value=selectedDistrict;
 const count=selectedDistrict?regionTotals()?.districts[selectedDistrict]:selected?mapTotals()?.cities[selected]:causeData?.total;
 $("map-scope").textContent=selected+selectedDistrict||"全台灣";
 showMapFilters("distribution-applied",category()||"A1 + A2",selectedCause);
 $("selection").textContent=count!=null?fmt(count)+" 件":selectedCause?"篩選中…":"";
 drawCauseDots();
 const issues=regionTotals()?.issues?.[selectedDistrict]||0;
 $("location-issues").hidden=!issues;
 $("location-issues").textContent="查看"+selectedDistrict+"位置比對紀錄 →";
}
function clearDistrict(){
 clearHighlight();
 for(const {button,canvas} of districtInsets.values()){
  islandObserver.unobserve(canvas);
  button.remove();
 }
 districtInsets.clear();
 if(districtLayer&&map.hasLayer(districtLayer))map.removeLayer(districtLayer);
 if(map.hasLayer(districtRenderer))map.removeLayer(districtRenderer);
 districtLabels.clearLayers();if(map.hasLayer(districtLabels))map.removeLayer(districtLabels);
 districtLayer=null;districtGeoData=null;districtMap.clear();districtStats=null;districtDetail=false;detailPending=false;
 // Keep the original "全部行政區" option when switching counties.
 $("district-select").options.length=1;
}
// A direct visit to the reports page can leave this map hidden until its
// first non-zero layout. Reserve null for a manual pan or zoom.
let overviewZoom=map.getZoom();
map.on("dragstart",()=>{overviewZoom=null});
// During a county flight the intermediate zoom is not a user adjustment.
// A sidebar resize can still refit the destination before the flight ends.
map.on("zoomend",()=>{
 if(overviewZoom!==null&&Math.abs(map.getZoom()-overviewZoom)>.01)overviewZoom=null;
});
function fitOverview(bounds,padding,animate,maxZoom=map.getMaxZoom()){
 const options={padding,maxZoom};
 overviewZoom=Math.min(maxZoom,map.getBoundsZoom(bounds,false,L.point(padding).multiplyBy(2)));
 if(animate&&!reduced)map.flyToBounds(bounds,{...options,duration:.42});
 else map.fitBounds(bounds,{...options,animate:false,reset:true});
}
function fitCounty(animate=true){
 fitOverview(viewBounds(districtLayer,selected),countyPadding(map.getSize(),wideMap()?8:22),animate,14);
}
// Main island coastline, rounded out from taiwan-counties.geojson. Keep all
// islands in nationalBounds for the locator, panning and county selection.
const mainlandBounds=L.latLngBounds([21.89,120.00],[25.31,122.01]);
function fitTaiwan(animate=false){
 const {x:width,y:height}=map.getSize();
 if(!nationalBounds||selected||!width||!height)return;
 const margin=overviewMargin(map.getSize(),wideMap()?6:Math.max(8,Math.round(Math.min(width,height)*.02)));
 fitOverview(mainlandBounds,[margin,margin],animate);
}
// Ignore zero-sized layouts during rotation on a different tab. A visible
// map may need fitting even when Leaflet already cached the new dimensions.
function layoutDistribution(){
 const view=$("map-view");
 if(view.hidden||view.classList.contains("hotspots-on")||!$("map").clientWidth||!$("map").clientHeight)return;
 // Leaflet's maxBounds responds to moveend with an animated pan. Defer
 // that check until the new zoom is set so the old pan cannot move it.
 map.invalidateSize({animate:false,debounceMoveend:true});
 if(selectedDistrict){
  if(googleStreet.active)googleStreet.resizeDistrict();
  return;
 }
 if(overviewZoom===null)return;
 if(districtLayer)fitCounty(false);
 else fitTaiwan();
}
new ResizeObserver(layoutDistribution).observe($("map"));
function showLabels(){
 districtLabels.clearLayers();
 if(selected?(!districtLayer||!map.hasLayer(districtLayer)):(!summary||selectedCause))return;
 const layers=selected?districtMap:countyMap;
 const counts=selected?regionTotals()?.districts:mapTotals()?.cities;
 const used=labelObstacles($("map"),document.querySelectorAll(
  "#map .leaflet-control,#back,#map-center,.map-layout>.island-picker>.island-toggle"));
 layers.forEach((layer,name)=>{
   const b=viewBounds(layer),nw=map.latLngToContainerPoint(b.getNorthWest()),se=map.latLngToContainerPoint(b.getSouthEast());
   if(Math.abs(se.x-nw.x)<(selected?32:46)||Math.abs(se.y-nw.y)<(selected?14:24))return;
   layer.labelCenter??=regionCenter(layer,map.options.crs);
   const center=regionLabelPosition(map,layer,used,name.length*6.5+2,selected?undefined:phoneLabelOffsets,!selected);
   if(!center)return;
   const label=document.createElement("span");label.textContent=name;
   const opacity=selectedDistrict&&name!==selectedDistrict?.35:1;
   const count=counts?.[name];
   const level=count==null||opacity<1?null:band(count);
   if(level!==null)label.style.setProperty("--label-bg","var(--band-"+(level+1)+")");
   const inverse=level!==null&&level>=2;
   const className="district-name"+(selectedCause?" over-dots":inverse?" inverse":"");
   L.marker(center,{opacity,interactive:false,keyboard:false,icon:L.divIcon({className,html:label,iconSize:[70,18],iconAnchor:[35,9]})}).addTo(districtLabels);
 });
 if(!map.hasLayer(districtLabels))districtLabels.addTo(map);
}
async function loadDistrictStats(name,epoch){
 const cat=category(),params=new URLSearchParams({city:name,category:cat});
 try{
   const r=await fetch("/api/districts?"+params),d=await r.json();
   if(epoch!==regionVersion||selected!==name||cat!==category())return;
   if(!d.ok){status(d.error);return}
   districtStats=d;if(districtLayer){districtLayer.setStyle(districtStyle);showLabels()}
   updateSelection();legend();
   if(!selectedDistrict&&districtLayer)status(!selectedCause&&d.unrecognized?fmt(d.unrecognized)+" 筆事故行政區未識別。":"");
 }catch(e){if(epoch===regionVersion&&cat===category())status("行政區統計載入失敗。")}
}
function renderDistricts(geo){
 districtGeoData=geo;
 if(districtLayer&&map.hasLayer(districtLayer))map.removeLayer(districtLayer);
 districtMap.clear();
 districtLayer=L.geoJSON(geo,{renderer:districtRenderer,pane:"districtContext",style:districtStyle,onEachFeature(f,layer){
   const n=norm(f.properties.name);districtMap.set(n,layer);
   layer.labelCenter=regionCenter(layer,map.options.crs);
   bindRegionTip(layer,()=>tip(n,regionTotals()?.districts[n]));
   layer.on("mouseover",()=>{if(!selectedDistrict)highlightRegion(layer)});
   layer.on("mouseout",()=>clearHighlight(layer));
   layer.on("click",()=>chooseDistrict(n));
 }}).addTo(map);
 const county=countyMap.get(selected);
 if(county)county.setStyle(style(county.feature));
 setupDistrictInsets();
 if(googleStreet.active||googleStreet.pending)googleStreet.setBoundaries();
}
async function refineDistricts(){
 if(!selected||districtDetail||detailPending||(!selectedDistrict&&map.getZoom()<11)||!districtLayer)return;
 const name=selected,epoch=regionVersion;detailPending=true;
 try{
   const geo=await fetchGeo(config.districtDetailBase+encodeURIComponent(name)+".geojson");
   if(epoch!==regionVersion||selected!==name)return;
   // Keep the same SVG paths between pointerdown and click as detail arrives.
   for(const feature of geo.features){
    const layer=districtMap.get(norm(feature.properties.name));
    if(layer){
     layer.feature=feature;
     layer.setLatLngs(L.GeoJSON.geometryToLayer(feature).getLatLngs());
     layer.labelCenter=regionCenter(layer,map.options.crs);
    }
    if(layer&&layer===highlightedRegion)regionOutline.setLatLngs(layer.getLatLngs());
   }
   districtDetail=true;districtGeoData=geo;
   if(googleStreet.active||googleStreet.pending)googleStreet.setBoundaries();
   showLabels();
 }catch(e){/* Coarser but valid boundaries remain visible. */}
 finally{if(epoch===regionVersion)detailPending=false}
}
async function chooseCounty(name){
 if(!countyMap.has(name))return;
 countyMap.get(name).closeTooltip();
 googleStreet.close();
 const epoch=++regionVersion;selected=name;selectedDistrict="";map.closePopup();clearDistrict();updateSelection();counties.setStyle(style);status("載入行政區…");

 // Start map and statistics requests together, not after the animation.
 loadDistrictStats(name,epoch);
 try{
   const geo=await fetchGeo(config.districtBase+encodeURIComponent(name)+".geojson");
   if(epoch!==regionVersion)return;
   renderDistricts(geo);
   districtMap.forEach((_,n)=>$("district-select").append(new Option(n,n)));
   if(!districtMap.size)throw Error("沒有可用的行政區界線");
   fitCounty();updateSelection();legend();if(districtStats)status(!selectedCause&&districtStats.unrecognized?fmt(districtStats.unrecognized)+" 筆事故行政區未識別。":"");
 }catch(e){if(epoch===regionVersion){clearDistrict();selected="";counties.setStyle(style);updateSelection();legend();status(e.message)}}
}
function chooseDistrict(name){
 if(!districtMap.has(name))return;
 if(selectedDistrict===name&&(googleStreet.active||googleStreet.pending))return;
 googleStreet.close();
 map.stop();
 map.closePopup();
 districtLayer.eachLayer(layer=>layer.closeTooltip());
 clearHighlight();
 selectedDistrict=name;
 updateSelection();
 districtLayer.setStyle(districtStyle);
 showLabels();
 legend();
 status("");
 const {center,zoom}=districtCamera();
 const duration=reduced?0:380;
 // Load the street view in parallel with the flight to the same center and scale.
 map.flyTo(center,zoom,{animate:!reduced,duration:duration/1000});
 googleStreet.open(center,zoom,duration);
 refineDistricts();
}
function districtCamera(){
 const bounds=viewBounds(districtMap.get(selectedDistrict));
 // Fit in projected pixels so the longer dimension fills the available viewport.
 const nw=map.project(bounds.getNorthWest(),0),se=map.project(bounds.getSouthEast(),0);
 const center=map.unproject(nw.add(se).divideBy(2),0);
 const size=map.getSize();
 const padding=wideMap()?12:Math.max(12,Math.min(size.x,size.y)*.04);
 const scale=Math.min((size.x-2*padding)/(se.x-nw.x),(size.y-2*padding)/(se.y-nw.y));
 const zoom=Math.max(map.getMinZoom(),Math.min(map.getMaxZoom(),map.getScaleZoom(scale,0)));
 return {center:{lat:center.lat,lng:center.lng},zoom};
}
function returnCounty(){
 googleStreet.close();
 selectedDistrict="";
 updateSelection();
 legend();
 status("");
 if(districtLayer){
  districtLayer.setStyle(districtStyle);
  showLabels();
  fitCounty();
 }
}
function reset(){
 map.stop();
 clearHighlight();
 googleStreet.close();
 ++regionVersion;selected=selectedDistrict="";clearDistrict();map.closePopup();
 if(counties&&!map.hasLayer(counties))counties.addTo(map);
 if(counties)counties.setStyle(style);updateSelection();legend();status("");fitTaiwan(true);
}
$("map-center").addEventListener("click",reset);
$("back").addEventListener("click",()=>{
 if(googleStreet.restoreView())return;
 if(selectedDistrict)returnCounty();
 else reset();
});
$("city-select").addEventListener("change",e=>e.target.value?chooseCounty(e.target.value):reset());
$("district-select").addEventListener("change",e=>e.target.value?chooseDistrict(e.target.value):returnCounty());
function qualityNote(point){
 if(point.method==="unmapped")return "無對應的國道里程樁，未標在地圖上";
 if(point.method==="conflict")return "里程樁"+(point.reference_area?"位於"+point.reference_area:"在區界外")+"，未標在地圖上";
 const methods={milepost:"依國道里程樁推估",door:"依門牌位置推估",intersection:"依同路口歷史座標推估",address:"依同門牌歷史座標推估"};
 if(methods[point.method])return methods[point.method];
 const notes={missing:"未提供有效座標",outside:"座標在現有行政區界線外",
  mismatch:"座標落在"+point.actual_area+"，與地址行政區不符",shared:"多個地址共用此座標，位置僅供參考"};
 return notes[point.reason]||"";
}
const accidentDialog=$("accident-dialog"),accidentBody=$("accident-content");
let dialogVersion=0;
closeOnBackdrop(accidentDialog);
$("accident-close").onclick=()=>accidentDialog.close();
accidentDialog.addEventListener("close",()=>{dialogVersion++;accidentBody.replaceChildren()});
function dialogPage(title,back){
 $("accident-title").textContent=title;
 $("accident-prev").hidden=!back;
 $("accident-prev").onclick=back||null;
 accidentBody.replaceChildren();accidentBody.scrollTop=0;
 if(!accidentDialog.open)accidentDialog.showModal();
 return ++dialogVersion;
}
function accidentRow(title,description,action){
 const row=text("","button");
 row.className="accident-row";
 row.append(text(title,"strong"),text(description,"span"));
 row.onclick=action;accidentBody.append(row);
}
function groupTip({records,fatal},canZoom,onAction){
 const box=text("");
 box.className="group-tip";
 box.tabIndex=-1;
 box.setAttribute("role","dialog");
 box.setAttribute("aria-label",fmt(records.length)+" 件事故");
 for(const [key,label,count] of [["A1","死亡事故",fatal],["A2","傷害事故",records.length-fatal]]){
  const row=text(""),dot=text("","i");
  dot.style.background=accidentColors[key];
  row.append(dot,text(key+" "+label,"span"),text(fmt(count)+" 件","strong"));
  box.append(row);
 }
 const action=text(canZoom?"放大查看":"查看事故清單","button");
 action.type="button";
 action.onclick=onAction;
 box.append(action);
 return box;
}
function showGroup(records,back){
 const items=records.slice().sort((a,b)=>[b.date,b.time].join("").localeCompare([a.date,a.time].join("")));
 const nearby=differentLocations(items);
 dialogPage((nearby?"鄰近事故":"同一座標")+" · "+fmt(items.length)+" 件",back);
 const fatal=items.filter(p=>p.category==="A1").length;
 accidentBody.append(text("A1 死亡事故 "+fmt(fatal)+" 件　A2 傷害事故 "+fmt(items.length-fatal)+" 件","p"));
 const note=text(nearby?"已放大至上限，以下列出相近位置的事故。":"相同座標可能對應不同路段，請以各筆地址為準。","p");
 note.className="source";accidentBody.append(note);
 for(const record of items)addAccidentRow(record);
}
function addAccidentRow(record){
 const title=[record.date,record.time,record.category,qualityNote(record)].filter(Boolean).join("　");
 accidentRow(title,record.location||"未提供地址",async()=>{
  const nodes=[...accidentBody.childNodes],scroll=accidentBody.scrollTop;
  const heading=$("accident-title").textContent,back=$("accident-prev").onclick;
  const v=dialogPage("事故詳情",()=>{
   dialogPage(heading,back);accidentBody.append(...nodes);accidentBody.scrollTop=scroll;
  });
  accidentBody.textContent="讀取中…";
  const card=await pointTip(record);
  if(v===dialogVersion)accidentBody.replaceChildren(card);
 });
}
$("location-issues").addEventListener("click",async()=>{
 const title=selectedDistrict+" · 位置比對紀錄",v=dialogPage(title);
 accidentBody.textContent="讀取中…";
 try{
  const params=new URLSearchParams({city:selected,district:selectedDistrict,category:category(),cause:selectedCause});
  const data=await (await fetch("/api/location-issues?"+params)).json();
  if(v!==dialogVersion)return;
  if(!data.ok)throw Error(data.error);
  const matched=[],omitted=[],groups=new Map();
  for(const p of data.items){
   if(p.map_lat!=null){matched.push(p);continue}
   if(p.reason!=="shared"||p.method){omitted.push(p);continue}
   const key=p.lat+","+p.lon;
   if(!groups.has(key))groups.set(key,[]);
   groups.get(key).push(p);
  }
  function list(scroll=0){
   dialogPage(title);
   const note=text("共 "+fmt(data.items.length)+" 件原始座標有疑點，已按地址或里程定位 "+fmt(matched.length)+" 件，未標在地圖上 "+fmt(omitted.length)+" 件。","p");
   note.className="source";accidentBody.append(note);
   if(omitted.length)accidentBody.append(text("僅計入事故總數 · "+fmt(omitted.length)+" 件","h3"));
   for(const record of omitted)addAccidentRow(record);
   if(groups.size)accidentBody.append(text("區內共用座標 · "+fmt(data.items.length-omitted.length-matched.length)+" 件","h3"));
   for(const records of groups.values()){
    const first=records[0];
    if(records.length===1){addAccidentRow(first);continue}
    accidentRow("同一座標 "+fmt(records.length)+" 件　"+qualityNote(first),first.location+" 等",()=>{
     const top=accidentBody.scrollTop;
     showGroup(records,()=>list(top));
    });
   }
   if(matched.length)accidentBody.append(text("已推估位置 · "+fmt(matched.length)+" 件","h3"));
   for(const record of matched)addAccidentRow(record);
   accidentBody.scrollTop=scroll;
  }
  list();
 }catch(e){if(v===dialogVersion)accidentBody.textContent="位置清單讀取失敗，請稍後重試。"}
});
async function pointTip(point){
 const card=text("");card.className="accident-card";
 let p=point,hasDetails=false;
 if(point.accident_id){
  try{
   const data=await (await fetch("/api/accidents/"+encodeURIComponent(point.accident_id),{signal:AbortSignal.timeout(5000)})).json();
   if(data.ok){p=data.accident;hasDetails=true}
  }catch{/* The original marker still contains the address and time. */}
 }
 const fatal=p.category==="A1";
 const heading=text(p.accident_subtype||p.accident_type||"事故紀錄","h3");
 const categoryLabel=text(fatal?"A1 死亡事故":p.category==="A2"?"A2 傷害事故":"事故","span");
 categoryLabel.className="category-tag"+(fatal?" fatal-tag":"");
 heading.append(categoryLabel);
 card.append(heading,text(p.location||[p.city,p.district].join(" ")),text([p.date,p.time].filter(Boolean).join(" "),"time"));
 if(qualityNote(p))card.append(text(qualityNote(p),"em"));
 if(!hasDetails){card.append(text("暫時無法取得完整資料，請重新整理後再試。"));return card}
 const casualties=[];
 if(p.deaths!=null)casualties.push(p.deaths+" 人死亡");
 if(p.injured!=null)casualties.push(p.injured+" 人受傷");
 const facts=text("","dl");
 function add(label,...values){
  const value=[...new Set(values.filter(Boolean))].join(" · ");
  if(value)facts.append(text(label,"dt"),text(value,"dd"));
 }
 add("傷亡",casualties.join("、"));
 add("肇因研判",p.cause||p.cause_group);
 add("第一當事者",p.vehicle,p.vehicle_subtype,p.movement==="其他"?null:p.movement);
 add("道路環境",p.road_type,p.road_detail||p.road_shape,p.position);
 add("速限",p.speed_limit>0?p.speed_limit+" km/h":"");
 add("天候與路面",p.weather,p.surface);
 add("光線",p.light);
 add("號誌",p.signal);
 add("視距",p.visibility);
 add("處理單位",p.police_unit);
 card.append(facts);
 return card;
}
const googleStreet=new GoogleStreetMap({
 state:()=>({city:selected,district:selectedDistrict,category:category(),cause:selectedCause}),
 nationalGeo:()=>nationalGeoData,districtGeo:()=>districtGeoData,
 pointTip,showGroup,groupTip,fmt,status,reset,norm,updateBackButton,districtCamera,
 drawLocator:()=>{drawLocator();const c=$("google-locator").querySelector("canvas");if(locatorCanvas){c.getContext("2d").clearRect(0,0,c.width,c.height);c.getContext("2d").drawImage(locatorCanvas,0,0)}},
 fallback:returnCounty
});
function updateMap(){
 if(!ready)return;
 if(googleStreet.active){googleStreet.refresh();return}
 showLabels();
 refineDistricts();
 legend();
}
map.on("moveend",updateMap);
// A single non-interactive canvas keeps the region polygons clickable. Draw
// one real position per small screen cell, with fatal accidents on top.
const causePane=map.createPane("causePoints");
causePane.style.cssText="z-index:420;pointer-events:none";
const causeCanvas=L.DomUtil.create("canvas","leaflet-zoom-hide",causePane);
causeCanvas.hidden=true;
function drawCauseDots(){
 const size=map.getSize();
 causeCanvas.hidden=!causeData||!!selectedDistrict||!size.x||!size.y;
 if(causeCanvas.hidden)return;
 const ratio=Math.min(window.devicePixelRatio||1,2);
 causeCanvas.width=size.x*ratio;causeCanvas.height=size.y*ratio;
 causeCanvas.style.width=size.x+"px";causeCanvas.style.height=size.y+"px";
 L.DomUtil.setPosition(causeCanvas,map.containerPointToLayerPoint([0,0]));
 const ctx=causeCanvas.getContext("2d");
 ctx.scale(ratio,ratio);
 const regions=selected?[causeData.regions[selected]]:Object.values(causeData.regions);
 paintCauseDots(ctx,size.x,size.y,regions,(lat,lon)=>map.latLngToContainerPoint([lat,lon]),selected?7:5,selected?2.4:1.6);
}
function paintCauseDots(ctx,width,height,regions,project,cell,dotRadius){
 const cols=Math.ceil(width/cell),cells=new Map();
 for(const region of regions){
  for(const [lat,lon,fatal] of region.positions){
   const p=project(lat,lon);
   if(p.x<0||p.y<0||p.x>=width||p.y>=height)continue;
   const key=Math.floor(p.y/cell)*cols+Math.floor(p.x/cell);
   if(!cells.has(key)||fatal)cells.set(key,{x:p.x,y:p.y,fatal});
  }
 }
 for(const fatal of [0,1]){
  const radius=dotRadius+(fatal?1.3:0);
  ctx.beginPath();
  for(const p of cells.values()){
   if(p.fatal!==fatal)continue;
   ctx.moveTo(p.x+radius,p.y);
   ctx.arc(p.x,p.y,radius,0,2*Math.PI);
  }
  ctx.fillStyle=fatal?accidentColors.A1:accidentColors.A2;ctx.fill();
  ctx.strokeStyle=fatal?"#fff":"#36271999";ctx.lineWidth=fatal?1:.5;ctx.stroke();
 }
}
map.on("moveend",drawCauseDots);

function renderCauseFilter(){
 const clear=$("clear-cause"),label=selectedCause.replaceAll(",","，");
 clear.hidden=!selectedCause;
 clear.firstElementChild.textContent=label;
 clear.title="清除肇因篩選「"+label+"」";
 clear.setAttribute("aria-label",clear.title);
 for(const button of $("cause-ranking").querySelectorAll("button")){
  button.setAttribute("aria-pressed",String(button.dataset.cause===selectedCause));
 }
 counties?.setStyle(style);
 districtLayer?.setStyle(districtStyle);
 updateSelection();showLabels();legend();ranking();
}
async function filterByCause(name){
 causeController?.abort();
 const changed=selectedCause!==name;
 selectedCause=name;
 causeData=null;
 if(googleStreet.active){
  googleStreet.clearPoints();
  googleStreet.loadPoints();
 }
 status("");
 renderCauseFilter();
 if(changed)window.dispatchEvent(new Event("roadinsight:cause"));
 if(!name)return;
 const controller=causeController=new AbortController();
 try{
  const params=new URLSearchParams({cause:name,category:category()});
  const response=await fetch("/api/causes/map?"+params,{cache:"no-store",signal:controller.signal});
  const data=await response.json();
  if(controller.signal.aborted)return;
  if(!data.ok)throw Error(data.error);
  causeData=data;
  renderCauseFilter();
 }catch(e){
  if(controller.signal.aborted)return;
  filterByCause("");
  status("肇因篩選失敗，已恢復全部肇因，請再試一次。");
 }
}
$("clear-cause").addEventListener("click",()=>filterByCause(""));
function markRanking(){
 for(const [name,row] of rankRows){
  if(name===selected)row.setAttribute("aria-current","true");
  else row.removeAttribute("aria-current");
 }
}
function rankTrack(count,max){
 const track=text("","span"),fill=text("","span");
 track.className="rank-track";fill.className="rank-fill";
 fill.style.width=count?"max(1px, "+count/max*100+"%)":"0";
 track.append(fill);
 return track;
}
function ranking(){
 const box=$("ranking");
 box.replaceChildren();rankRows.clear();drawIslands();
 const totals=mapTotals();
 if(!totals){box.append(text(selectedCause?"篩選中…":"尚未讀取事故資料庫。"));return}
 const items=Object.entries(totals.cities).sort((a,b)=>b[1]-a[1]);
 const max=Math.max(1,items[0]?.[1]||0);
 items.forEach(([name,count],index)=>{
  const row=text("","button"),value=text(fmt(count),"span");
  row.className="rank-row";value.className="rank-value";
  if(!selectedCause)row.style.setProperty("--bar","var(--band-"+(band(count,false)+1)+")");
  row.setAttribute("aria-label","第 "+(index+1)+" 名，"+name+"，"+fmt(count)+" 件");
  row.append(text(index+1,"span"),text(name,"span"),rankTrack(count,max),value);
  linkCounty(row,name);rankRows.set(name,row);box.append(row);
 });
 markRanking();
}
let causeRequest;
async function refreshCauses(){
 const list=$("cause-ranking"),note=$("cause-summary");
 if(list.hidden)return;
 const params=new URLSearchParams({city:selected,district:selectedDistrict,category:category()});
 const key=summaryVersion+"?"+params;
 if(causeRequest?.key===key)return;
 causeRequest?.controller.abort();
 const controller=new AbortController();
 causeRequest={key,controller};
 const area=selected+selectedDistrict||"全台";
 list.replaceChildren();
 list.scrollTop=0;
 note.textContent="正在統計"+area+"肇因…";
 try{
  const r=await fetch("/api/causes?"+params,{cache:"no-store",signal:controller.signal});
  const data=await r.json();
  if(controller.signal.aborted)return;
  if(!data.ok)throw Error(data.error);
  note.textContent=area+" "+fmt(data.total)+" 件";
  if(data.unspecified)note.append(text("肇因未明 "+fmt(data.unspecified)+" 件","span"));
  if(!data.items.length){
   note.textContent=area+(data.total?" "+fmt(data.total)+" 件事故的肇因均未明":"沒有符合條件的事故");
   return;
  }
  const max=data.items[0].count,rows=document.createDocumentFragment();
  data.items.forEach(({name,count},i)=>{
   const row=text("","li"),button=text("","button"),pct=count/data.total*100;
   button.type="button";
   button.dataset.cause=name;
   button.setAttribute("aria-pressed",String(selectedCause===name));
   button.addEventListener("click",()=>{
    filterByCause(selectedCause===name?"":name);
   });
   button.append(text(i+1,"span"),text(name.replaceAll(",","，"),"span"),text(fmt(count),"span"),
    rankTrack(count,max),text(pct<.1?"<0.1%":pct.toFixed(1)+"%","small"));
   row.append(button);
   rows.append(row);
  });
  list.append(rows);
 }catch(e){
  if(controller.signal.aborted)return;
  causeRequest=null;
  const retry=text("重試","button");
  retry.addEventListener("click",refreshCauses);
  note.replaceChildren(text(e instanceof TypeError||e instanceof SyntaxError?"無法載入肇因排行。":e.message,"span"),retry);
 }
}
function showCauses(on){
 $("rank-city").setAttribute("aria-pressed",String(!on));
 $("rank-cause").setAttribute("aria-pressed",String(on));
 $("rank-unit").textContent=on?"件數 / 占比":"事故件數";
 $("ranking").hidden=on;
 $("cause-summary").hidden=$("cause-ranking").hidden=!on;
 if(on)refreshCauses();
}
$("rank-city").addEventListener("click",()=>showCauses(false));
$("rank-cause").addEventListener("click",()=>showCauses(true));
function setupSourceDialog(button,source,id,onOpen){
 const dialog=document.createElement("dialog"),header=document.createElement("header");
 const title=button.textContent.trim(),heading=text(title,"h2"),close=text("×","button");
 dialog.id=id;
 dialog.className="source-dialog";
 heading.id=id+"-title";
 dialog.setAttribute("aria-labelledby",heading.id);
 button.classList.add("source-toggle");
 source.classList.add("source-body");
 button.setAttribute("aria-haspopup","dialog");
 button.setAttribute("aria-controls",dialog.id);
 button.removeAttribute("aria-expanded");
 close.type="button";
 close.setAttribute("aria-label","關閉"+title);
 header.append(heading,close);
 source.replaceWith(dialog);
 dialog.append(header,source);
 source.hidden=false;
 // Keep one accessible help control as the toolbar changes size.
 const compact=window.matchMedia("(max-width:560px)");
 const bar=button.parentElement,menu=bar.querySelector(".filter-panel"),panel=bar.querySelector(".panel-toggle");
 function placeHelp(){
  if(compact.matches)menu.append(button);
  else panel.before(button);
 }
 compact.addEventListener("change",placeHelp);
 placeHelp();
 button.addEventListener("click",()=>{
  if(compact.matches)collapseFilters(menu.id==="map-filters"?"map":"report");
  dialog.showModal();
  source.scrollTop=0;
  onOpen?.();
 });
 close.addEventListener("click",()=>dialog.close());
 closeOnBackdrop(dialog);
 return dialog;
}
setupSourceDialog($("source-toggle"),$("map-source"),"source-dialog",showUpdate);
const navButtons=document.querySelectorAll(".nav");
navButtons.forEach(button=>button.addEventListener("click",()=>{
 clearHighlight();
 for(const item of navButtons){
  const current=item===button;
  item.classList.toggle("active",current);
  if(current)item.setAttribute("aria-current","page");
  else item.removeAttribute("aria-current");
 }
 $("map-view").hidden=button.dataset.view!=="map";
 $("risk-view").hidden=button.dataset.view!=="risk";
 if(button.dataset.view==="map"){
  showUpdate();
  if(googleStreet.active)googleStreet.refresh();
  if(button.id==="distribution-mode")requestAnimationFrame(layoutDistribution);
 }
 if(button.dataset.view!=="risk"&&["#monitor","#replay"].includes(location.hash)){
  window.history.replaceState(null,"",location.pathname+location.search);
 }
}));
async function fetchSummary(){
 const id=++summaryVersion,cat=category();
 districtStats=null;
 if(selectedCause)filterByCause(selectedCause);
 else if(googleStreet.active)googleStreet.clearPoints();
 if(districtLayer)districtLayer.setStyle(districtStyle);
 refreshCauses();
 try{
  const r=await fetch("/api/summary?"+new URLSearchParams({category:cat}),{cache:"no-store"}),d=await r.json();if(id!==summaryVersion)return;
  if(!d.ok){summary=null;renderPeriod();status(d.error);counties.setStyle(style);legend();ranking();return}
  summary=d;counties.setStyle(style);
  renderPeriod();
  updateSelection();if(selected)loadDistrictStats(selected,regionVersion);if(d.coordinates)updateMap();else status("資料庫已連線，尚無法辨識經緯度。");
 }catch(e){
  if(id===summaryVersion){status("統計載入失敗："+e.message);legend();ranking()}
  return;
 }
 legend();ranking();
 return true;
}
$("category-select").addEventListener("change",()=>{if(ready)fetchSummary()});
window.addEventListener("roadinsight:theme",()=>{
 regionOutline.setStyle({color:roadTheme.colors.focus});
 counties?.setStyle(style);
 districtLayer?.setStyle(districtStyle);
 drawIslands();legend();
 googleStreet.cb.drawLocator();
});
async function init(){
 try{
  const geo=await fetchGeo(config.boundaries);
  counties=L.geoJSON(geo,{renderer:countyRenderer,pane:"nationalContext",style,onEachFeature(f,layer){
   const n=norm(f.properties.name);
   countyMap.set(n,layer);
   bindRegionTip(layer,()=>tip(n,mapTotals()?.cities[n]));
   layer.on("mouseover",()=>{if(!selected)highlightRegion(layer)});
   layer.on("mouseout",()=>clearHighlight(layer));
   layer.on("click",()=>{if(n!==selected)chooseCounty(n)});
  }}).addTo(map);
  nationalBounds=counties.getBounds();
  setupLocator(geo);setupIslands();
  // Leaflet centers the pan limits on wide screens. Balance them around Taiwan.
  const limits=nationalBounds.pad(.45);
  limits.extend([limits.getNorth(),2*mainlandBounds.getCenter().lng-limits.getWest()]);
  map.setMaxBounds(limits);
  fitTaiwan();
  ready=true;await fetchSummary();
 }catch(e){status("地圖載入失敗："+e.message)}
}
let lastImport,updateInfo,hotspotThrough,checking=false;
const stamp=value=>value.slice(0,16).replace("T"," ");
const displayDate=value=>value?stamp(value).replaceAll("-","/"):"—";
function updateWarning(d){
 if(d===null)return "無法取得檢查時間";
 if(d?.state==="error")return "更新失敗";
 return d?.summary?.some(row=>row.sources?.csv_error)?"CSV 核對未完成":"";
}
function renderPeriod(){
 const period=$("period"),d=updateInfo,toggle=$("source-toggle");
 const warning=updateWarning(d);
 toggle.classList.toggle("check-warning",Boolean(warning));
 toggle.textContent=warning||"資料與更新";
 toggle.title=warning?warning+" · 資料說明與更新":"資料說明與更新";
 const dates=Object.entries(hotspotThrough||summary?.through||{}).filter(([,date])=>date).sort();
 if(!dates.length){
  period.textContent=summary?.date_range?.[0]?"事故期間 "+summary.date_range.join(" ～ "):"";
  return;
 }
 const table=document.createElement("table");
 table.setAttribute("aria-label","警政署官方更新時間與最新事故日期");
 const header=table.createTHead().insertRow();
 for(const label of ["類別","官方更新時間","地圖最新事故日"]){
  const th=text(label,"th");th.scope="col";header.append(th);
 }
 header.cells[1].title="政府資料開放平臺 JSON 資料集的詮釋資料更新時間";
 header.cells[2].title="本機地圖實際收錄的最新事故日期";
 const body=table.createTBody();
 for(const [cat,date] of dates){
  const src=d?.summary?.find(row=>row.category===cat)?.sources;
  const row=body.insertRow(),label=text(cat,"th");
  label.scope="row";row.append(label);
  row.insertCell().textContent=displayDate(src?.json_updated);
  const local=row.insertCell();
  local.textContent=displayDate(date);
  if(summary?.date_range?.[0]&&!hotspotThrough)local.title="統計起日 "+displayDate(summary.date_range[0]);
 }
 period.replaceChildren(table);
}
function renderSourceDetails(d){
 const panel=$("database-update"),table=document.createElement("table");
 const caption=table.createCaption();
 caption.textContent="檔案最新事故日";
 const header=table.createTHead().insertRow();
 for(const title of ["類別","官方 JSON","官方 CSV","地圖收錄至"]){
  const th=text(title,"th");th.scope="col";header.append(th);
 }
 const body=table.createTBody(),notes=[];
 for(const item of d.summary||[]){
  const row=body.insertRow(),label=text(item.category,"th"),src=item.sources;
  label.scope="row";row.append(label);
  row.insertCell().textContent=displayDate(src?.json);
  row.insertCell().textContent=src?.csv_error?"核對失敗":displayDate(src?.csv);
  row.insertCell().textContent=displayDate(item.max_date);
  for(const file of item.retained||[]){
   notes.push(item.category+" 官方檔案僅至 "+displayDate(file.offered)+"，地圖保留先前收錄至 "+displayDate(file.kept)+" 的資料。");
  }
 }
 const log=document.createElement("dl");
 const result=updateWarning(d)||(d.state==="updated"?"已匯入新版":"暫無新資料");
 log.append(text("上次檢查","dt"),text(displayDate(d.checked)+" · "+result,"dd"));
 if(d.updated)log.append(text("上次匯入","dt"),text(displayDate(d.updated),"dd"));
 if(d.checkTimes?.length)log.append(text("自動檢查","dt"),text("每天 "+d.checkTimes.join("、"),"dd"));
 panel.replaceChildren(table,...notes.map(note=>text(note,"p")),log,
  text("官方更新時間取自警政署 JSON 資料集，與事故發生日期可能不同。","p"));
}
init();
async function showUpdate(){
 if(checking)return;
 checking=true;
 try{
  const r=await fetch("/api/update-status",{cache:"no-store"}),d=await r.json();
  if(!r.ok||!d.checked)throw new Error("缺少檢查紀錄");
  updateInfo=d;
  renderSourceDetails(d);
  // Keep retrying a new import on the next poll if the summary request failed.
  const refresh=ready&&lastImport!==undefined&&d.updated!==lastImport;
  if(!refresh||await fetchSummary()){
   lastImport=d.updated;
   if(refresh)window.dispatchEvent(new Event("roadinsight:import"));
  }
 }catch{
  updateInfo=null;
  $("database-update").textContent="暫時無法讀取排程紀錄。事故日期依本機資料庫顯示。";
 }finally{checking=false;renderPeriod()}
}
showUpdate();
setInterval(()=>{if(!document.hidden&&!$("map-view").hidden)showUpdate()},60000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)showUpdate()});
