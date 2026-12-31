"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const path=require("node:path");
const script=fs.readFileSync(path.join(__dirname,"../static/js/report-replay.js"),"utf8");
const {reportTimeline,reportsAt,scopedReports,reportDetector}=vm.runInNewContext(script+"\n({reportTimeline,reportsAt,scopedReports,reportDetector})");
test("the live indicator follows detection availability, not alert severity",()=>{
 const sequence=["loading","ok","watch","alert","stale","ok"];
 assert.deepEqual(sequence.map(kind=>reportDetector(kind,false).status),
   ["checking","running","running","running","paused","running"]);
 assert.equal(reportDetector("stale",false).label,"已暫停");
 assert.equal(reportDetector("alert",false).label,"偵測中");
});
test("historical results and playback never claim live detection is running",()=>{
 for(const kind of ["loading","ok","watch","alert","stale"]){
  assert.equal(reportDetector(kind,true).status,"history");
 }
});
test("unlocated reports remain readable without a fictitious county alert",()=>{
 const events=Array.from({length:6},()=>({time:"10:00",city:"",hourCount:6,related:[],incidentType:"追撞"}));
 const frame=reportsAt({events,frames:["10:00"]},0);
 assert.equal(frame.items.length,6);
 assert.equal(frame.items[0].incidentType,"追撞");
 assert.equal(frame.peak,0);
 assert.equal(frame.alertCities.length,0);
});
test("changing replay speed keeps one timer, preserves position, and respects pause",()=>{
 const active=new Map();
 let next=0,frame=0;
 const {replayTimer,reportSpeeds}=vm.runInNewContext(script+"\n({replayTimer,reportSpeeds})",{
  setInterval(fn,delay){active.set(++next,{fn,delay});return next},
  clearInterval(id){active.delete(id)}
 });
 const timer=replayTimer(()=>frame++);
 assert.deepEqual([...reportSpeeds],[1,2,4,8,16]);
 timer.start();
 for(const speed of reportSpeeds){
  timer.setSpeed(speed);
  assert.equal(active.size,1);
  const tick=active.get(next);
  assert.equal(tick.delay,850/speed);
  tick.fn();
 }
 assert.equal(frame,5);
 timer.pause();
 timer.setSpeed(4);
 assert.equal(active.size,0);
 assert.equal(timer.running,false);
 timer.start();
 assert.equal(active.get(next).delay,850/4);
 active.get(next).fn();
 assert.equal(frame,6);
 timer.pause();
 assert.equal(active.size,0);
});
const start="2026-12-31T23:57:00+08:00",next="2027-01-01T00:01:00+08:00",end="2027-01-01T00:02:00+08:00";
const first={time:start,city:"臺北市",hourCount:1,related:[{time:end}],nearbyFrom:next};
const second={time:next,city:"臺北市",hourCount:2,related:[],nearbyFrom:next};
const other={time:next,city:"新竹市",hourCount:1,related:[]};
const data={items:[other,second,first],coverage:{missing:1},byRoad:{local:{items:[other,second]},freeway:{items:[first]}}};

test("replay follows the supplied query across midnight, without leaking updates or future alerts",()=>{
 const replay=reportTimeline(data,"","");
 assert.deepEqual([...replay.frames],[start,next,end]);
 const early=reportsAt(replay,0),middle=reportsAt(replay,1),final=reportsAt(replay,2);
 assert.equal(early.items.length,1);
 assert.equal(early.items[0].nearby,false);
 assert.equal(early.items[0].related.length,0);
 assert.equal(early.peak,1);
 assert.equal(middle.items.length,3);
 assert.equal(middle.items.filter(item=>item.nearby).length,2);
 assert.equal(middle.peak,2);
 assert.equal(final.items[2].related.length,1);
 assert.equal(final.coverage,data.coverage);
 assert.equal(reportsAt(replay,0).items[0].related.length,0);
 assert.equal(first.related.length,1);
});
test("city and road selections apply to playback, including an empty selection",()=>{
 assert.deepEqual([...reportTimeline(data,"臺北市","local").frames],[next]);
 assert.deepEqual([...reportTimeline(data,"臺北市","freeway").frames],[start,end]);
 assert.equal(reportTimeline(data,"新竹市","freeway").frames.length,0);
 assert.equal(reportTimeline({items:[]},"","").frames.length,0);
});
test("district playback excludes other cities, unassigned events and cross-district alerts",()=>{
 const local={...first,city:"臺中市",district:"北區",districtHourCount:1,hourCount:5,nearby:true};
 const elsewhere={...second,city:"臺南市",district:"北區"};
 const cross={...second,city:"臺中市",district:"西區"};
 const missing={...second,city:"臺中市",district:""};
 const source={items:[elsewhere,cross,missing,local],byRoad:{local:{items:[elsewhere,local]},freeway:{items:[cross]}}};
 const replay=reportTimeline(source,"臺中市","local","北區");
 assert.deepEqual([...replay.frames],[start,end]);
 assert.equal(reportsAt(replay,1).peak,1);
 assert.equal(reportsAt(replay,1).items[0].nearby,false);
 assert.equal(reportsAt(replay,1).items[0].related.length,1);
 assert.equal(reportTimeline(source,"臺中市","freeway","北區").frames.length,0);
 assert.equal(reportTimeline(source,"臺中市","","北區").events.length,1);
 assert.equal(reportTimeline(source,"臺中市","","").events.length,3);
 assert.equal(reportTimeline(source,"","","").events.length,4);
 assert.equal(local.nearby,true);
 assert.equal(local.hourCount,5);
});
test("a district pair first appears at its own time, not the time of a nearby cross-border report",()=>{
 const a={...first,district:"南港區",districtHourCount:1,districtNearbyFrom:end};
 const b={...second,time:end,district:"南港區",districtHourCount:2,districtNearbyFrom:end};
 const replay=reportTimeline({items:[b,a]},"臺北市","","南港區");
 assert.equal(reportsAt(replay,0).items[0].nearby,false);
 assert.ok(reportsAt(replay,1).items.every(r=>r.nearby));
 assert.equal(reportsAt(replay,1).peak,2);
 const live=scopedReports({items:[{...a,districtNearbyFrom:null,districtNearby:true}]},"臺北市","南港區");
 assert.equal(live[0].nearby,true);
});
test("district replay skips an unassigned follow-up even when the county merges it",()=>{
 const event={...first,district:"南港區",districtHourCount:1};
 const source={items:[event],districtItems:[{...event,related:[]}]};
 assert.deepEqual([...reportTimeline(source,"臺北市","").frames],[start,end]);
 assert.deepEqual([...reportTimeline(source,"臺北市","","南港區").frames],[start]);
});
