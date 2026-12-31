"use strict";

const reportSpeeds=[1,2,4,8,16];
const detectionStates={
 loading:["確認中","正在確認警廣資料"],
 syncing:["同步中","正在同步警廣資料"],
 collecting:["累積中","正在累積通報紀錄"],
 partial:["部分偵測","只有部分時段收錄完整"],
 ok:["偵測中","警廣資料擷取成功，三項偵測皆已啟用"],
 watch:["注意","通報已達注意門檻"],
 alert:["警示","通報已達警示門檻"],
 failed:["連線失敗","暫時無法更新警廣資料"],
 outdated:["需重啟","目前執行的 Road 尚未提供新版偵測資料"],
 displayError:["顯示異常","無法顯示通報資料"],
 history:["非即時","正在查看歷史通報，回到最新即可繼續即時偵測"]
};
function reportDetector(kind,historical){
 const status=historical?"history":kind;
 const [label,description]=detectionStates[status];
 return {status,label,description};
}

// Live windows depend on successful polls, regardless of when PBS last
// modified a report. Historical results cover the entire requested interval.
function reportAvailability(data,historical,liveError=false){
 const coverage=data.coverage;
 const stop=(kind,note)=>({kind,note,road:false,near:false,hour:false});
 if(historical){
  if(!coverage?.complete)return stop("history",coverage?.missing?
   "查詢時段缺少 "+coverage.missing+" 個收錄區段，暫停判定":"查詢時段缺少全台收錄紀錄，暫停判定");
  return {kind:"ok",note:"",road:true,near:true,hour:true};
 }
 if(liveError||data.failed)return stop("failed","警廣連線失敗，暫停判定並自動重試");
 if(data.ok && !hasReportWindows(data)){
  return stop("outdated","請重新啟動 Road 伺服器，再重新整理網頁以啟用新版偵測");
 }
 const ready=minutes=>!!data.windows?.[minutes]?.complete;
 const road=ready(20),near=ready(30),hour=ready(60);
 if(road&&near&&hour)return {kind:"ok",note:"",road,near,hour};
 if(!road&&!near&&!hour){
  if(data.pending)return stop("syncing","正在同步警廣資料");
  const c=data.windows?.[20];
  const progress=c?"已收錄 "+(c.successful-(c.legacy||0))+" / "+c.expected+" 段":"收錄不足";
  return stop("collecting","近 20 分鐘"+progress+"，收錄完整後啟用同向偵測");
 }
 const waiting=[!road&&"同向",!near&&"相鄰",!hour&&"區域件數"].filter(Boolean);
 return {kind:"partial",road,near,hour,note:waiting.join("、")+"資料累積中"};
}

function hasReportWindows(data){
 return [20,30,60].every(minutes=>data.windows?.[minutes]);
}

// Only count mutually adjacent events in the current selection. A chain of
// two short gaps can span more than a kilometre and must not trigger a triple.
function markReportSignals(items,available){
 const visible=new Map(items.map(item=>[item.uid,item]));
 return items.map(item=>{
  const peers=available.road&&item.corridorPeers?.filter(id=>visible.has(id));
  let corridorLevel=0;
  if(peers?.length){
   const ids=new Set(peers);
   const triple=peers.some(id=>visible.get(id).corridorPeers?.some(other=>ids.has(other)));
   corridorLevel=triple?3:2;
  }
  return {...item,corridorLevel,nearby:available.near&&!!item.nearby};
 });
}

function reportDecision(available,items,counts){
 const alerts=[],watches=[],roads=new Map();
 const levels={};
 function signal(key,kind,message){
  if(levels[key]!=="alert")levels[key]=kind;
  (kind==="alert"?alerts:watches).push(message);
 }
 if(available.road){
  for(const item of items){
   if(item.corridorLevel)roads.set(item.corridor,Math.max(roads.get(item.corridor)||0,item.corridorLevel));
  }
  for(const [road,level] of roads){
   signal("road",level>=3?"alert":"watch",road+(level>=3?" 20 分鐘內至少 3 組":" 20 分鐘內 2 組"));
  }
 }
 const nearby=available.near?items.filter(item=>item.nearby).length:0;
 if(nearby)signal("near","alert",nearby+" 組相鄰事件");
 if(available.hour){
  for(const [name,count] of Object.entries(counts)){
   if(count>=3)signal("hour",count>=5?"alert":"watch",name+" 60 分鐘內 "+count+" 組");
  }
 }
 const kind=alerts.length?"alert":watches.length?"watch":available.kind;
 return {kind,alerts,watches,nearby,levels};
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
