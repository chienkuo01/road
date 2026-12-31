"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

// Exercise the shipped geometries without a browser or a tile provider.
function latLngBounds(points){
 const box={south:Infinity,north:-Infinity,west:Infinity,east:-Infinity,
  isValid(){return this.south<this.north&&this.west<this.east},
  extend(p){
   this.south=Math.min(this.south,p.lat??p.south);
   this.north=Math.max(this.north,p.lat??p.north);
   this.west=Math.min(this.west,p.lng??p.west);
   this.east=Math.max(this.east,p.lng??p.east);
  }};
 for(const p of points)box.extend(p);
 return box;
}
const script=fs.readFileSync(path.join(__dirname,"../static/js/region-view.js"),"utf8");
test("street shade excludes every selected island and keeps holes shaded",()=>{
 const exterior=vm.runInNewContext(script+"\ndistrictExterior");
 const ring=x=>[[x,23],[x+1,23],[x+1,24],[x,24],[x,23]];
 const coast=ring(120),island=ring(122),hole=[[120.2,23.1],[120.5,23.1],[120.4,23.3],[120.2,23.1]];
 const single=exterior({type:"Polygon",coordinates:[coast]});
 assert.equal(single.coordinates[0][1],coast);
 const multi=exterior({type:"MultiPolygon",coordinates:[[coast,hole],[island]]});
 assert.equal(multi.coordinates.length,2);
 assert.deepEqual([...multi.coordinates[0].slice(1)],[coast,island]);
 assert.equal(multi.coordinates[1][0],hole);
});
test("street shade clears on theme change or return and reuses geometry on replay",()=>{
 const theme={colors:{dark:true}},map={};
 let active=null,adds=0,removals=0;
 class Data{
  setStyle(style){assert.equal(style.clickable,false)}
  setMap(target){active=target}
  forEach(fn){if(this.feature)fn(this.feature)}
  remove(){this.feature=null;removals++}
  addGeoJson(feature){this.feature=feature;adds++}
 }
 const shade=vm.runInNewContext(script+"\ndistrictShade",{roadTheme:theme,google:{maps:{Data}}})(map);
 const area={geometry:{type:"Polygon",coordinates:[[[121,23],[122,23],[121,24],[121,23]]]}};
 shade(area);shade(area);
 assert.equal(active,map);
 theme.colors.dark=false;
 shade(area);
 assert.equal(active,null);
 theme.colors.dark=true;
 shade(area);
 assert.equal(active,map);
 assert.equal(adds,1);
 shade({geometry:{...area.geometry}});
 assert.equal(adds,2);
 assert.equal(removals,1);
 shade(null);
 assert.equal(active,null);
});
const {viewBounds,outlyingDistricts,countyPadding,regionLabelPosition}=vm.runInNewContext(
 script+"\n({viewBounds,outlyingDistricts,countyPadding,regionLabelPosition})",{L:{latLngBounds}});
