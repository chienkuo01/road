"use strict";
(() => {
 const view=$("risk-view"), refresh=$("live-refresh");
 const visible=()=>!view.hidden&&!document.hidden;
 const clock=iso=>new Date(iso).toLocaleString("zh-TW",{
  timeZone:"Asia/Taipei",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false
 });
 let chart, boundary, markers, regionNames, timer, liveRequest, lastResult, historyRequest;
 let replay, frame=-1, displayed, liveError=false, nextPoll=0;
 const ticker=replayTimer(()=>seek(frame+1));
 const toolbar=text(""), play=text("播放所選時段","button"), leave=text("返回查詢結果","button");
 const citySelect=$("report-city"),districtSelect=$("report-district");
 const incidentSelect=$("report-incident");
 const roadButtons=[...$("report-roads").querySelectorAll("button")];
 const roadLabels={local:"一般道路",freeway:"國道",unknown:"其他道路"};
 let selectedCity="",selectedDistrict="",selectedRoad="",periodResult,chartEpoch=0,countyGeo,boundaryDetail=false,overviewZoom=0;
 const progress=document.createElement("input"), mode=text("","strong"), info=text("");
 const labels=view.querySelectorAll(".monitor-metrics>div:not(#event-metric) span");
 const listTitle=$("report-list-panel").querySelector("h2");
 const listToggle=$("report-list-toggle");
 const listCollapsed=()=>wideMap(listToggle);
 const mapTitle=view.querySelector(".monitor-grid h2");
 const historyPanel=view.querySelector(".history-panel");
 const scopeName=()=>selectedCity+selectedDistrict||"全台";
 const reportTitle=view.querySelector("h1");
 const remoteLinks=$("report-islands");
 const geocoder=new ReportGeocoder();
 const street=new ReportStreetMap({
  groups:zoom=>reportGroups(position=>chart.project(position,zoom),true),
  popup:markerPopup,locate:locateReports,onFocus:()=>drawReportList(true),focusedItems:focusedReports,
  parentScope:()=>!selectedCity||view.classList.contains("replaying")?"":selectedDistrict?selectedCity:"全台",
  returnToParent:()=>selectArea(selectedDistrict?selectedCity:"")
 });
 const source=$("report-source"),sourceBody=text("");
 const sourceButton=text(source.querySelector("summary").textContent.trim(),"button");
 sourceButton.type="button";
 sourceButton.title=sourceButton.textContent;
 sourceButton.setAttribute("aria-label",sourceButton.title);
 listToggle.before(sourceButton);
 // Keep the original links and help text, separate from the changing map legend.
 const reportStatus=text("","p"),detectorDetail=text("","p");
 const reportTimes=text("");
 reportTimes.id="report-times";
 // An older running server can still supply a cached page without this panel.
 const coverage=$("report-coverage"),checks=$("report-checks")||text("");
 checks.id="report-checks";
 checks.hidden=true;
 sourceBody.append(view.querySelector(".monitor-metrics"),...source.querySelectorAll(":scope > :not(summary)"));
 sourceBody.prepend(detectorDetail,coverage,reportStatus,reportTimes,checks);
 function placeHistory(){
  if(mobilePanels.matches)sourceBody.querySelector(".monitor-metrics").after(historyPanel);
  else view.append(historyPanel);
 }
 mobilePanels.addEventListener("change",placeHistory);
 placeHistory();
 source.replaceWith(sourceBody);
 const sourceDialog=setupSourceDialog(sourceButton,sourceBody,"report-source-dialog");
 sourceButton.textContent="統計與說明";
 const detector=text("","button");
 detector.id="report-detector";
 detector.type="button";
 detector.setAttribute("aria-haspopup","dialog");
 detector.setAttribute("aria-controls",sourceDialog.id);
 detector.setAttribute("aria-live","polite");
 detector.setAttribute("aria-atomic","true");
 detector.addEventListener("click",()=>sourceButton.click());
 $("report-applied").before(detector);
 const clockLine=$("live-time");
 const query=$("report-query"),resetQuery=$("report-now");
 const localMinute=ms=>new Date(ms+8*3600000).toISOString().slice(0,16);
 function resetDates(){
  const today=localMinute(Date.now());
  $("report-start").value=today.slice(0,10)+"T00:00";
  $("report-end").value=today;
  $("report-end").setCustomValidity("");
 }
 resetDates();
 let searching=false,queryId=0,requestedRange;
 updateDetector("loading");
 toolbar.className="replay-bar";
 const playback=text(""),speed=text("","select");
 playback.className="replay-controls";
 speed.setAttribute("aria-label","播放速度");
 speed.title="播放速度";
 for(const rate of reportSpeeds)speed.append(new Option(rate+" 倍速",rate));
 speed.addEventListener("change",()=>ticker.setSpeed(Number(speed.value)));
 playback.append(play,speed);
 progress.type="range";progress.min="0";progress.setAttribute("aria-label","通報回放進度");
 play.type=leave.type="button";
 toolbar.hidden=true;
 toolbar.append(mode,progress,leave);
 resetQuery.before(playback);
 info.className="monitor-info";
 refresh.before(clockLine,info);
 $("report-toggle").before(toolbar);

 let autoFit=true;
 async function initChart(){
  if(chart){
   chart.invalidateSize();
   if(!street.current)fitReports();
   return;
  }
  countyGeo=await fetchGeo(config.boundaries);
  if(chart||!visible())return;
  chart=L.map("live-map",{zoomSnap:.05,maxZoom:17,scrollWheelZoom:false,attributionControl:false});
  const namePane=chart.createPane("reportNames");
  namePane.style.cssText="z-index:450;pointer-events:none";
  regionNames=L.layerGroup().addTo(chart);
  markers=L.layerGroup().addTo(chart);
  chart.on("dragstart",()=>{autoFit=false});
  chart.on("zoomend",()=>{
   if(overviewZoom)autoFit=false;
   drawMarkers();
   if(!selectedDistrict&&!street.current&&overviewZoom&&chart.getZoom()>=Math.max(12,overviewZoom+.5)){
    const center=chart.getCenter(),zoom=chart.getZoom();
    overview();
    street.open({center,zoom,scope:scopeName()});
   }
  });
  chart.on("moveend",drawRegionNames);
  chart.on("resize",({newSize})=>{
   if(!newSize.x||!newSize.y||!visible()||!boundary)return;
   if(autoFit)overview();
   drawMarkers();
   if(street.current?.districtFeature)street.resizeDistrict(districtZoom());
  });
  // Collapsing the list changes the grid even when the window stays the same size.
  new ResizeObserver(()=>{
   if(visible()&&$("live-map").clientWidth)chart.invalidateSize({animate:false});
  }).observe($("live-map"));
  fitReports();
 }

 const regionStyle=()=>({weight:1.35,color:roadTheme.colors.line,opacity:1,fillColor:roadTheme.colors.land,fillOpacity:1,smoothFactor:.15});
 window.addEventListener("roadinsight:theme",()=>{
  if(!boundary)return;
  boundary.setStyle(regionStyle);
  shadeReports(displayed?.items||[]);
  markers.eachLayer(layer=>{if(layer instanceof L.Polyline)layer.setStyle({color:roadTheme.colors.ink})});
  drawRegionNames();
 });
 function overview(){
  if(!boundary)return;
  const national=!boundaryDetail&&boundary.getLayers().length>1;
  const bounds=national?mainlandBounds:selectedDistrict&&boundaryDetail?viewBounds(boundary.getLayers()[0]):viewBounds(boundary,selectedCity);
  if(!bounds.isValid())return;
  overviewZoom=0;
  const size=chart.getSize();
  const normal=listCollapsed()?6:14;
  const margin=national?overviewMargin(size,normal):normal;
  const padding=!national&&selectedCity&&!selectedDistrict?countyPadding(size,margin):[margin,margin];
  chart.fitBounds(bounds,{padding,animate:false});
  overviewZoom=chart.getZoom();
  autoFit=true;
 }
 function districtZoom(){
  const bounds=viewBounds(boundary.getLayers()[0]);
  return Math.min(17,chart.getBoundsZoom(bounds,false,listCollapsed()?[24,44]:[42,64]));
 }
 async function fitReports(wholeMap=false){
  // Replaying or changing road filters in the same district only changes pins.
  // Keep the street view mounted so short replays don't finish during a reload.
  if(!wholeMap&&selectedDistrict&&street.current?.districtFeature&&street.current.scope===scopeName()){
   street.updateBack();
   return;
  }
  street.close();
  if(!chart)return;
  chart.closePopup();
  const epoch=++chartEpoch;
  const focus=wholeMap?"":selectedCity;
  const district=wholeMap?"":selectedDistrict;
  let geo=countyGeo,detail=false;
  if(focus){
   try{
    const file=encodeURIComponent(focus)+".geojson";
    geo=await fetchGeo(config.districtDetailBase+file).catch(()=>fetchGeo(config.districtBase+file));
    if(district){
     const feature=geo.features.find(f=>norm(f.properties.name)===district);
     if(!feature)throw Error("找不到行政區界線");
     geo={type:"FeatureCollection",features:[feature]};
    }
    detail=true;
   }catch{
    geo={...countyGeo,features:countyGeo.features.filter(f=>norm(f.properties.name)===focus)};
   }
  }
  if(epoch!==chartEpoch)return;
  if(boundary)chart.removeLayer(boundary);
  remoteLinks.replaceChildren();
  boundaryDetail=detail;
  boundary=L.geoJSON(geo,{
   style:regionStyle,
   onEachFeature(f,layer){
    const name=norm(f.properties.name);
    layer.labelCenter=regionCenter(layer,chart.options.crs);
    layer.bindTooltip(()=>{
     const count=displayed?.items.filter(r=>detail?r.district===name:r.city===name).length;
     return (detail?focus:"")+name+(count==null||(!count&&displayed.insufficient)?"":"　"+count+" 組");
    },{sticky:true,className:"county-tooltip"});
    layer.on("mouseover",()=>layer.bringToFront().setStyle({color:roadTheme.colors.focus,weight:2.6}));
    layer.on("mouseout",()=>layer.setStyle({color:roadTheme.colors.line,weight:regionStyle().weight}));
    function enterRegion(){
     if(frame>=0||epoch!==chartEpoch||district)return;
     if(!focus)selectArea(name);
     else if(detail)selectArea(focus,name);
    }
    layer.on("click",enterRegion);
    const island=focus?detail&&!district&&outlyingDistricts[focus]?.includes(name):
     ["連江縣","金門縣","澎湖縣"].includes(name);
    if(island){
     const button=text(name,"button");
     button.onclick=enterRegion;
     button.dataset.region=name;
     remoteLinks.append(button);
    }
   }
  }).addTo(chart);
  remoteLinks.hidden=frame>=0||view.classList.contains("replaying")||!remoteLinks.childElementCount;
  overview();
  if(displayed)drawReports(displayed);
  else drawRegionNames();
  if(district&&detail&&visible()){
   const layer=boundary.getLayers()[0],bounds=viewBounds(layer);
   street.open({center:bounds.getCenter(),zoom:districtZoom(),
    scope:scopeName(),districtFeature:layer.feature});
  }
 }
 function setReportArea(city,district=""){
  if(selectedCity!==city)historyRequest=null;
  selectedCity=city;citySelect.value=city;
  const names=window.ROADINSIGHT_DISTRICTS[city]||[];
  selectedDistrict=names.includes(district)?district:"";
  districtSelect.replaceChildren(new Option("全部行政區",""),...names.map(name=>new Option(name,name)));
  districtSelect.hidden=!names.length;
  districtSelect.value=selectedDistrict;
 }
 function selectArea(city,district=""){
  if(frame>=0)return;
  setReportArea(city,district);
  updateScope();
  renderSelection();fitReports();
  $("live-list").scrollTop=0;
 }
 $("report-center").addEventListener("click",()=>{
  chart?.stop();
  // Keep a running replay scoped to its original events and timestamp.
  if(frame>=0)fitReports(true);
  else selectArea("");
 });
 citySelect.addEventListener("change",()=>selectArea(citySelect.value));
 districtSelect.addEventListener("change",()=>selectArea(selectedCity,districtSelect.value));
 incidentSelect.addEventListener("change",()=>{
  chart?.closePopup();
  if(searching){
   loadReports(false,requestedRange);
  }else{
   lastResult=null;
   clearResults("正在篩選通報…");
   fitReports();
   update();
  }
 });
 for(const b of roadButtons)b.addEventListener("click",()=>{
  selectedRoad=b.dataset.road;
  for(const button of roadButtons)button.setAttribute("aria-pressed",String(button===b));
  chart?.closePopup();
  renderSelection();
  fitReports();
 });
 const rawCount=items=>items.reduce((sum,r)=>sum+1+(r.related?.length||0),0);
 function renderSelection(emptyPlayback=false,refreshOnly=false){
  const range=searching&&requestedRange;
  const date=value=>value.slice(5).replace("-","/").replace("T"," ");
  const time=range?date(range.start)+" – "+(range.start.slice(0,10)===range.end.slice(0,10)
   ?range.end.slice(11):date(range.end)):"近 60 分鐘";
  const filters=[roadLabels[selectedRoad],incidentSelect.value].filter(Boolean);
  const applied=$("report-applied");
  applied.replaceChildren(text(time,"span"));
  for(const filter of filters)applied.append(" · ",text(filter,"span"));
  view.classList.toggle("report-range",!!range||filters.length>0||!!selectedCity);
  view.classList.toggle("at-home",!searching&&!selectedCity&&!selectedRoad&&!incidentSelect.value);
  const data=searching?periodResult:lastResult;
  const partial=!data||!reportAvailability(data,searching,liveError).hour;
  const group=key=>key?data?.byRoad?.[key]:data;
  let items;
  const shownCount=items=>items&&(!partial||items.length)?rawCount(items):"—";
  for(const b of roadButtons){
   const key=b.dataset.road,source=group(key);
   const filtered=source&&scopedReports(source,selectedCity,selectedDistrict);
   if(key===selectedRoad)items=filtered;
   b.querySelector("span").textContent=shownCount(filtered);
   b.hidden=key==="unknown"&&!filtered?.length&&key!==selectedRoad;
  }
  const subset=group(selectedRoad);
  if(!subset)return;
  let peaks=subset.peaks;
  if(selectedDistrict){
   const high=searching?Math.max(0,...items.map(r=>r.hourCount)):items.length;
   peaks={[selectedCity]:high};
  }
  render({...data,items,peaks,emptyPlayback},refreshOnly);
 }

 function shadeReports(items){
  if(!boundary)return;
  const places=new Set(items.map(r=>boundaryDetail?r.district:r.city));
  for(const button of remoteLinks.children){
   const name=button.dataset.region,count=items.filter(i=>(boundaryDetail?i.district:i.city)===name).length;
   button.textContent=name+(count?" "+count+" 組":"");
  }
  boundary.setStyle(f=>({fillColor:places.has(norm(f.properties.name))?roadTheme.colors.reported:roadTheme.colors.land}));
 }
 function drawRegionNames(){
  if(!boundary||!regionNames)return;
  regionNames.clearLayers();
  const size=chart.getSize(),pins=new Map();
  const national=!boundaryDetail&&chart.getZoom()<=overviewZoom+.05;
  const landscape=national&&size.y<=400&&size.x>=Math.max(480,size.y*1.5);
  const narrow=size.x<=560||landscape;
  const used=labelObstacles($("live-map"),view.querySelectorAll(
   "#live-map .leaflet-control-zoom,.report-map-actions button,#report-center,.island-toggle"));
  markers.eachLayer(m=>{
   if(!m.getLatLng)return;
   const {x,y}=chart.latLngToContainerPoint(m.getLatLng());
   const r=m.getIcon().options.iconSize[0]/2;
   const pin={x,y,half:r+3,gapY:r+(narrow?11:13)};
   used.push(pin);
   if(national&&m.options.reportCity)pins.set(m.options.reportCity,pin);
  });
  const columns=landscape?landscapeCallouts(size,pins,used):null;
  const regions=boundary.getLayers();
  const onLand=point=>{
   const location=chart.containerPointToLatLng(point);
   return regions.some(layer=>layer.getBounds().contains(location)&&insideRing(location,mainPolygon(layer)[0]));
  };
  const reported=new Set(displayed?.items.map(item=>boundaryDetail?item.district:item.city));
  const priority=l=>Number(reported.has(norm(l.feature.properties.name)));
  regions.sort((a,b)=>priority(b)-priority(a));
  const offsets=boundaryDetail?[-9,9,-18,18,-28,28].map(y=>[0,y]):[[0,-10],[0,10]];
  if(boundaryDetail&&narrow)offsets.unshift(...phoneLabelOffsets);
  for(const layer of regions){
   const name=norm(layer.feature.properties.name);
   if(national&&narrow&&reported.size&&!reported.has(name))continue;
   const half=name.length*(narrow?6:7)+2;
   const candidates=national&&reported.has(name)?reportLabelOffsets(half,narrow):offsets;
   const pin=pins.get(name);
   const external=columns?.get(pin);
   let center=external?null:regionLabelPosition(chart,layer,used,half,candidates);
   if(!center&&pin&&pin.x>=0&&pin.y>=0&&pin.x<=size.x&&pin.y<=size.y){
    const callout=external||reportCallout(size,used,half,pin,onLand);
    if(callout){
     center=chart.containerPointToLatLng(callout.label);
     L.polyline([chart.containerPointToLatLng(pin),chart.containerPointToLatLng(callout.end)],{
      pane:"reportNames",interactive:false,color:roadTheme.colors.ink,opacity:.68,weight:1.2
     }).addTo(regionNames);
    }
   }
   if(!center)continue;
   const className="report-region"+(national&&reported.size&&!reported.has(name)?" secondary":"");
   const icon=L.divIcon({className,html:text(name,"span"),iconSize:[2*half,18]});
   L.marker(center,{icon,pane:"reportNames",interactive:false,keyboard:false}).addTo(regionNames);
  }
 }
 function markerPosition(item){
  const point=item.approx?item.anchor:item;
  return Number.isFinite(point?.lat)&&Number.isFinite(point?.lon)?[point.lat,point.lon]:null;
 }
 const locationLabels={door:"門牌定位",address:"地址推估",intersection:"路口推估",near_intersection:"路口附近",
  milepost:"里程推估",interchange:"交流道附近",
  lane:"巷口附近",near_door:"門牌附近",city:"縣市概略位置",district:"行政區概略位置",
  google_door:"Google 門牌定位",google_cross:"Google 路口定位",google_lane:"Google 巷道附近",google_bridge:"Google 橋梁附近"};
 const estimated=item=>item.approx&&item.anchor&&!["city","district"].includes(item.anchor.level);
 function reportText(item,popup=false){
  const place=popup&&item.approx&&item.anchor?locationLabels[item.anchor.level]:"";
  const location=(item.city||"")+(item.district||"");
  const sameWay=item.corridorLevel?item.corridor+(item.corridorLevel>=3?" · 同向警示":" · 同向注意"):"";
  const tags=[roadLabels[item.kind],place,sameWay,item.nearby?"相鄰事件":""].filter(Boolean);
  const title=[item.at,location,...tags].filter(Boolean).join("　");
  const detail=[item.road,item.description].filter(Boolean).join("　")||"未提供路況說明";
  return {title,detail,location,tags};
 }
 function reportHeading(item,popup=false){
  const {title,detail,location,tags}=reportText(item,popup);
  const heading=text(popup?title:"","strong");
  if(!popup){
   if(item.at)heading.append(text(item.at,"time"));
   if(location)heading.append(text(location,"span"));
   for(const tag of tags)heading.append(text(tag,"small"));
  }
  if(item.incidentType)heading.append(text((popup?"　":"")+item.incidentType,"b"));
  return [heading,text(detail,"span")];
 }
 function markerPopup(items,preferred){
  const popup=text("");
  popup.className="report-popup";
  const rows=preferred?[preferred,...items.filter(i=>i.uid!==preferred.uid)]:items;
  if(rows.some(estimated))popup.append(text("推估位置，請以通報原文為準。","small"));
  if(rows.some(i=>i.approx&&!estimated(i)))popup.append(text("概略位置僅表示所屬區域。","small"));
  for(const item of rows)popup.append(...reportHeading(item,true));
  return popup;
 }
 const streetPoint=item=>!item.approx||estimated(item);
 function focusedReports(){
  const all=displayed?.items||[],focus=street.current?.focus;
  return focus?all.filter(focus.includes):all;
 }
 function reportGroups(project,onStreet=false){
  const points=[];
  const sources=focusedReports();
  for(const source of sources){
   const anchor=onStreet&&street.current?.locations?.get(source.uid);
   const item=anchor&&anchor.query===reportAddress(source)?{...source,anchor}:source;
   // Never place an administrative centre on a road as if it were an accident.
   if(onStreet&&!streetPoint(item))continue;
   const position=markerPosition(item);
   if(!position)continue;
   points.push({position,pixel:project(position),item});
  }
  const level=onStreet?"street":boundaryDetail?"district":chart.getZoom()<=overviewZoom+.05?"national":"county";
  const groups=groupReportPoints(points,level);
  if(level==="national"&&boundary){
   const centers=new Map(boundary.getLayers().map(l=>[norm(l.feature.properties.name),l.labelCenter]));
   for(const g of groups){
    const center=centers.get(g.items[0].city);
    if(g.items.length>1&&center){g.position=center;g.pixel=project(center)}
   }
  }
  return groups.map(({position,items,pixel})=>{
   const multi=items.length>1,approx=items.every(r=>r.approx&&!estimated(r));
   const nearby=items.some(r=>r.nearby||r.corridorLevel>=3);
   const byAddress=items.some(estimated);
   const name=onStreet?"":items[0].city+(boundaryDetail?items[0].district||"":"")+" ";
   const samePoint=onStreet&&items.every(i=>{
    const p=markerPosition(i);
    return p[0]===position[0]&&p[1]===position[1];
   });
   const label=multi?name+items.length+" 組事件"+(approx||samePoint?"，點開查看":"，放大查看"):
    [reportText(items[0]).title,items[0].incidentType].filter(Boolean).join("　");
   const className="report-dot"+(multi?" multiple":"")+(approx?" approximate":nearby?" nearby":byAddress?" estimated":"");
   const caption=onStreet&&!multi&&byAddress&&items[0].anchor.label&&
    !groups.some(other=>other.pixel!==pixel&&Math.abs(other.pixel.x-pixel.x)<180&&Math.abs(other.pixel.y-pixel.y)<50)
    ?items[0].anchor.label:"";
   return {position,pixel,items,label,className,caption};
  });
 }
 function drawMarkers(){
  if(!markers||!displayed)return;
  markers.clearLayers();
  const placed=[];
  const scale=mapSymbolScale();
  const groups=reportGroups(p=>chart.latLngToContainerPoint(p));
  for(const {position,pixel,items,label,className} of groups.sort((a,b)=>b.items.length-a.items.length)){
   const multi=items.length>1,size=Math.round((multi?28:18)*scale);
   const offset=overviewOffset(pixel,size/2,placed,chart.getSize());
   const point=pixel.add(offset);
   placed.push({x:point.x,y:point.y,radius:size/2});
   const target=chart.containerPointToLatLng(point);
   if(pixel.distanceTo(point)>size/2){
    L.polyline([position,target],{color:roadTheme.colors.ink,weight:1.5,interactive:false}).addTo(markers);
   }
   const icon=L.divIcon({className,iconSize:[size,size],html:multi?String(items.length):""});
   // The first zoom can finish before Leaflet mounts the marker group.
   const marker=L.marker(target,{icon,title:label,riseOnHover:true,reportCity:items[0].city});
   marker.on("add",()=>marker.getElement().setAttribute("aria-label",label));
   marker.on("click",()=>locateReports(items)).addTo(markers);
  }
  drawRegionNames();
 }
 async function reportAreas(items){
  const areas=new Map();
  for(const item of items){
   if(streetPoint(item)||!item.anchor)continue;
   const district=item.anchor.level==="district"?item.district:"";
   const id=item.city+district;
   if(!areas.has(id))areas.set(id,{city:item.city,district,items:[],location:{lat:item.anchor.lat,lng:item.anchor.lon}});
   areas.get(id).items.push(item);
  }
  return Promise.all([...areas.values()].map(async area=>{
   try{
    const geo=area.district?await fetchGeo(config.districtBase+encodeURIComponent(area.city)+".geojson"):countyGeo;
    area.feature=geo.features.find(f=>norm(f.properties.name)===(area.district||area.city));
   }catch{ /* Keep a broad view if an administrative outline is unavailable. */ }
   area.bounds=area.feature?viewBounds(L.geoJSON(area.feature),area.city):L.latLng(area.location).toBounds(area.district?12000:50000);
   return area;
  }));
 }
 function openStreets(bounds,items,fallback,focus){
  chart.closePopup();
  if(ticker.running)stopReplay();
  const zoomFor=area=>Math.min(17,chart.getBoundsZoom(area,false,[88,100]));
  const previous=street.current?.locations;
  const previousZoom=street.current?street.map?.getZoom()||0:0;
  const locations=new Map();
  for(const item of items){
   const prior=previous?.get(item.uid);
   if(prior===null||prior?.query===reportAddress(item))locations.set(item.uid,prior);
  }
  const candidates=items.filter(i=>reportAddress(i)&&!locations.has(i.uid));
  // Only resolve a small selection on demand. Never geocode the live feed in bulk.
  const lookup=candidates.length>0&&candidates.length<=5;
  const prepare=async current=>{
   async function resolve(item){
    const hit=await geocoder.find(item);
    locations.set(item.uid,hit?{...hit,query:reportAddress(item)}:null);
   }
   if(lookup){
    // Check access on the first address before starting any other requests.
    if(!geocoder.client)await resolve(candidates.shift());
    if(!current())return;
    await Promise.all(candidates.map(resolve));
   }
   if(!current())return;
   const resolved=items.map(i=>locations.get(i.uid)?{...i,anchor:locations.get(i.uid)}:i);
   const areas=await reportAreas(resolved);
   const points=resolved.filter(streetPoint);
   const positions=points.map(markerPosition).filter(Boolean);
   let area=bounds,zoom,item=null;
   if(fallback&&positions.length){
    area=L.latLngBounds(positions);
    const camera=reportCamera(positions,(p,z)=>chart.project(p,z),chart.getSize());
    zoom=camera.together?Math.max(camera.zoom,previousZoom):camera.zoom;
    if(camera.together)item=points[0];
   }else if(fallback){
    area=L.latLngBounds([]);
    for(const region of areas)area.extend(region.bounds);
    if(areas.length===1)item=resolved[0];
   }
   return {center:area.getCenter(),zoom:zoom??zoomFor(area),item,
    areas,locations,warning:lookup?geocoder.warning:""};
  };
  street.open({prepare,lookup,scope:scopeName(),fallback,focus});
 }
 function locateReports(items){
  if(ticker.running)stopReplay();
  chart.closePopup();
  const first=items[0],position=markerPosition(first);
  const bounds=L.latLngBounds(items.map(markerPosition));
  const popup=()=>L.popup({maxHeight:190,maxWidth:285}).setLatLng(position)
   .setContent(markerPopup(items,first)).openOn(chart);
  openStreets(bounds,items,popup,reportFocus(items));
 }
 function drawReports(result){
  displayed=result;
  shadeReports(result.items);
  drawMarkers();
  street.update(result.items);
  drawReportList();
 }
 function drawReportList(reset=false){
  if(!displayed)return;
  const focus=street.current?.focus;
  const items=focusedReports();
  if(reset)drawMarkers();
  drawMetrics(items,focus);
  const title=frame>=0?"已播放通報":searching?"查詢結果":"最近一小時";
  listTitle.textContent=focus?focus.name+" · "+items.length+" 組事件":title;
  const list=$("live-list");
  list.replaceChildren();
  if(reset)list.scrollTop=0;
  if(!items.length){
   const empty=displayed.emptyPlayback?"所選時段及篩選條件下，沒有可播放的通報。":
    displayed.insufficient?"這段時間沒有可確認的通報紀錄。":(focus?.name||scopeName())+"在這段時間沒有符合條件的通報。";
   list.append(text(empty));
  }
  for(const item of items){
   const canLocate=chart&&markerPosition(item);
   const row=text("",canLocate?"button":"div");
   row.className="report-row";row.append(...reportHeading(item));
   list.append(row);
   if(item.related?.length){
    const more=text("","details");
    more.className="related";
    more.append(text("疑似同一事件，另有 "+item.related.length+" 則通報","summary"));
    for(const r of item.related)more.append(text([r.at,r.road,r.description].filter(Boolean).join("　"),"p"));
    list.append(more);
   }
   if(!canLocate)continue;
   row.addEventListener("click",()=>locateReports([item]));
  }
 }
 function updateDetector(kind){
  const {status,label,description}=reportDetector(kind,searching||frame>=0);
  const reason=kind==="loading"||coverage.hidden?"":coverage.textContent;
  detectorDetail.textContent=description;
  reportTimes.replaceChildren();
  if(!searching&&frame<0&&lastResult&&kind!=="loading"){
   for(const [name,value] of [["上次成功取得資料",lastResult.fetched],["警廣最後修改紀錄",lastResult.latest]]){
    if(!Number.isFinite(Date.parse(value)))continue;
    const stamp=text(clock(value),"time");
    stamp.dateTime=value;
    reportTimes.append(text(name,"span"),stamp);
   }
  }
  detector.title=[description,reason].filter(Boolean).join("。");
  detector.setAttribute("aria-label",detector.title+"，查看通報統計與說明");
  if(detector.dataset.status===status)return;
  detector.dataset.status=status;
  detector.textContent=label;
 }
 function state(message,kind,detail=message){
  updateDetector(kind);
  reportStatus.textContent=detail;
  $("live-state").textContent=message;
  $("live-state").dataset.kind=kind;
 }
 function showChecks(data,levels){
  checks.hidden=searching||!hasReportWindows(data);
  if(checks.hidden)return;
  const rows=[[20,"同向路段","road"],[30,"相鄰事件","near"],[60,"區域件數","hour"]];
  checks.replaceChildren(...rows.map(([minutes,name,key])=>{
   const c=data.windows[minutes],active=data.available[key];
   const row=text("","div");
   const progress=(c.successful-(c.legacy||0))+" / "+c.expected+" 段";
   const paused=data.available.kind==="failed";
   const status=active?(levels[key]||"ok"):paused?"paused":"collecting";
   row.dataset.status=status;
   const label=status==="paused"?"暫停":reportDetector(status,false).label;
   row.append(text(name+" · "+minutes+" 分鐘"),text(progress),text(label,"strong"));
   return row;
  }));
 }
 function drawMetrics(items,focus){
  const data=displayed;
  const replaying=frame>=0;
  const {available,insufficient}=data;
  const count=rawCount(items);
  const districts=new Set(items.filter(i=>i.district).map(i=>i.city+i.district)).size;
  const city=focus?.city||selectedCity;
  $("report-scope").textContent=focus?.name||selectedCity+selectedDistrict||"全台灣";
  const counts=city?{[city+selectedDistrict]:data.peaks[city]||0}:data.peaks;
  const {kind,alerts,watches,nearby,levels}=reportDecision(available,items,counts);
  $("report-roads").classList.toggle("focused",!!focus);
  labels[0].textContent=focus?"所選通報":replaying?"回放累計通報":searching?"時段通報總數":"近 60 分鐘通報";
  $("live-count").textContent=(insufficient&&!count)?"—":count+" 則";
  $("report-total").textContent=insufficient&&!count?"":count+" 則";
  $("live-events").textContent=insufficient&&!count?"—":items.length+" 組";
  $("live-areas").textContent=insufficient&&!count?"—":districts+" 區";
  $("live-nearby").textContent=available.near?nearby+" 組":"—";
  const peak=Math.max(0,...Object.values(counts));
  const summary=searching&&available.hour?(city+selectedDistrict||"單一縣市")+"每小時最高 "+peak+" 組":"";
  coverage.hidden=!available.note;
  coverage.textContent=available.note;
  showChecks(data,levels);
  const signals=[...alerts,...watches];
  if(signals.length){
   const prefix=(replaying?"回放":searching?"時段":"")+(alerts.length?"警示":"注意");
   const rest=signals.length>1?"，另有 "+(signals.length-1)+" 項":"";
   const short=prefix+" · "+signals[0]+rest;
   const details=[alerts.length&&"警示 · "+alerts.join("、"),watches.length&&"注意 · "+watches.join("、"),summary];
   state(short,kind,details.filter(Boolean).join("。"));
   if(available.note)$("live-state").append(" ",text(available.note,"span"));
  }else if(available.note){
   const active=[available.road&&"同向",available.near&&"相鄰",available.hour&&"區域件數"].filter(Boolean);
   const message=active.length?active.join("、")+"偵測中　·　"+available.note:available.note;
   state(message,kind,active.length?"已啟用的項目未達警示門檻":"");
  }else state(["未達警示門檻",summary].filter(Boolean).join("　·　"),"ok");
 }
 function render(data,refreshOnly=false){
  const available=reportAvailability(data,searching,liveError);
  if(frame>=0){
   clockLine.textContent="";
   info.textContent=clock(replay.frames[frame])+"　·　"+(frame+1)+" / "+replay.frames.length;
   progress.setAttribute("aria-valuetext",clock(replay.frames[frame]));
  }else{
   clockLine.textContent=!searching&&data.fetched?"上次成功取得資料 "+clock(data.fetched):"";
   info.textContent="";
   countdown();
  }
  const result={...data,available,insufficient:!available.hour,items:markReportSignals(data.items,available)};
  // A new feed timestamp often means only unrelated roadworks changed.
  // Leave the current popup, expanded rows and map intact on identical results.
  if(refreshOnly&&displayed&&displayed.insufficient===result.insufficient&&
    JSON.stringify(displayed.items)===JSON.stringify(result.items)){
   displayed=result;
   drawMetrics(focusedReports(),street.current?.focus);
  }else drawReports(result);
 }
 function countdown(){
  if(frame>=0||searching)return;
  const seconds=Math.max(1,Math.ceil((nextPoll-Date.now())/1000));
  const remaining=liveRequest?"":seconds+" 秒後檢查";
  if(info.textContent!==remaining)info.textContent=remaining;
 }
 function stopReplay(){
  ticker.pause();
  play.textContent=frame<0?"播放所選時段":frame===replay.frames.length-1?"重新播放":"繼續播放";
 }
 function seek(index){
  frame=index;progress.value=index;
  render(reportsAt(replay,index));
  if(index===replay.frames.length-1){
   stopReplay();
   info.textContent+="　·　回放完成";
  }
 }
 function switchMode(playing){
  query.hidden=$("report-roads").hidden=playing;
  toolbar.hidden=!playing;
  refresh.hidden=searching;
  view.classList.toggle("replaying",playing);
  labels[2].textContent=searching?"時段內相鄰事件":"近 30 分鐘相鄰事件";
  if(playing){
   collapseFilters("report");
   progress.before(playback);
   progress.after(info);
   progress.max=replay.frames.length-1;
   progress.disabled=replay.frames.length===1;
   reportTitle.textContent=scopeName()+"警廣通報回放";
   const {start,end}=periodResult;
   const compact=value=>value.replaceAll("-","/").replace("T"," ");
   const until=start.slice(0,10)===end.slice(0,10)?end.slice(11):compact(end);
   mode.textContent=[scopeName(),roadLabels[selectedRoad],periodResult.incident,compact(start)+" – "+until].filter(Boolean).join(" · ");
   mode.append(detector);
   historyPanel.hidden=true;
  }else{
   $("report-applied").before(detector);
   resetQuery.before(playback);
   refresh.before(info);
   updateScope();
  }
  fitReports();
  $("live-list").scrollTop=0;
 }
 function startReplay(){
  if(play.disabled)return;
  if(ticker.running){stopReplay();return}
  if(frame<0){loadReports(true);return}
  runReplay();
 }
 function runReplay(){
  if(frame<0||frame===replay.frames.length-1){
   switchMode(true);
   seek(0);
  }
  if(frame===replay.frames.length-1)return;
  play.textContent="暫停回放";
  ticker.start();
 }
 play.addEventListener("click",startReplay);
 progress.addEventListener("input",()=>{seek(Number(progress.value));stopReplay()});
 function finishReplay(){
  frame=-1;stopReplay();replay=null;
  switchMode(false);
  if(location.hash==="#replay")window.history.replaceState(null,"","#monitor");
 }
 leave.addEventListener("click",()=>{
  finishReplay();
  renderSelection();
 });
 function clearResults(message){
  displayed=null;
  markers?.clearLayers();shadeReports([]);street.update([]);
  $("live-list").replaceChildren();$("live-list").scrollTop=0;
  listTitle.textContent=searching?"查詢結果":"最近一小時";
  coverage.hidden=true;
  checks.hidden=true;
  $("report-roads").classList.remove("focused");
  for(const key of ["live-count","live-events","live-areas","live-nearby"])$(key).textContent="—";
  $("report-total").textContent="";
  renderSelection();
  state(message,"loading");
 }
 function goLive(){
  collapseFilters("report");
  searching=false;queryId++;resetQuery.hidden=true;play.disabled=false;
  periodResult=null;resetDates();
  finishReplay();
  if(lastResult?.incident!==incidentSelect.value)lastResult=null;
  if(lastResult){
   renderSelection();
   if(Date.now()>=nextPoll)updateDetector("loading");
  }
  else{
   clockLine.textContent="";
   labels[0].textContent="近 60 分鐘通報";
   clearResults("正在讀取警廣通報…");
  }
  update(true);countdown();
 }
 resetQuery.addEventListener("click",goLive);
 function returnHome(){
  setReportArea("");
  incidentSelect.value="";
  selectedRoad="";
  for(const button of roadButtons)button.setAttribute("aria-pressed",String(button.dataset.road===""));
  historyPanel.open=false;
  if(sourceDialog.open)sourceDialog.close();
  historyRequest=null;
  chart?.stop();chart?.closePopup();
  goLive();
  $("live-list").scrollTop=0;
  window.scrollTo({top:0,behavior:"instant"});
 }
 $("report-home")?.addEventListener("click",returnHome);
 document.querySelector('.nav[data-view="risk"]').addEventListener("click",event=>{
  if(event.isTrusted)returnHome();
 });
 query.addEventListener("submit",event=>{
  event.preventDefault();
  loadReports(false);
 });
 async function loadReports(autoplay,range){
  if(!range&&!query.reportValidity())return;
  const {start,end}=range||{start:$("report-start").value,end:$("report-end").value};
  const minutes=(Date.parse(end+"+08:00")-Date.parse(start+"+08:00"))/60000;
  if(!(minutes>=0&&minutes<1440)){
   $("report-end").setCustomValidity("請選擇開始時間之後的時段，最多 24 小時，含結束分鐘。");
   $("report-end").reportValidity();return;
  }
  if(!range&&!autoplay)collapseFilters("report");
  requestedRange={start,end};
  const id=++queryId,city=selectedCity,district=selectedDistrict,road=selectedRoad,incident=incidentSelect.value;
  if(!street.current?.districtFeature)street.close();
  chart?.closePopup();
  searching=true;resetQuery.hidden=false;refresh.hidden=true;
  labels[0].textContent="時段通報總數";
  labels[2].textContent="時段內相鄰事件";
  listTitle.textContent="查詢結果";
  info.textContent=clockLine.textContent="";
  $("live-list").scrollTop=0;
  if(!autoplay||periodResult?.start!==start||periodResult.end!==end||periodResult.incident!==incident){
   periodResult=null;
   play.disabled=true;
   clearResults("正在讀取本機紀錄…");
   try{
    const response=await fetch("/api/monitor/reports?"+new URLSearchParams({start,end,incident}),{cache:"no-store"});
    const data=await response.json();
    if(id!==queryId)return;
    if(!data.ok)throw Error(data.error);
    periodResult={...data,start,end,incident};
   }catch{
    if(id===queryId)state("無法讀取已保存的通報。","stale");
    return;
   }finally{
    if(id===queryId)play.disabled=false;
   }
  }
  const playRequested=autoplay&&visible()&&city===selectedCity&&district===selectedDistrict&&road===selectedRoad&&
    incident===incidentSelect.value&&start===$("report-start").value&&end===$("report-end").value;
  if(playRequested){
   replay=reportTimeline(periodResult,city,road,district);
   if(replay.frames.length){runReplay();return}
   replay=null;
  }
  fitReports();renderSelection(playRequested);
 }
 query.addEventListener("input",()=>$("report-end").setCustomValidity(""));
 function renderLive(refreshOnly){
  try{
   renderSelection(false,refreshOnly);
  }catch(error){
   console.error("無法顯示通報資料",error);
   coverage.hidden=checks.hidden=true;
   state("通報畫面更新失敗，請重新整理網頁。","displayError");
  }
 }
 async function update(cached=false){
  const incident=incidentSelect.value;
  if(!visible()||liveRequest?.incident===incident||searching||frame>=0)return;
  const request={incident};
  liveRequest=request;refresh.disabled=true;refresh.textContent="更新中…";countdown();
  try{
   const params=new URLSearchParams({incident});
   if(cached)params.set("cached","1");
   const response=await fetch("/api/monitor/live?"+params,{cache:"no-store",signal:AbortSignal.timeout(45000)});
   const data=await response.json();
   if(liveRequest!==request)return;
   if(!response.ok||!Number.isFinite(data.retryAfter))throw Error("無法確認下次檢查時間");
   nextPoll=Date.now()+1000*data.retryAfter;
   if(!data.ok&&data.pending){
    if(!searching&&frame<0)state("正在同步警廣資料","syncing");
    return;
   }
   if(!data.ok&&cached&&data.retryAfter===0)return;
   if(!data.ok)throw Error(data.error);
   lastResult={...data,incident};liveError=false;
   if(frame<0&&!searching)renderLive(true);
  }catch{
   if(liveRequest!==request)return;
   nextPoll=Date.now()+15000;
   liveError=true;
   if(frame>=0||searching)return;
   if(lastResult)renderLive(false);
   else{
    state("警廣通報暫時無法更新，已暫停判定。稍後會自動重試。","failed");
    $("live-list").textContent="目前無可用資料。";
   }
  }finally{
   if(liveRequest===request){
    liveRequest=null;refresh.disabled=false;refresh.textContent="更新";countdown();
    if(cached&&nextPoll<=Date.now())update();
   }
  }
 }

 function updateScope(){
  if(frame<0)reportTitle.textContent=scopeName()+"警廣事故通報";
  $("report-scope").textContent=selectedCity+selectedDistrict||"全台灣";
  historyPanel.hidden=!!selectedDistrict;
  mapTitle.textContent=scopeName()+"通報位置";
  $("live-map").setAttribute("aria-label",mapTitle.textContent+"地圖");
  historyPanel.querySelector("summary").textContent=(selectedCity||"全台")+" A1、A2 異常案例與前八週比較";
  if(historyPanel.open&&!historyPanel.hidden)history();
 }
 async function history(){
  if(selectedDistrict)return;
  if(!historyRequest||historyRequest.version!==lastImport){
   const params=new URLSearchParams({city:selectedCity});
   $("history-note").textContent="讀取"+scopeName()+"歷史事故…";
   $("history-bars").replaceChildren();
   historyRequest={version:lastImport,promise:fetch("/api/monitor/history?"+params,{cache:"no-store"}).then(r=>r.json())};
  }
  const request=historyRequest;
  try{
   const data=await request.promise;
   if(request!==historyRequest||selectedDistrict)return;
   if(!data.ok){$("history-note").textContent=data.error;return data}
   if(data.city!==selectedCity)throw Error("歷史範圍不一致");
   const hour=String(data.hour).padStart(2,"0");
   $("history-note").textContent=scopeName()+" "+data.day+" "+hour+" 時共 "+data.actual+" 件，前 8 週同時段平均 "+data.mean+" 件，Z 分數為 "+data.z+"。";
   const max=Math.max(...data.series.map(d=>d.count));
   $("history-bars").replaceChildren(...data.series.map(d=>{
    const column=text(""),bar=document.createElement("i");
    bar.style.height=90*d.count/max+"px";
    column.append(text(d.count,"strong"),bar,text(d.day,"span"));
    return column;
   }));
   return data;
  }catch{
   if(request!==historyRequest)return;
   historyRequest=null;
   $("history-note").textContent="暫時無法取得歷史資料。";
  }
 }
 function onView(){
  clearInterval(timer);
  if(!visible()){if(ticker.running)stopReplay();if(view.hidden){chartEpoch++;street.close()}return}
  initChart().catch(()=>{$("live-map").textContent="行政區界線載入失敗，仍可查看通報清單。"});
  if(!searching&&Date.now()>=nextPoll)updateDetector("loading");
  update(true);
  timer=setInterval(()=>{
   if(searching||frame>=0)return;
   if(!liveRequest&&Date.now()>=nextPoll)update();
   countdown();
  },1000);
 }
 refresh.addEventListener("click",()=>update());
 historyPanel.addEventListener("toggle",e=>{if(e.target.open)history()});
 document.addEventListener("visibilitychange",onView);
 new MutationObserver(onView).observe(view,{attributes:true,attributeFilter:["hidden"]});
 function openMonitor(){
  if(!["#monitor","#replay"].includes(location.hash))return;
  document.querySelector('.nav[data-view="risk"]').click();
  if(location.hash==="#replay"&&frame<0)startReplay();
  if(location.hash==="#monitor"&&searching)goLive();
 }
 window.addEventListener("hashchange",openMonitor);
 openMonitor();
})();
