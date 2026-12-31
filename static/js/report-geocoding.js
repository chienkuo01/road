"use strict";

// Only send the parsed, public location, never the rest of a PBS report.
function reportAddress(item){
 const a=item.mapAddress;
 if(item.kind!=="local"||!item.approx||!a||!item.city||item.city==="縣市待確認")return "";
 const place=a.kind==="cross"?a.street+" & "+a.other:a.kind==="door"?a.label:a.street;
 return item.city+(item.district||"")+place;
}

function matchReportAddress(item,results){
 const normalize=s=>String(s||"").normalize("NFKC").replaceAll("台","臺").replace(/\s/g,"")
  .replace(/([一二三四五六七八九十])段/g,(_,n)=>"〇一二三四五六七八九十".indexOf(n)+"段")
  .replace(/(\d+)號之(\d+)/g,"$1-$2號").replace(/(\d+)之(\d+)號/g,"$1-$2號");
 const a=item.mapAddress;
 const hits=[];
 for(const result of results){
  const geo=result.geometry,point=geo?.location;
  if(!point||result.partial_match)continue;
  const lat=point.lat(),lon=point.lng();
  if(!(lat>=20&&lat<=27&&lon>=117&&lon<=123))continue;
  const formatted=normalize(result.formatted_address);
  const types=result.types||[];
  const area=normalize(item.city+(item.district||""));
  if(!formatted.includes(area)||!formatted.includes(normalize(a.street)))continue;
  if(a.kind==="door"){
   if(!formatted.includes(normalize(a.label)))continue;
   if(!["ROOFTOP","RANGE_INTERPOLATED"].includes(geo.location_type))continue;
  }else if(a.kind==="cross"){
   if(!formatted.includes(normalize(a.other))||!types.includes("intersection"))continue;
  }else if(a.kind==="lane"){
   if(!types.includes("route")&&!types.includes("intersection"))continue;
  }else if(a.kind==="bridge"){
   if(!types.some(t=>["route","point_of_interest","bridge","establishment"].includes(t)))continue;
  }else continue;
  const label=a.kind==="lane"?a.street+"附近":a.label;
  hits.push({lat,lon,level:"google_"+a.kind,label});
 }
 return hits.length===1?hits[0]:null;
}

class ReportGeocoder {
 constructor(){
  this.inFlight=new Map();
  this.retryAfter=0;
 }
 get warning(){
  if(this.retryAfter===Infinity)return "Google 地址查詢未獲授權，目前使用本機定位。";
  return Date.now()<this.retryAfter?"Google 地址查詢已達用量限制，目前使用本機定位。":"";
 }
 async find(item){
  const address=reportAddress(item);
  if(!address||Date.now()<this.retryAfter)return null;
  if(this.inFlight.has(address))return this.inFlight.get(address);
  const pending=this.request(address,item).finally(()=>this.inFlight.delete(address));
  this.inFlight.set(address,pending);
  return pending;
 }
 async request(address,item){
  let timer;
  try{
   const search=async()=>{
    const {Geocoder}=await google.maps.importLibrary("geocoding");
    this.client??=new Geocoder();
    const {results}=await this.client.geocode({address,region:"TW",componentRestrictions:{country:"TW"}});
    return matchReportAddress(item,results);
   };
   return await Promise.race([search(),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),5500)})]);
  }catch(error){
   const code=String(error?.code||error);
   if(/REQUEST_DENIED|PERMISSION_DENIED|not authorized/i.test(code))this.retryAfter=Infinity;
   if(code.includes("OVER_QUERY_LIMIT"))this.retryAfter=Date.now()+60000;
   return null;
  }finally{clearTimeout(timer)}
 }
}
