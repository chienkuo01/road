"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const code=fs.readFileSync(path.join(__dirname,"../static/js/report-geocoding.js"),"utf8");
function mockMaps(geocode){
 const google={maps:{importLibrary:async name=>{
  assert.equal(name,"geocoding");
  return {Geocoder:class {constructor(){this.geocode=geocode}}};
 }}};
 return vm.runInNewContext(code+"\n({ReportGeocoder,reportAddress,matchReportAddress})",
  {google,URLSearchParams,setTimeout,clearTimeout});
}
const door={kind:"local",approx:true,city:"臺南市",district:"歸仁區",description:"民權北路186號 事故",
 mapAddress:{kind:"door",street:"民權北路",other:"186",label:"民權北路186號"}};
const cross={...door,mapAddress:{kind:"cross",street:"文化北街",other:"民權北路",label:"文化北街 × 民權北路"}};
const result={formatted_address:"717台南市歸仁區民權北路186號",types:["street_address"],
 geometry:{location:{lat:()=>22.97,lng:()=>120.28},location_type:"ROOFTOP"}};

test("Only the public address goes to Google, with a single in-flight request",async()=>{
 const calls=[];
 const {ReportGeocoder,reportAddress}=mockMaps(async request=>{calls.push(request);return {results:[result]}});
 const geocoder=new ReportGeocoder();
 const [first,second]=await Promise.all([geocoder.find(door),geocoder.find(door)]);
 assert.equal(first.level,"google_door");
 assert.equal(first,second);
 assert.equal(calls.length,1);
 assert.equal(calls[0].address,"臺南市歸仁區民權北路186號");
 assert.equal(calls[0].componentRestrictions.country,"TW");
 assert.equal(reportAddress(cross),"臺南市歸仁區文化北街 & 民權北路");
 for(const row of [{...door,approx:false},{...door,kind:"freeway"},{...door,city:"縣市待確認"}]){
  assert.equal(await geocoder.find(row),null);
 }
 assert.equal(calls.length,1);
});

test("Reject wrong districts, wrong doors, vague and ambiguous results",()=>{
 const {matchReportAddress:match}=mockMaps();
 for(const candidate of [
  {...result,partial_match:true},{...result,formatted_address:"台南市安南區民權北路186號"},
  {...result,formatted_address:"台南市歸仁區民權北路186號之1"},
  {...result,geometry:{...result.geometry,location_type:"APPROXIMATE"}},
  {...result,geometry:{...result.geometry,location:{lat:()=>0,lng:()=>0}}}
 ])assert.equal(match(door,[candidate]),null);
 assert.equal(match(door,[result,result]),null);
 const junction={...result,formatted_address:"台南市歸仁區民權北路 & 文化北街",types:["intersection"]};
 assert.equal(match(cross,[junction]).level,"google_cross");
 assert.equal(match(cross,[{...junction,types:["route"]}]),null);
 assert.equal(match(cross,[{...junction,formatted_address:"台南市歸仁區民權北路 & 中山路"}]),null);
});

test("Denied geocoding does not repeatedly query on each click",async()=>{
 let calls=0;
 const {ReportGeocoder}=mockMaps(async()=>{calls++;throw {code:"REQUEST_DENIED"}});
 const service=new ReportGeocoder();
 assert.equal(await service.find(door),null);
 assert.equal(await service.find(cross),null);
 assert.equal(calls,1);
 assert.match(service.warning,/未獲授權/);
});
