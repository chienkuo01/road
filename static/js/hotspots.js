"use strict";

// Keep the density scale identical across themes and in the legend.
const heatColors=[[255,222,132],[255,191,67],[255,146,40],[248,95,35],[228,50,38],[199,20,55]];

// Limit the size of the raster even when it spans the outlying islands.
// Smoothing follows the radius, but does not determine counts or ranking.
function rasterGrid(projected,metres=100,viewSpan=0,overview=false){
 let west=Infinity,east=-Infinity,north=-Infinity,south=Infinity;
 for(const [x,y] of projected){
  west=Math.min(west,x);east=Math.max(east,x);
  south=Math.min(south,y);north=Math.max(north,y);
 }
 const step=Math.max(Math.ceil(metres*.24),Math.ceil(Math.max(viewSpan,east-west,north-south)/1200));
 // Sparse county and country views otherwise reduce each peak to a single pixel.
 const spread=overview?viewSpan/Math.max(150,20*Math.sqrt(projected.length)):0;
 const sigma=Math.max(2.5,1.2*metres/step,spread/step),radius=Math.ceil(2.8*sigma);
 const left=Math.floor(west/step)-radius,top=Math.floor(-north/step)-radius;
 return {step,sigma,radius,left,top,width:Math.ceil(east/step)-left+radius+1,height:Math.ceil(-south/step)-top+radius+1};
}
function densityRaster(points,boundary,metres,bounds,overview){
 if(!points.length)return null;
 const crs=L.CRS.EPSG3857;
 const projected=points.map(([lat,lng,n])=>{
  const p=crs.project(L.latLng(lat,lng));
  return [p.x,p.y,n];
 });
 // Keep even a single qualifying site visible at the initial overview zoom.
 const span=crs.project(bounds.getNorthEast()).subtract(crs.project(bounds.getSouthWest()));
 const {step,sigma,radius,left,top,width,height}=rasterGrid(projected,metres,Math.max(span.x,span.y),overview);
 const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
 canvas.width=width;canvas.height=height;
 const field=new Float32Array(width*height),kernel=[];
 for(let y=-radius;y<=radius;y++)for(let x=-radius;x<=radius;x++){
  const d=x*x+y*y;
  if(d<=radius*radius)kernel.push([y*width+x,Math.exp(-d/(2*sigma*sigma))]);
 }
 let max=0;
 for(const [x,y,n] of projected){
  const origin=(Math.round(-y/step)-top)*width+Math.round(x/step)-left;
  for(const [offset,weight] of kernel){
   const i=origin+offset;
   field[i]+=weight*n;
   if(field[i]>max)max=field[i];
  }
 }
 const palette=heatColors;
 const image=ctx.createImageData(width,height);
 const exponent=boundary.type==="FeatureCollection" ? .45 : .69;
 for(let i=0;i<field.length;i++){
  if(field[i]<.04)continue;
  const level=Math.min(1,Math.pow(field[i]/(max*.82),exponent));
  const lo=Math.min(4,Math.floor(level*5)),f=level*5-lo;
  for(let k=0;k<3;k++)image.data[4*i+k]=palette[lo][k]*(1-f)+palette[lo+1][k]*f;
  image.data[4*i+3]=Math.round(Math.min(220,level*715));
 }
 ctx.putImageData(image,0,0);
 // Clip smoothing to the selected geometry, including holes and offshore islands.
 ctx.globalCompositeOperation="destination-in";
 ctx.beginPath();
 for(const feature of boundary.features||[boundary]){
  const geometry=feature.geometry;
  const polygons=geometry.type==="Polygon"?[geometry.coordinates]:geometry.coordinates;
  for(const polygon of polygons)for(const ring of polygon){
   ring.forEach(([lng,lat],i)=>{
    const p=crs.project(L.latLng(lat,lng));
    const x=p.x/step-left,y=-p.y/step-top;
    if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);
   });
   ctx.closePath();
  }
 }
 ctx.fill("evenodd");
 const corner=(x,y)=>crs.unproject(L.point(x*step,-y*step));
 return {canvas,step,nw:corner(left,top),se:corner(left+width,top+height)};
}

