"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const script=fs.readFileSync(path.join(__dirname,"../static/js/report-street.js"),"utf8");
const {groupReportPoints,overviewOffset,reportFocus,reportCamera}=vm.runInNewContext(
 script+"\n({groupReportPoints,overviewOffset,reportFocus,reportCamera})");
const point=(item,x)=>({item,pixel:{x,y:30,distanceTo:p=>Math.abs(p.x-x)}});

test("Taiwan overview separates Taichung and Caotun even when points coincide",()=>{
 const items=Array.from({length:16},(_,uid)=>({uid,city:"臺中市",district:uid%2?"北區":"西區"}));
 const other={uid:16,city:"南投縣",district:"草屯鎮"};
 const points=[...items,other].map((i,n)=>point(i,n%2?64:30));
 const groups=groupReportPoints(points,"national");
 assert.equal(groups.length,2);
 assert.equal(groups[0].items.length,16);
 const focus=reportFocus(groups[0].items);
 assert.equal(focus.name,"臺中市");
 assert.deepEqual([...items,other].filter(focus.includes),items);
 assert.ok(!focus.includes({...other,uid:0}));
 const [dx,dy]=overviewOffset(points[0].pixel,9,[{x:30,y:30,radius:14}],{x:320,y:290});
 assert.ok(Math.hypot(dx,dy)>=26);
});

test("county view separates districts, district focus follows updates and marker focus keeps only its IDs",()=>{
 const a={city:"臺中市",district:"北區",uid:0};
 const b={city:"臺中市",district:"西區",uid:1};
 const c={city:"臺南市",district:"北區",uid:2};
 const incoming={...a,uid:3};
 const points=[a,b,incoming].map((item,n)=>point(item,10+n));
 assert.equal(groupReportPoints(points,"district").length,2);
 assert.equal(groupReportPoints(points,"street").length,1);
 const rows=[a,b,c,incoming];
 assert.deepEqual(rows.filter(reportFocus([],a).includes),[a,incoming]);
 assert.deepEqual(rows.filter(reportFocus([a]).includes),[a]);
 assert.deepEqual(rows.filter(reportFocus([],{city:"臺中市",district:"和平區"}).includes),[]);
});

test("street camera separates dense groups and opens a single popup for coincident points",()=>{
 const size={x:740,y:490};
 const camera=xs=>reportCamera(xs,x=>({x,y:0}),size);
 assert.equal(camera([0]).together,true);
 assert.equal(camera([2,2]).together,true);
 assert.equal(camera([0,26]).together,true);
 assert.equal(camera([0,27]).together,false);
 const group=camera([0,100,200,300,400,500]);
 assert.equal(group.together,false);
 assert.ok(group.zoom>camera([0,20000]).zoom);
 assert.ok(group.zoom<=19);
});

function makeStreet(){
 const nodes={"report-street":{parentElement:{classList:{remove(){}}}},
  "live-map":{},"live-list":{scrollTop:80},"report-map-status":{},
  "report-back":{addEventListener(){}}};
 const Street=vm.runInNewContext(script+"\nReportStreetMap",{
  $:id=>nodes[id],window:{addEventListener(){}},clearTimeout
 });
 const street=new Street({
  onFocus(){street.list.scrollTop=0},
  focusedItems:()=>street.feed.filter(street.current.focus.includes),
  parentScope:()=>street.district?street.city:street.city?"全台":"",
  returnToParent:()=>{if(street.district)street.district="";else street.city="";street.close()}
 });
 street.map={getCenter:()=>street.center,getZoom:()=>street.zoom,
  moveCamera:({center,zoom})=>Object.assign(street,{center,zoom})};
 street.drawAreas=()=>{};
 street.update=items=>{street.pins=items};
 street.enter=(focus,center,zoom)=>{
  street.rememberView(focus);
  street.current={focus,scope:street.city||"全台"};
  street.list.scrollTop=0;
  street.map.moveCamera({center,zoom});
  street.updateBack();
 };
 return street;
}

test("resizing the report list refits a district until the user moves the camera",()=>{
 const street=makeStreet();
 street.current={districtCamera:{center:{lat:25,lng:121},zoom:13}};
 street.center={lat:()=>25,lng:()=>121};
 street.zoom=13;
 street.map.setZoom=z=>{street.zoom=z};
 street.resizeDistrict(14);
 assert.equal(street.zoom,14);
 street.resizeDistrict(13);
 assert.equal(street.zoom,13);
 street.zoom=16;
 street.resizeDistrict(14);
 assert.equal(street.zoom,16);
 street.zoom=13;
 street.center.lat=()=>25.1;
 street.resizeDistrict(14);
 assert.equal(street.zoom,13);
});

test("back restores report levels, camera and scroll, using the updated feed",()=>{
 const street=makeStreet();
 street.city="臺中市";
 const district={city:street.city,district:"西區"};
 const [a,b,c]=street.feed=[0,1,2].map(uid=>({...district,uid}));
 street.enter(reportFocus([],district),"西區",13);
 street.list.scrollTop=32;
 street.enter(reportFocus([a,b]),"路口",15);
 street.list.scrollTop=16;
 street.enter(reportFocus([a]),"單筆",17);
 street.enter(reportFocus([{...a}]),"單筆",17);
 assert.equal(street.previousViews.length,2);
 assert.equal(street.back.textContent,"← 返回上一層");
 street.feed=[a,c];
 street.goBack();
 assert.deepEqual([street.center,street.zoom,street.list.scrollTop],["路口",15,16]);
 assert.deepEqual(street.pins,[a]);
 street.goBack();
 assert.deepEqual([street.center,street.zoom,street.list.scrollTop],["西區",13,32]);
 assert.deepEqual(street.pins,[a,c]);
 assert.equal(street.back.textContent,"← 返回臺中市總覽");
 street.goBack();
 assert.equal(street.list.scrollTop,80);
 assert.equal(street.back.textContent,"← 返回全台總覽");
 assert.equal(street.back.hidden,false);
 street.goBack();
 assert.equal(street.city,"");
});

test("back cancels pending navigation, and reset removes all previous views",()=>{
 const street=makeStreet();
 const [a,b]=street.feed=[0,1].map(uid=>({uid,city:"臺中市"}));
 street.enter(reportFocus([a,b]),"臺中市",12);
 street.enter(reportFocus([a]),"單筆",17);
 street.pending=true;
 const epoch=street.epoch;
 street.goBack();
 assert.ok(street.epoch>epoch);
 assert.equal(street.pending,false);
 assert.equal(street.center,"臺中市");
 street.enter(reportFocus([b]),"別處",17);
 street.close();
 assert.equal(street.previousViews.length,0);
 assert.equal(street.current,null);
 assert.equal(street.back.hidden,true);
});

test("district overview returns to its own county, including the fallback without Google Maps",()=>{
 const street=makeStreet();
 street.city="臺北市";street.district="南港區";
 street.current={districtFeature:{},scope:"臺北市南港區"};
 street.updateBack();
 assert.equal(street.back.textContent,"← 返回臺北市總覽");
 street.close();
 assert.equal(street.back.textContent,"← 返回臺北市總覽");
 street.goBack();
 assert.equal(street.district,"");
 assert.equal(street.city,"臺北市");
 assert.equal(street.back.textContent,"← 返回全台總覽");
 street.goBack();
 assert.equal(street.back.hidden,true);
});
