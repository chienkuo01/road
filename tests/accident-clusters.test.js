"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const script=fs.readFileSync(path.join(__dirname,"../static/js/google-street.js"),"utf8");
const {clusterAccidents,differentLocations,groupTipPosition}=vm.runInNewContext(
 script+"\n({clusterAccidents,differentLocations,groupTipPosition})");
const point=(x,y,category="A2",count=1)=>({x,y,records:Array.from({length:count},()=>({lat:y,lon:x,category}))});

test("resizing a district refits its overview and preserves manual street views",()=>{
 const StreetMap=vm.runInNewContext(script+"\nGoogleStreetMap");
 const street=Object.create(StreetMap.prototype);
 const center={lat:25.04,lng:121.55};
 let lat=center.lat,zoom=13,moves=0,refreshes=0,target=13.25;
 Object.assign(street,{
  districtView:{center,zoom},previousViews:[],
  cb:{districtCamera:()=>({center,zoom:target})},
  map:{getCenter:()=>({lat:()=>lat,lng:()=>center.lng}),getZoom:()=>zoom,
   moveCamera:camera=>{moves++;zoom=camera.zoom}},
  refresh:()=>refreshes++
 });
 street.resizeDistrict();
 assert.equal(zoom,13.25);
 target=13;
 lat+=.01;
 street.resizeDistrict();
 lat=center.lat;zoom=16;
 street.resizeDistrict();
 zoom=13.25;street.previousViews.push({});
 street.resizeDistrict();
 assert.equal(moves,1);
 street.previousViews.pop();
 street.resizeDistrict();
 assert.equal(zoom,13);
 assert.equal(refreshes,5);
});

test("a cause change bypasses the street viewport cache and late responses cannot restore old points",async()=>{
 const requests=[],displayed=[];
 const fetch=url=>new Promise(resolve=>requests.push({
  cause:new URL(url,"http://localhost").searchParams.get("cause"),
  reply:id=>resolve({json:async()=>({ok:true,points:[{lat:24.5,lon:121.1,accident_id:id}]})})
 }));
 const StreetMap=vm.runInNewContext(script+"\nGoogleStreetMap",{clearTimeout,URLSearchParams,AbortController,fetch});
 const street=Object.create(StreetMap.prototype);
 const bounds={getSouthWest:()=>({lat:()=>24,lng:()=>120}),getNorthEast:()=>({lat:()=>25,lng:()=>122}),contains:()=>true};
 const state={city:"臺北市",district:"文山區",category:"A2",cause:""};
 Object.assign(street,{active:true,queryEpoch:0,map:{getBounds:()=>bounds},cb:{state:()=>({...state})},
  showPoints:ps=>displayed.push(ps[0].accident_id)});
 const all=street.loadPoints();
 requests[0].reply("all");await all;
 state.cause="未保持行車安全距離";
 const first=street.loadPoints();
 state.cause="未保持行車安全間隔";
 const second=street.loadPoints();
 requests[2].reply("second");await second;
 requests[1].reply("first");await first;
 await street.loadPoints();
 state.cause="";
 const cleared=street.loadPoints();
 requests[3].reply("all");await cleared;
 assert.deepEqual(requests.map(r=>r.cause),[null,"未保持行車安全距離","未保持行車安全間隔",null]);
 assert.deepEqual(displayed,["all","second","second","all"]);
});

test("mixed rings show the A1 fraction and preserve the total, including 3 of 722",()=>{
 const {drawAccidentMarker,accidentColors}=vm.runInNewContext(script+"\n({drawAccidentMarker,accidentColors})");
 function paint(fatal,count){
  const strokes=[],fills=[];
  const ctx={
   beginPath(){},arc(x,y,r,start,end){this.arcLength=end-start},
   stroke(){strokes.push({color:this.strokeStyle,angle:this.arcLength})},
   fill(){fills.push(this.fillStyle)},fillText(label){this.label=label}
  };
  drawAccidentMarker(ctx,{x:10,y:10,radius:16,fatal,records:Array(count)});
  assert.equal(ctx.label,String(count));
  return {strokes,fills};
 }
 const {A1,A2}=accidentColors;
 const mixed=paint(3,722);
 assert.equal(mixed.strokes[1].color,A2);
 assert.equal(mixed.strokes[2].color,A1);
 assert.ok(Math.abs(mixed.strokes[2].angle/(2*Math.PI)-3/722)<1e-12);
 assert.ok(mixed.fills.includes(A1));
 assert.equal(paint(2,4).strokes.at(-1).angle,Math.PI);
 assert.equal(paint(0,10).strokes.at(-1).color,A2);
 assert.equal(paint(10,10).strokes.at(-1).color,A1);
});

