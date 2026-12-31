"use strict";

const reportSpeeds=[1,2,4,8,16];
// The light describes whether live detection is running, independently
// of how many incidents were found in the selected area.
function reportDetector(kind,historical){
 if(historical)return {status:"history",label:"非即時",description:"正在查看歷史通報，回到最新即可繼續即時偵測"};
 if(kind==="stale")return {status:"paused",label:"已暫停",description:"異常偵測已暫停"};
 if(["ok","watch","alert"].includes(kind))return {status:"running",label:"偵測中",description:"異常偵測運作中"};
 return {status:"checking",label:"確認中",description:"正在確認警廣資料"};
}

function replayTimer(advance){
 let handle=null,speed=1;
 function pause(){
  clearInterval(handle);
  handle=null;
 }
 function start(){
  pause();
  handle=setInterval(advance,850/speed);
 }
 return {
  start,pause,
  get running(){return handle!==null},
  setSpeed(value){
   if(!reportSpeeds.includes(value)||value===speed)return;
   speed=value;
   if(handle!==null)start();
  }
 };
}

// District names are only unique within a county. Keep the source intact so
// returning to the county restores cross-district pairs and county peaks.
function scopedReports(source,city,district=""){
 const items=district?(source.districtItems||source.items):source.items;
 if(!district)return city?items.filter(r=>r.city===city):items;
 return items.filter(r=>city&&r.city===city&&r.district===district).map(r=>({
  ...r,hourCount:r.districtHourCount,nearbyFrom:r.districtNearbyFrom,
  nearby:!!(r.districtNearby||r.districtNearbyFrom)
 }));
}

// Query timestamps include the full date and Taiwan offset, even across New Year.
function reportTimeline(data,city,road,district=""){
 const source=road?data.byRoad[road]:data;
 const events=scopedReports(source,city,district);
 const times=new Set();
 for(const item of events){
  times.add(item.time);
  for(const update of item.related)times.add(update.time);
 }
 return {events,frames:[...times].sort(),coverage:data.coverage};
}

function reportsAt(replay,index){
 const time=replay.frames[index],peaks={},items=[];
 for(const item of replay.events){
  if(item.time>time)continue;
  if(item.city)peaks[item.city]=Math.max(peaks[item.city]||0,item.hourCount);
  items.push({...item,nearby:!!item.nearbyFrom&&item.nearbyFrom<=time,
   related:item.related.filter(update=>update.time<=time)});
 }
 // Keep unassigned events in totals but never treat them as a single county.
 delete peaks["縣市待確認"];
 const alertCities=Object.keys(peaks).filter(city=>peaks[city]>=5);
 return {items,coverage:replay.coverage,peaks,peak:Math.max(0,...Object.values(peaks)),alertCities};
}