function nearestHotspot(spots,lat,lng,zoom,metres=100){
 // Allow a small pointer target at overview zoom without selecting distant peaks.
 let closest=null,limit=Math.max(metres*1.2,Math.min(2500,8*141700/2**zoom));
 const east=111320*Math.cos(lat*Math.PI/180);
 for(const spot of spots){
  const dy=(lat-spot.lat)*110775;
  if(Math.abs(dy)>=limit)continue;
  const distance=Math.hypot(dy,(lng-spot.lng)*east);
  if(distance<limit){closest=spot;limit=distance}
 }
 return closest;
}

function hotspotZoom(metres){
 return Math.min(18,16.5+Math.log2(100/metres));
}

function heatOpacity(zoom,step=24){
 // Do not suggest street-level precision for a coarse national raster.
 const base=Math.max(.38,Math.min(1,1-(zoom-13)*.18));
 const pixelsPerCell=step*2**zoom/156543;
 return base*Math.min(1,Math.max(.16,4/pixelsPerCell));
}

async function hotspotBoundary(city,district){
 if(district){
  const geo=await fetchGeo(config.districtDetailBase+encodeURIComponent(city)+".geojson");
  const feature=geo.features.find(f=>norm(f.properties.name)===district);
  // geoJSON attaches the feature metadata needed to fit multi-island areas.
  return {feature,regions:null,bounds:viewBounds(L.geoJSON(feature).getLayers()[0])};
 }
 const national=await fetchGeo(config.boundaries);
 if(!city)return {feature:national,regions:national,bounds:mainlandBounds};
 const feature=national.features.find(f=>norm(f.properties.name)===city);
 const geo=await fetchGeo(config.districtBase+encodeURIComponent(city)+".geojson");
 return {feature,regions:geo,bounds:viewBounds(L.geoJSON(geo),city)};
}

function hotspotArea(city,district,name,districts){
 if(!name||district)return null;
 if(!city)return Object.hasOwn(districts,name)?[name,""]:null;
 return districts[city]?.includes(name)?[city,name]:null;
}

// Keep the overview independent of Google Maps, including on the way back.
async function hotspotLibrary(district,enabled,load){
 if(!district||!enabled)return null;
 try{return await load()}catch{return null}
}

function backTarget(city,district,zoomed){
 if(zoomed)return district||city||"全台";
 return district?city:city?"全台":"";
}

function hotspotPeriod(category,chosen){
 return chosen||(category==="A1"?"year":"90");
}

function hotspotCasualties(spot){
 return [spot.deaths?fmt(spot.deaths)+" 人死亡":"",spot.injured?fmt(spot.injured)+" 人受傷":""]
  .filter(Boolean).join("、");
}