test("mobile markers shrink around the same centre without reducing tap radius or counts",()=>{
 const draw=vm.runInNewContext(script+"\ndrawAccidentMarker");
 const hit={x:148,y:81,radius:16,fatal:0,records:Array(125)};
 const canvas={beginPath(){},arc(x,y,r){this.circle=[x,y,r]},fill(){},stroke(){},fillText(label){this.label=label}};
 draw(canvas,hit,.875);
 assert.deepEqual(canvas.circle,[148,81,14]);
 assert.equal(canvas.label,"125");
 assert.equal(hit.radius,16);
});

test("nearby points across cell boundaries merge without losing exact-coordinate records",()=>{
 const a=point(57,10,"A2",4),b=point(62,10,"A1");
 const groups=clusterAccidents([a,b],13);
 assert.equal(groups.length,1);
 assert.equal(groups[0].records.length,5);
 assert.equal(groups[0].fatal,1);
 assert.equal(groups[0].x,58);
 assert.equal(differentLocations(groups[0].records),true);
 assert.equal(differentLocations(a.records),false);
 assert.equal(a.records.length,4);
});

test("zooming in splits nearby positions but preserves coincident records",()=>{
 const a=point(20,20,"A1",2),b=point(35,20);
 assert.equal(clusterAccidents([a,b],13).length,1);
 const zoomed=clusterAccidents([a,{...b,x:80}],15);
 assert.equal(zoomed.length,2);
 assert.equal(zoomed.find(g=>g.fatal).records.length,2);
 assert.equal(clusterAccidents([a,{...b,x:22}],19).length,1);
});

test("group breakdown stays on the map without covering the number",()=>{
 for(const [width,height] of [[860,540],[320,380]]){
  for(const x of [3,width/2,width-3])for(const y of [4,height/2,height-4]){
   const {left,top}=groupTipPosition(x,y,16,width,height,184,102);
   assert.ok(left>=8&&left+184<=width-8);
   assert.ok(top>=8&&top+102<=height-8);
   assert.ok(left>x+16||left+184<x-16||top>y+16||top+102<y-16);
  }
 }
});

test("top-left accident breakdown leaves the map back button accessible",()=>{
 const back={right:126,bottom:44};
 for(const width of [320,860]){
  const pos=groupTipPosition(58,62,14,width,380,184,102,back);
  assert.ok(pos.left>=back.right+8||pos.top>=back.bottom+8);
  assert.ok(pos.top+102<=380-8);
 }
});

test("back restores the last cluster view and clears history on district exit",()=>{
 const StreetMap=vm.runInNewContext(script+"\nGoogleStreetMap",{clearTimeout});
 const views=[],actions=[];
 const street=Object.create(StreetMap.prototype);
 const map={moveCamera:camera=>views.push(camera)};
 Object.assign(street,{map,previousViews:[],cb:{updateBackButton:()=>actions.push(street.previousViews.length)},
  dismissSelection:()=>{},clearPoints:()=>{},noticeText:()=>{},
  shell:{classList:{add(){}},parentElement:{classList:{remove(){}}}}});
 street.previousViews.push({center:1,zoom:13},{center:2,zoom:15});
 assert.equal(street.restoreView(),true);
 assert.deepEqual(views,[{center:2,zoom:15}]);
 assert.deepEqual(actions,[1]);
 street.close();
 assert.equal(street.restoreView(),false);
});

test("dense views preserve each accident once and leave room between markers",()=>{
 const points=Array.from({length:9000},(_,i)=>point((i*137)%820,(i*83)%513,i%111===0?"A1":"A2"));
 for(const zoom of [12.8,16,19]){
  const groups=clusterAccidents(points,zoom);
  const records=groups.flatMap(g=>g.records);
  assert.equal(records.length,9000);
  assert.equal(new Set(records).size,9000);
  assert.equal(groups.reduce((sum,g)=>sum+g.fatal,0),records.filter(p=>p.category==="A1").length);
  for(const [index,a] of groups.entries()){
   for(let i=0;i<index;i++){
    const b=groups[i];
    assert.ok(Math.hypot(a.x-b.x,a.y-b.y)>=a.radius+b.radius+5);
   }
  }
 }
});
