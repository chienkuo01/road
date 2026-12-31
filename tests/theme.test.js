"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const source=fs.readFileSync(path.join(__dirname,"../static/js/theme.js"),"utf8");

function loadTheme(saved,blocked=false){
 const events={},root={dataset:{}},button={
  setAttribute(k,v){this[k]=v},addEventListener(k,f){events[k]=f}
 };
 const storage={
  getItem(){if(blocked)throw Error("storage disabled");return saved},
  setItem(key,value){if(blocked)throw Error("storage disabled");saved=value}
 };
 const listen=(type,fn)=>{events[type]=fn};
 const changes=[];
 const theme=vm.runInNewContext(source+"\nroadTheme",{
  Event:class{constructor(type){this.type=type}},
  localStorage:storage,
  document:{documentElement:root,addEventListener:listen,getElementById:()=>button},
  window:{addEventListener:listen,dispatchEvent:e=>changes.push(e.type)},
  getComputedStyle:()=>({getPropertyValue:name=>root.dataset.theme+name})
 });
 events.DOMContentLoaded();
 return {root,events,button,theme,changes,saved:()=>saved};
}

test("RoadInsight starts light and restores the chosen theme before drawing maps",()=>{
 const page=loadTheme();
 assert.equal(page.root.dataset.theme,"light");
 assert.equal(page.button["aria-label"],"切換深色模式");
 const initial=page.theme.colors;
 const lightStyles=page.theme.streetStyles();
 page.events.click();
 assert.equal(page.saved(),"dark");
 assert.equal(page.button["aria-label"],"切換淺色模式");
 assert.notEqual(page.theme.colors.bands[0],initial.bands[0]);
 assert.notDeepEqual(page.theme.streetStyles(),lightStyles);
 assert.equal(loadTheme(page.saved()).root.dataset.theme,"dark");
 page.events.click();
 assert.equal(page.saved(),"light");
 assert.deepEqual(page.theme.colors,initial);
});

test("theme switches remain usable without browser storage",()=>{
 const page=loadTheme(null,true);
 page.events.click();
 assert.equal(page.root.dataset.theme,"dark");
 page.events.click();
 assert.equal(page.root.dataset.theme,"light");
});

test("only theme changes in another tab repaint the maps",()=>{
 const page=loadTheme("light");
 page.changes.length=0;
 page.events.storage({key:"unrelated",newValue:"dark"});
 page.events.storage({key:"roadinsight.theme",newValue:"dark"});
 page.events.storage({key:"roadinsight.theme",newValue:"dark"});
 assert.deepEqual(page.changes,["roadinsight:theme"]);
 assert.equal(page.root.dataset.theme,"dark");
});

function luminance(hex){
 const channels=hex.match(/\w\w/g).map(pair=>parseInt(pair,16)/255)
  .map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
 return .2126*channels[0]+.7152*channels[1]+.0722*channels[2];
}

test("map labels, key text and controls stay legible in both palettes",()=>{
 const css=fs.readFileSync(path.join(__dirname,"../static/css/style.css"),"utf8");
 for(const mode of ["light","dark"]){
  const block=css.split(mode==="light"?":root{":":root[data-theme=dark]{")[1].split("}")[0];
  const colors=Object.fromEntries([...block.matchAll(/--([\w-]+):(#\w{6})/g)].map(([,name,hex])=>[name,luminance(hex)]));
  const check=(a,b)=>{
   const ratio=(colors[a]+.05)/(colors[b]+.05);
   assert.ok(Math.max(ratio,1/ratio)>=4.5,mode+" "+a+" on "+b);
  };
  for(const bg of ["bg","paper","tint"]){
   for(const fg of ["ink","text","muted","accent","warning","alert"])check(fg,bg);
  }
  for(const fg of ["ink","accent"])check(fg,"control");
  for(const bg of ["accent","accent-hover"])check("on-accent",bg);
  for(const bg of ["nearby","estimated"]){
   assert.ok(1.05/(colors[bg]+.05)>=4.5,mode+" white count on "+bg);
  }
  for(const bg of ["water","land","reported","band-1","band-2"])check("ink",bg);
  for(const bg of ["band-3","band-4"])check("paper",bg);
  for(let n=1;n<4;n++){
   const step=colors["band-"+(n+1)]-colors["band-"+n];
   assert.ok(mode==="dark"?step>0:step<0,mode+" increasing accident counts");
  }
 }
});