(()=>{
 const view=$("map-view"),shell=$("hotspot-shell"),node=$("hotspot-map");
 const period=$("hotspot-period"),ranking=$("hotspot-ranking"),back=$("hotspot-back");
 const message=$("hotspot-message"),hint=$("hotspot-hint"),note=$("hotspot-note");
 const citySelect=$("hotspot-city"),districtSelect=$("hotspot-district");
 const regionLabel=$("hotspot-region"),islands=$("hotspot-islands");
 const settings=$("hotspot-settings"),radiusInput=$("hotspot-radius"),minimumInput=$("hotspot-minimum");
 const defaultRadius=Number(radiusInput.defaultValue);
 let radius=defaultRadius,minimum=null;
 let active=false,version=0,provider=null,spots=[],loading=null,selection=null;
 let administrative=null,street=null;
 let zoomed=false,previousDistribution=null,chosenPeriod="";
 const distributionKey=()=>JSON.stringify([selected,selectedDistrict,selectedCause,category()]);

 function setArea(city,district=""){
  citySelect.value=city;
  districtSelect.replaceChildren(new Option("全部行政區",""));
  for(const name of window.ROADINSIGHT_DISTRICTS[city]||[]){
   districtSelect.append(new Option(name,name));
  }
  districtSelect.value=district;
  districtSelect.hidden=!city;
 }
 function updateBack(detail){
  zoomed=detail;
  islands.hidden=!islands.childElementCount;
  const target=backTarget(citySelect.value,districtSelect.value,zoomed);
  back.hidden=!target;
  back.textContent="← 返回"+target;
 }
 function goBack(){
  if(zoomed){overview();return}
  setArea(districtSelect.value?citySelect.value:"");
  refresh();
 }

 function notify(label="",retry=false){
  message.hidden=!label;
  message.replaceChildren(text(label));
  if(retry){
   const button=text("重新載入","button");
   button.onclick=refresh;message.append(button);
  }
 }
 function clear(){
  regionLabel.hidden=true;
  selection=null;
  provider?.close();
  ranking.querySelector("[aria-current]")?.removeAttribute("aria-current");
 }
 function overview(){
  clear();provider?.overview();updateBack(false);
 }
 function select(spot,source="",keepView=false){
  clear();
  if(!spot)return;
  selection=spot;updateBack(true);
  const index=spots.indexOf(spot);
  ranking.children[index]?.setAttribute("aria-current","true");
  const card=text(""),close=text("×","button");
  card.className="hotspot-tip";
  close.className="map-card-close";close.setAttribute("aria-label","關閉熱點詳情");close.onclick=clear;
  card.append(close,text(spot.name+"附近","h3"),text(spot.city+spot.district+" · 半徑 "+radius+" 公尺內 "+fmt(spot.count)+" 件","p"));
  if(source)card.append(text("件數依"+source+"排行計算","p"));
  else if(!note.hidden)card.append(text("重複事故地點，未達熱點門檻","p"));
  const counts=text("","p");
  counts.className="spot-counts";
  if(category()!=="A2")counts.append(text("A1 死亡事故 "+spot.a1+" 件","span"));
  if(category()!=="A1")counts.append(text("A2 傷害事故 "+spot.a2+" 件","span"));
  const facts=text("","dl");
  const add=(key,value)=>{if(value)facts.append(text(key,"dt"),text(value,"dd"))};
  add("傷亡",hotspotCasualties(spot));
  add("常見型態",spot.kind);
  add(selectedCause?"肇因":"常見肇因",spot.cause?.replaceAll(",","，"));
  add("尖峰時段",spot.peak);
  const t=spot.trend;
  if(t)add("近 7 天",t.recent+" 件，前 8 週平均每週 "+t.average+" 件");
  card.append(counts,facts);
  if(t?.rising){const flag=text("近期增加","p");flag.className="rising";card.append(flag)}
  provider.focus(spot,card,keepView);
  if(!keepView&&matchMedia("(max-width:850px)").matches)shell.scrollIntoView({block:"nearest"});
 }
 function openRank(spot){
  if(!districtSelect.value&&window.ROADINSIGHT_DISTRICTS[spot.city]?.includes(spot.district)){
   const source=citySelect.value||"全台";
   setArea(spot.city,spot.district);
   refresh({spot,source});
  }else select(spot);
 }
 function hit(lat,lng,zoom){
  if(!active||!message.hidden)return;
  const spot=nearestHotspot(spots,lat,lng,zoom,radius);
  if(!spot||selection===spot)clear();else select(spot);
 }
 function enterRegion(name){
  if(!active||!message.hidden)return;
  if(selection){clear();return}
  const area=hotspotArea(citySelect.value,districtSelect.value,norm(name),window.ROADINSIGHT_DISTRICTS);
  if(!area)return;
  setArea(...area);
  refresh();
 }
 function islandLinks(city,district){
  islands.replaceChildren();
  if(district)return;
  const names=city?outlyingDistricts[city]||[]:["連江縣","金門縣","澎湖縣"];
  for(const name of names){
   const button=text(name,"button");
   button.onclick=()=>enterRegion(name);
   islands.append(button);
  }
 }
 function showRegion(name,event){
  if(!event||!Number.isFinite(event.clientX)||selection||!message.hidden)return;
  const rect=shell.getBoundingClientRect();
  regionLabel.textContent=norm(name);
  regionLabel.hidden=false;
  regionLabel.style.left=Math.min(rect.width-regionLabel.offsetWidth-6,event.clientX-rect.left+12)+"px";
  regionLabel.style.top=Math.max(6,event.clientY-rect.top-36)+"px";
 }
 function renderRanking(data){
  ranking.replaceChildren();
  ranking.scrollTop=0;
  if(data.repeated.length){
   note.textContent="未達 "+data.minimum+" 件熱點門檻，列出半徑 "+data.radius+" 公尺內至少 2 件的地點。";
   note.hidden=false;
  }
  if(!spots.length){
   const empty="這段期間沒有符合條件且可定位的事故。";
   const below="半徑 "+data.radius+" 公尺內，沒有達到 "+fmt(data.minimum)+" 件門檻的熱點。";
   const notice=text(data.total?below:empty,"p");
   notice.className="source";ranking.append(notice);
   if(data.category==="A1"&&period.value!=="year"){
    const year=text("查看本年度","button");
    year.className="show-year";
    year.onclick=()=>{period.value="year";period.dispatchEvent(new Event("change"))};
    ranking.append(year);
   }
   return;
  }
  spots.slice(0,10).forEach((spot,i)=>{
   const breakdown=data.category?hotspotCasualties(spot):"A1 "+spot.a1+" 件　A2 "+spot.a2+" 件";
   const label=data.district?breakdown:data.city?spot.district:spot.city+spot.district;
   const button=text("","button"),street=text(spot.name,"span"),detail=text(label,"small");
   button.className="hotspot-row";
   if(spot.trend?.rising)detail.append(text("近期增加","em"));
   if(detail.textContent)street.append(detail);
   button.append(text(i+1,"span"),street,text(fmt(spot.count)+" 件","strong"));
   button.onclick=()=>openRank(spot);
   button.onmouseenter=()=>provider.preview(spot);
   button.onmouseleave=()=>provider.preview(null);
   ranking.append(button);
  });
 }

 function googleLayer(container,lib,initialBounds){
  let bounds=initialBounds,boundary=null;
  const g=new lib.Map(container,{
   center:bounds.getCenter(),zoom:8,minZoom:5,maxZoom:18,isFractionalZoomEnabled:true,
   mapTypeControl:false,streetViewControl:false,fullscreenControl:false,clickableIcons:false,
   gestureHandling:"greedy",scaleControl:true,
   styles:roadTheme.streetStyles(true)
  });
  const info=new lib.InfoWindow({maxWidth:320,headerDisabled:true,pixelOffset:new google.maps.Size(0,-64)});
  const circle=new lib.Circle({clickable:false,strokeWeight:2.5,fillColor:"#ee883d",fillOpacity:.16});
  const preview=new lib.Circle({clickable:false,strokeWeight:3,fillOpacity:0});
  class Heat extends lib.OverlayView{
   constructor(raster){
    super();
    this.raster=raster;
    this.setMap(g);
   }
   onAdd(){
    const canvas=this.raster.canvas;
    canvas.style.cssText="position:absolute;top:0;left:0;transform-origin:0 0;pointer-events:none";
    this.getPanes().overlayLayer.append(canvas);
   }
   draw(){
    const {canvas,nw,se}=this.raster,p=this.getProjection();
    const a=p.fromLatLngToDivPixel(nw),b=p.fromLatLngToDivPixel(se);
    canvas.style.opacity=heatOpacity(g.getZoom(),this.raster.step);
    canvas.style.transform="translate("+a.x+"px,"+a.y+"px) scale("+((b.x-a.x)/canvas.width)+","+((b.y-a.y)/canvas.height)+")";
   }
   onRemove(){this.raster.canvas.remove()}
  }
  let layer,hovered=null,overviewZoom=null;
  const shade=districtShade(g);
  const current=()=>active&&provider?.container===container&&message.hidden;
  function restyle(){
   const palette=roadTheme.colors;
   shade(boundary);
   g.data.setStyle({strokeColor:palette.accent,strokeWeight:2,fillOpacity:0,clickable:false});
   circle.setOptions({strokeColor:palette.focus});
   preview.setOptions({strokeColor:palette.focus});
  }
  restyle();
  window.addEventListener("roadinsight:theme",()=>{
   g.setOptions({styles:roadTheme.streetStyles(true)});
   restyle();
  });
  g.addListener("mousemove",e=>{
   if(!current())return;
   const spot=selection?null:nearestHotspot(spots,e.latLng.lat(),e.latLng.lng(),g.getZoom(),radius);
   if(spot!==hovered){
    hovered=spot;
    g.setOptions({draggableCursor:spot?"pointer":"grab"});
    provider.preview(spot);
   }
  });
  g.addListener("mouseout",()=>{hovered=null;preview.setMap(null)});
  g.addListener("click",e=>{if(current())hit(e.latLng.lat(),e.latLng.lng(),g.getZoom())});
  g.addListener("dragstart",()=>{if(current())updateBack(true)});
  g.addListener("zoom_changed",()=>{
   if(!current())return;
   if(overviewZoom!==null&&Math.abs(g.getZoom()-overviewZoom)>.05)updateBack(true);
   if(selection)info.setOptions({pixelOffset:new google.maps.Size(0,-Math.min(64,radius*2**g.getZoom()/141700))});
  });
  g.addListener("idle",()=>{if(current()&&!zoomed)overviewZoom=g.getZoom()});
  return {
   container,
   render(raster,region){
    bounds=region.bounds;
    if(boundary!==region.feature){
     g.data.forEach(f=>g.data.remove(f));
     boundary=region.feature;
     shade(boundary);
     g.data.addGeoJson(boundary);
    }
    g.setOptions({draggableCursor:"grab"});
    hovered=null;
    layer?.setMap(null);layer=raster?new Heat(raster):null;
   },
   overview(){
    overviewZoom=null;
    g.fitBounds({north:bounds.getNorth(),south:bounds.getSouth(),east:bounds.getEast(),west:bounds.getWest()},wideMap()?8:16);
   },
   preview(spot){
    if(!spot){preview.setMap(null);return}
    preview.setOptions({map:g,center:{lat:spot.lat,lng:spot.lng},radius:Math.max(radius,11*141700/2**g.getZoom())});
   },
   focus(spot,card,keepView){
    const center={lat:spot.lat,lng:spot.lng};
    this.preview(null);
    if(!keepView)g.moveCamera({center,zoom:hotspotZoom(radius)});
    info.setOptions({pixelOffset:new google.maps.Size(0,-Math.min(64,radius*2**g.getZoom()/141700)),minWidth:Math.max(0,Math.min(292,node.clientWidth-32))});
    circle.setOptions({map:g,center,radius});
    info.setContent(card);info.setPosition(center);info.open({map:g,shouldFocus:false});
   },
   close(){info.close();circle.setMap(null);this.preview(null)}
  };
 }

 // County and city overviews share one cartographic layer. It can also handle
 // district details when Google Maps is unavailable.
 function localLayer(container){
  const local=L.map(container,{zoomSnap:.05,minZoom:5,maxZoom:18});
  const current=()=>active&&provider?.container===container;
  local.attributionControl.setPrefix(false).addAttribution("行政界線：內政部國土測繪中心");
  const labels=L.layerGroup().addTo(local);
  const heatPane=local.createPane("density");
  heatPane.style.cssText="z-index:410;pointer-events:none";
  const border=L.polygon([],{pane:"tooltipPane",interactive:false,color:roadTheme.colors.focus,weight:2.8,fill:false});
  const baseStyle=()=>({color:roadTheme.colors.line,weight:1.35,fillColor:roadTheme.colors.land,fillOpacity:1});
  const outlines=L.geoJSON(null,{
   bubblingMouseEvents:false,style:baseStyle,
   onEachFeature(f,path){
    if(districtSelect.value){path.options.interactive=false;return}
    path.labelCenter=regionCenter(path,local.options.crs);
    path.labelBounds=viewBounds(path);
    path.on("mouseover",e=>{
     if(selection)return;
     path.setStyle({fillColor:roadTheme.colors.hover});
     border.setLatLngs(path.getLatLngs()).addTo(local);
     showRegion(f.properties.name,e.originalEvent);
    });
    path.on("mousemove",e=>showRegion(f.properties.name,e.originalEvent));
    path.on("mouseout",()=>{border.remove();outlines.resetStyle(path);regionLabel.hidden=true});
    path.on("click",()=>enterRegion(f.properties.name));
   }
  }).addTo(local);
  function drawLabels(){
   labels.clearLayers();
   if(!current()||districtSelect.value)return;
   const used=labelObstacles(container,$("hotspot-shell").querySelectorAll(
    ".leaflet-control,#hotspot-back,#hotspot-center,.island-toggle"));
   outlines.eachLayer(path=>{
    const name=norm(path.feature.properties.name),half=name.length*6.5+2;
    const b=path.labelBounds;
    const span=local.latLngToContainerPoint(b.getSouthEast()).subtract(local.latLngToContainerPoint(b.getNorthWest()));
    if(span.x<24||span.y<14)return;
    const center=regionLabelPosition(local,path,used,half);
    if(!center)return;
    const icon=L.divIcon({className:"district-name",html:text(name,"span"),iconSize:[2*half,18]});
    L.marker(center,{interactive:false,keyboard:false,icon}).addTo(labels);
   });
  }
  local.on("moveend",drawLabels);
  local.on("click",e=>districtSelect.value?hit(e.latlng.lat,e.latlng.lng,local.getZoom()):clear());
  local.on("dragstart",()=>{if(current())updateBack(true)});
  let layer,circle,preview,bounds,step;
  window.addEventListener("roadinsight:theme",()=>{
   outlines.setStyle(baseStyle);
   for(const path of [border,circle,preview])path?.setStyle({color:roadTheme.colors.focus});
  });
  local.on("zoomend",()=>{
   if(!current())return;
   updateBack(true);
   layer?.setOpacity(heatOpacity(local.getZoom(),step));
  });
  return {
   container,
   render(raster,region){
    bounds=region.bounds;
    border.remove();
    outlines.clearLayers().addData(region.regions||region.feature);
    layer?.remove();
    layer=null;step=raster?.step;
    if(raster)layer=L.imageOverlay(raster.canvas.toDataURL(),[raster.nw,raster.se],
     {pane:"density",interactive:false,opacity:heatOpacity(local.getZoom()||10,step)}).addTo(local);
   },
   resize(){local.invalidateSize({animate:false})},
   overview(){
    local.stop();
    local.invalidateSize({pan:false});
    const size=local.getSize(),margin=wideMap()?6:14;
    const padding=!citySelect.value?Array(2).fill(overviewMargin(size,margin)):
     !districtSelect.value?countyPadding(size,margin):[margin,margin];
    local.fitBounds(bounds,{padding,animate:false});
   },
   preview(spot){
    preview?.remove();
    if(spot)preview=L.circle(spot,{color:roadTheme.colors.focus,radius:Math.max(radius,10*141700/2**local.getZoom()),pane:"tooltipPane",interactive:false}).addTo(local);
   },
   focus(spot,card,keepView){
    if(!keepView)local.setView(spot,hotspotZoom(radius),{animate:false});
    circle=L.circle(spot,{radius,pane:"tooltipPane",color:roadTheme.colors.focus,interactive:false}).addTo(local);
    L.popup({closeButton:false,closeOnClick:false,maxHeight:node.clientHeight-80}).setLatLng(spot).setContent(card).openOn(local);
   },
   close(){local.closePopup();border.remove();circle?.remove();this.preview(null)}
  };
 }

 function mount(){
  const container=text("");
  container.className="hotspot-layer";
  node.append(container);
  return container;
 }
 function showLayer(lib,region){
  const next=lib?(street??=googleLayer(mount(),lib,region.bounds)):(administrative??=localLayer(mount()));
  if(provider!==next){
   if(provider)provider.container.hidden=true;
   provider=next;
   provider.container.hidden=false;
  }
 }

 function updateSettings(){
  const changed=radiusInput.valueAsNumber!==radius||
   (minimumInput.value===""?null:minimumInput.valueAsNumber)!==minimum;
  settings.querySelector("[type=submit]").disabled=!changed;
  settings.querySelector("[type=reset]").disabled=!changed&&radius===defaultRadius&&minimum===null;
 }
 settings.oninput=updateSettings;
 settings.onsubmit=event=>{
  event.preventDefault();
  radius=radiusInput.valueAsNumber;
  minimum=minimumInput.value===""?null:minimumInput.valueAsNumber;
  collapseFilters("map");
  refresh({keepView:zoomed,previous:selection});
 };
 settings.onreset=event=>{
  event.preventDefault();
  radiusInput.value=defaultRadius;
  minimumInput.value="";
  if(radius===defaultRadius&&minimum===null){updateSettings();return}
  radius=defaultRadius;minimum=null;
  refresh({keepView:zoomed,previous:selection});
 };

 async function refresh(focus=null){
  const id=++version;
  const city=citySelect.value,district=districtSelect.value,cause=selectedCause,cat=category();
  const label=(city+district||"全台")+(cat?" "+cat+" ":"");
  period.value=hotspotPeriod(cat,chosenPeriod);
  $("hotspot-scope").textContent=city+district||"全台灣";
  const settings=[radius!==defaultRadius?radius+" 公尺":"",minimum!==null?"至少 "+minimum+" 件":""];
  showMapFilters("hotspot-applied",(cat||"A1 + A2")+" · "+period.selectedOptions[0].text,
   cause,settings.filter(Boolean).join(" · "));
  const query=new URLSearchParams({period:period.value,city,district});
  if(!district)query.set("view","overview");
  if(cause)query.set("cause",cause);
  if(cat)query.set("category",cat);
  if(radius!==defaultRadius)query.set("radius",radius);
  if(minimum!==null)query.set("minimum",minimum);
  updateSettings();
  loading?.abort();loading=new AbortController();
  clear();spots=[];ranking.replaceChildren();islandLinks(city,district);updateBack(!!focus?.keepView);
  note.hidden=true;
  minimumInput.placeholder="自動";
  $("hotspot-count").textContent="";
  $("hotspot-density").textContent=minimum===null?"事故密度":"達標圈內事故密度";
  $("hotspot-title").textContent=label+"事故熱點";
  node.setAttribute("aria-label",[label.trim(),cause,"事故熱點地圖"].filter(Boolean).join(" "));
  $("hotspot-summary").textContent="";hint.textContent="";
  notify("正在計算"+label+"事故熱點…");
  try{
   const [data,region,lib]=await Promise.all([
    fetch("/api/hotspots?"+query,{signal:loading.signal,cache:"no-store"}).then(r=>r.json()),
    hotspotBoundary(city,district),
    hotspotLibrary(district,config.googleEnabled,loadGoogleMaps)
   ]);
   if(id!==version||!active)return;
   if(!data.ok){notify(data.error,true);return}
   if((data.cause||"")!==cause||(data.category||"")!==cat||data.radius!==radius||
      data.automatic!==(minimum===null)||(minimum!==null&&data.minimum!==minimum)){
    notify("熱點資料與篩選條件不符，請重新載入。",true);return
   }
   showLayer(lib,region);
   hotspotThrough=data.through;
   renderPeriod();
   spots=data.spots.length?data.spots:data.repeated;
   if(data.automatic)minimumInput.placeholder="自動 "+data.minimum;
   $("hotspot-count").textContent="共 "+fmt(data.siteCount)+" 處"+(data.siteCount>10?" · 前 10 名":"");
   if(data.repeated.length)$("hotspot-title").textContent=label+"重複事故地點";
   provider.render(densityRaster(data.heat,region.feature,data.radius,region.bounds,!district),region);
   renderRanking(data);
   $("hotspot-summary").textContent=displayDate(data.start)+" – "+displayDate(data.end)+"　"+(cat||"A1 + A2")+" 共 "+fmt(data.total)+" 件";
   const action=!city?"點選縣市看排行":!district?"點選行政區看排行":spots.length?"點選熱點查看詳情":"";
   hint.replaceChildren();
   const instructions=[district&&!lib?"行政區底圖":"",action].filter(Boolean).join(" · ");
   if(instructions)hint.append(text(instructions+" · ","span"));
   hint.append("半徑 "+data.radius+" 公尺內至少 "+fmt(data.minimum)+" 件");
   notify();
   if(focus?.spot){
    // A cross-border circle can have different totals in the district.
    const spot=focus.spot;
    const match=spots.find(s=>s.lat===spot.lat&&s.lng===spot.lng&&s.count===spot.count);
    if(match)select(match);
    else select(spot,focus.source);
   }else if(focus?.keepView){
    const previous=focus.previous;
    const match=previous&&spots.find(s=>s.lat===previous.lat&&s.lng===previous.lng);
    if(match)select(match,"",true);
   }else overview();
  }catch(e){
   if(id===version&&active)notify("熱點載入失敗，請稍後再試。",true);
  }
 }
 function toggle(on){
  if(on===active)return;
  active=on;
  googleStreet.dismissSelection();
  view.classList.toggle("hotspots-on",on);
  for(const id of ["hotspot-controls","hotspot-settings","hotspot-summary","hotspot-shell","hotspot-legend","hotspot-panel","hotspot-explanation"])$(id).hidden=!on;
  if(on){
   $("hotspot-legend").querySelector("i").style.background="linear-gradient(90deg,"+heatColors.map(c=>"rgb("+c+")").join(",")+")";
   const key=distributionKey();
   if(key!==previousDistribution)setArea(selected,selectedDistrict);
   previousDistribution=key;
   refresh();
  }
  else{
   version++;loading?.abort();clear();
   hotspotThrough=null;renderPeriod();
  }
 }
 $("hotspot-mode").onclick=()=>toggle(true);
 $("distribution-mode").onclick=()=>toggle(false);
 citySelect.onchange=()=>{setArea(citySelect.value);refresh()};
 districtSelect.onchange=refresh;
 period.onchange=()=>{chosenPeriod=period.value;refresh()};
 back.onclick=goBack;
 $("hotspot-center").onclick=()=>{
  if(!citySelect.value&&message.hidden){overview();return}
  setArea("");
  refresh();
 };
 new ResizeObserver(()=>{
  if(!active||!provider||!node.clientWidth||!message.hidden)return;
  if(zoomed)provider.resize?.();
  else overview();
 }).observe(node);
 window.addEventListener("roadinsight:import",()=>{if(active)refresh()});
 function filtersChanged(){
  if(!active)return;
  previousDistribution=distributionKey();
  refresh();
 }
 $("category-select").onchange=filtersChanged;
 window.addEventListener("roadinsight:cause",filtersChanged);
 document.addEventListener("keydown",e=>{if(active&&e.key==="Escape"&&!view.querySelector("dialog[open]"))clear()});
})();
