"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const path=require("node:path");
const script=fs.readFileSync(path.join(__dirname,"../static/js/hotspots.js"),"utf8");
const {nearestHotspot,heatOpacity,rasterGrid,backTarget,hotspotLibrary,hotspotPeriod,hotspotCasualties,hotspotZoom}=vm.runInNewContext(script+"\n({nearestHotspot,heatOpacity,rasterGrid,backTarget,hotspotLibrary,hotspotPeriod,hotspotCasualties,hotspotZoom})",{
 fmt:String,
 $:()=>({}),window:{addEventListener(){}},document:{addEventListener(){}},ResizeObserver:class{observe(){}}
});
test("single-category rankings show casualties separately from crash counts",()=>{
 assert.equal(hotspotCasualties({deaths:0,injured:25}),"25 人受傷");
 assert.equal(hotspotCasualties({deaths:5,injured:1}),"5 人死亡、1 人受傷");
 assert.equal(hotspotCasualties({deaths:2,injured:0}),"2 人死亡");
});
test("A1 starts with the year, and any chosen period survives switching categories",()=>{
 assert.equal(hotspotPeriod("A1",""),"year");
 assert.equal(hotspotPeriod("A2",""),"90");
 assert.equal(hotspotPeriod("",""),"90");
 for(const category of ["A1","A2",""]){
  for(const period of ["30","90","year"])assert.equal(hotspotPeriod(category,period),period);
 }
});
test("hotspots load Google Maps only for districts and fall back to the local map",async()=>{
 let calls=0;
 const lib={},load=async()=>{calls++;return lib};
 assert.equal(await hotspotLibrary("",true,load),null);
 assert.equal(await hotspotLibrary("西屯區",false,load),null);
 assert.equal(calls,0);
 assert.equal(await hotspotLibrary("西屯區",true,load),lib);
 assert.equal(await hotspotLibrary("",true,load),null);
 assert.equal(calls,1);
 assert.equal(await hotspotLibrary("西屯區",true,async()=>{throw Error("offline")}),null);
});
test("large areas and outlying islands cannot allocate a country-sized street raster",()=>{
 const wide=rasterGrid([[13150900,2480200,1],[13582700,3045910,1]]);
 assert.ok(wide.width<=1230&&wide.height<=1230);
 assert.ok(wide.step>100);
 const small=rasterGrid([[13150900,2480200,1]]);
 assert.equal(small.step,24);
 assert.ok(small.width>2*small.radius);
});
test("hotspot back returns through the detail, district and county levels",()=>{
 assert.equal(backTarget("桃園市","中壢區",true),"中壢區");
 assert.equal(backTarget("桃園市","中壢區",false),"桃園市");
 assert.equal(backTarget("桃園市","",false),"全台");
 assert.equal(backTarget("","",true),"全台");
 assert.equal(backTarget("","",false),"");
});
test("heatmap hit targets follow the closest cluster, not ranking order",()=>{
 const a={lat:25,lng:121.52},b={lat:25,lng:121.523};
 assert.equal(nearestHotspot([a,b],25,121.5228,12),b);
 assert.equal(nearestHotspot([a,b],25,121.5201,16),a);
 assert.equal(nearestHotspot([a,b],25,121.5215,16),null);
 assert.equal(nearestHotspot([a,b],25.01,121.52,10),null);
 assert.equal(nearestHotspot([],25,121.52,12),null);
});
test("heat fades at street level and stays visible at maximum zoom",()=>{
 assert.equal(heatOpacity(11),1);
 assert.ok(heatOpacity(14)>heatOpacity(16));
 assert.ok(heatOpacity(18)>0&&heatOpacity(18)<.5);
 assert.equal(heatOpacity(8,460),1);
 assert.ok(heatOpacity(16,460)<.1);
});
test("radius controls detail zoom, target size and heat smoothing",()=>{
 const spot={lat:25,lng:121.52};
 assert.equal(nearestHotspot([spot],25,121.5208,18,25),null);
 assert.equal(nearestHotspot([spot],25,121.524,18,500),spot);
 assert.equal(hotspotZoom(25),18);
 assert.equal(hotspotZoom(100),16.5);
 assert.equal(hotspotZoom(200),15.5);
 const points=[[1200,1200,2],[1500,1500,3]];
 const small=rasterGrid(points,25),large=rasterGrid(points,500);
 assert.ok(large.sigma*large.step>small.sigma*small.step);
 const single=rasterGrid(points.slice(0,1),25,400000);
 assert.ok(single.step>=400000/1200);
 const overview=rasterGrid(points.slice(0,1),25,400000,true);
 assert.ok(overview.sigma>single.sigma);
 assert.ok(overview.width<1250&&overview.height<1250);
});