test("county overviews use more of the phone width and preserve desktop padding",()=>{
 assert.deepEqual([...countyPadding({x:343},22)],[7,7]);
 assert.deepEqual([...countyPadding({x:313})],[6,6]);
 assert.deepEqual([...countyPadding({x:1024},22)],[22,22]);
 assert.deepEqual([...countyPadding({x:1024})],[14,14]);
});
test("phone overviews share margins and place a county name clear of its count",()=>{
 const {overviewMargin,reportLabelOffsets}=vm.runInNewContext(script+"\n({overviewMargin,reportLabelOffsets})");
 const size={x:320,y:610};
 assert.equal(overviewMargin(size,6),19);
 assert.equal(overviewMargin({x:980,y:640},14),14);
 const view={
  getSize:()=>size,
  latLngToContainerPoint:({lng:x,lat:y})=>({x,y,add:([dx,dy])=>({x:x+dx,y:y+dy})}),
  containerPointToLatLng:({x,y})=>({lng:x,lat:y})
 };
 const county=layer({geometry:{coordinates:[[[80,140],[180,140],[180,220],[80,220],[80,140]]]}});
 county.labelCenter={lng:130,lat:180};
 const used=[{x:130,y:180,half:15,gapY:23}];
 const placed=regionLabelPosition(view,county,used,20,reportLabelOffsets(20,true));
 assert.equal(placed.lng,130);
 assert.equal(placed.lat,204);
 assert.equal(used.length,2);
});
test("map controls reserve their visible space relative to the map, including the locator",()=>{
 const {labelObstacles,labelFits}=vm.runInNewContext(script+"\n({labelObstacles,labelFits})");
 const box=(left,top,width,height)=>({getBoundingClientRect:()=>({left,top,width,height})});
 const size={x:400,y:700};
 const obstacles=labelObstacles(box(10,90,400,700),[box(340,100,56,68),box(0,0,0,0)]);
 assert.equal(obstacles.length,1);
 assert.equal(labelFits(size,obstacles,20,{x:360,y:60}),false);
 assert.equal(labelFits(size,obstacles,20,{x:360,y:96}),true);
});
test("small coastal city names can use free water without covering controls or other counties",()=>{
 const callout=vm.runInNewContext(script+"\nreportCallout");
 const pin={x:237,y:92,half:15,gapY:23},size={x:320,y:610};
 const used=[pin,{x:290,y:92,half:20,gapY:30}];
 const result=callout(size,used,20,pin,p=>p.y>=48);
 assert.equal(result.label.x,237);
 assert.equal(result.label.y,44);
 assert.deepEqual([...result.end],[237,54]);
 assert.equal(used.length,3);
 assert.equal(callout(size,used,20,pin,()=>true),null);
 assert.equal(used.length,3);
});
test("landscape phone labels stay apart and leave room for map controls",()=>{
 const columns=vm.runInNewContext(script+"\nlandscapeCallouts");
 const size={x:534,y:214},used=[{x:82,y:23,half:55,gapY:26}];
 const points=[[281,15],[295,40],[273,56],[296,70],[246,44],[314,56],
  [263,81],[240,78],[236,103],[262,115],[220,132],[248,139]];
 const pins=points.map(([x,y])=>({x,y,half:15,gapY:23}));
 used.push(...pins);
 const names=columns(size,pins,used);
 assert.equal(names.size,pins.length);
 for(const dir of [-1,1]){
  const labels=pins.filter(p=>Math.sign(names.get(p).label.x-size.x/2)===dir).sort((a,b)=>a.y-b.y);
  let last=-10;
  for(const p of labels){
   const {x,y}=names.get(p).label;
   assert.ok(y>=last+18&&y<=size.y-10);
   assert.ok(Math.abs(x-size.x/2)>90);
   last=y;
  }
 }
});
test("nearby Dayuan and Luzhu labels can separate without crossing district boundaries",()=>{
 const view={
  getSize:()=>({x:343,y:593}),
  latLngToContainerPoint:({lng:x,lat:y})=>({x,y,add:([dx,dy])=>({x:x+dx,y:y+dy})}),
  containerPointToLatLng:({x,y})=>({lng:x,lat:y})
 };
 const occupied=[{x:200,y:160,half:21.5}];
 const district=layer({geometry:{coordinates:[[[130,130],[180,130],[180,180],[130,180],[130,130]]]}});
 district.labelCenter={lng:158,lat:157};
 const placed=regionLabelPosition(view,district,occupied,21.5);
 assert.ok(placed.lng>=130&&placed.lng<=157);
 assert.equal(occupied.length,2);
 const tiny=layer({geometry:{coordinates:[[[157,156],[159,156],[159,158],[157,158],[157,156]]]}});
 tiny.labelCenter=district.labelCenter;
 assert.equal(regionLabelPosition(view,tiny,occupied.slice(0,1),21.5),null);
});
test("county names shift away from a contrasting neighbouring fill",()=>{
 const point=(x,y)=>({x,y,add:([dx,dy])=>point(x+dx,y+dy)});
 const view={
  getSize:()=>({x:350,y:620}),
  latLngToContainerPoint:({lng,lat})=>point(lng,lat),
  containerPointToLatLng:({x,y})=>({lng:x,lat:y})
 };
 const county=layer({geometry:{coordinates:[[[80,200],[140,200],[140,240],[80,240],[80,200]]]}});
 county.labelCenter={lng:130,lat:220};
 const placed=regionLabelPosition(view,county,[],21.5,[[4,0],[-12,0]],true);
 assert.equal(placed.lng,118);
 assert.equal(placed.lat,220);
});
test("heat map drill-down uses the matching outline for every county and district",async()=>{
 const root=path.join(__dirname,"../static/data");
 const read=file=>JSON.parse(fs.readFileSync(path.join(root,file),"utf8"));
 const source=fs.readFileSync(path.join(__dirname,"../static/js/hotspots.js"),"utf8");
 const {hotspotBoundary,hotspotArea}=vm.runInNewContext(source+"\n({hotspotBoundary,hotspotArea})",{
  $:()=>({}),window:{addEventListener(){}},document:{addEventListener(){}},ResizeObserver:class{observe(){}},
  config:{boundaries:"taiwan-counties.geojson",districtBase:"districts/"},mainlandBounds:{},
  norm:s=>s.replaceAll("台","臺"),viewBounds,L:{geoJSON:g=>({getLayers:()=>g.features.map(layer)})},
  fetchGeo:url=>read(decodeURIComponent(url))
 });
 const names=read("district-names.json");
 const nation=await hotspotBoundary("","");
 assert.equal(nation.regions.features.length,22);
 let total=0;
 for(const f of nation.regions.features){
  const city=f.properties.name.replaceAll("台","臺");
  assert.deepEqual([...hotspotArea("","",city,names)],[city,""]);
  const area=await hotspotBoundary(city,"");
  assert.equal(area.feature.properties.name.replaceAll("台","臺"),city);
  for(const d of area.regions.features){
   const name=d.properties.name.replaceAll("台","臺");
   assert.deepEqual([...hotspotArea(city,"",name,names)],[city,name]);
   assert.equal(hotspotArea(city,name,name,names),null);
   total++;
  }
 }
 assert.equal(total,368);
 assert.equal(hotspotArea("臺北市","","中壢區",names),null);
});
function layer(feature){
 const convert=p=>Array.isArray(p[0])?p.map(convert):{lng:p[0],lat:p[1]};
 const rings=convert(feature.geometry.coordinates);
 return {feature,getLatLngs:()=>rings,getBounds:()=>latLngBounds(rings.flat(2))};
}
test("hotspot selection retains district metadata when fitting split geometries",async()=>{
 const dir=path.join(__dirname,"../static/data/districts-detail");
 const source=fs.readFileSync(path.join(__dirname,"../static/js/hotspots.js"),"utf8");
 const {hotspotBoundary}=vm.runInNewContext(source+"\n({hotspotBoundary})",{
  $:()=>({}),window:{addEventListener(){}},document:{addEventListener(){}},ResizeObserver:class{observe(){}},
  config:{districtDetailBase:""},norm:name=>name,viewBounds,
  L:{geoJSON:feature=>({getLayers:()=>[layer(feature)]})},
  fetchGeo:url=>geometries.get(decodeURIComponent(url))
 });
 const geometries=new Map();
 let tested=0;
 for(const file of fs.readdirSync(dir).filter(f=>f.endsWith(".geojson"))){
  const geo=JSON.parse(fs.readFileSync(path.join(dir,file),"utf8"));
  geometries.set(file,geo);
  for(const f of geo.features){
   const {city,name}=f.properties;
   const {bounds,feature,regions}=await hotspotBoundary(city,name);
   assert.equal(regions,null);
   assert.equal(feature,f);
   assert.ok(bounds.isValid(),city+name);
   tested++;
  }
 }
 assert.equal(tested,368);
});
for(const quality of ["districts","districts-detail"]){
 test(quality+" fits all 22 counties and 368 districts, retaining populated islands",()=>{
  const dir=path.join(__dirname,"../static/data",quality);
  const files=fs.readdirSync(dir).filter(f=>f.endsWith(".geojson"));
  assert.equal(files.length,22);
  const boxes=new Map();
  for(const file of files){
   const city=path.basename(file,".geojson");
   const layers=JSON.parse(fs.readFileSync(path.join(dir,file),"utf8")).features.map(layer);
   const county=viewBounds({getLayers:()=>layers},city);
   assert.ok(county.isValid(),city);
   if(city==="金門縣")assert.ok(county.north<24.6);
   if(city==="基隆市")assert.ok(county.north<25.2);
   for(const district of layers){
    const key=city+district.feature.properties.name,box=viewBounds(district);
    assert.ok(box.isValid(),key);
    boxes.set(key,box);
   }
   for(const name of outlyingDistricts[city]||[])assert.ok(boxes.has(city+name),name);
  }
  assert.equal(boxes.size,368);
  assert.ok(boxes.get("澎湖縣白沙鄉").north>23.74,"吉貝");
  assert.ok(boxes.get("連江縣東引鄉").south>26.3);
  assert.ok(boxes.get("金門縣烈嶼鄉").south>24.38);
  assert.ok(boxes.get("屏東縣恆春鎮").south>21.85);
 });
}
