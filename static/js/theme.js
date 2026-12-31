"use strict";

// Set the theme before the first paint. Map canvases use the same swatches as CSS.
const roadTheme=(()=>{
 const key="roadinsight.theme",root=document.documentElement;
 let button,colors;
 function describe(){
  const action=root.dataset.theme==="dark"?"切換淺色模式":"切換深色模式";
  button.title=action;
  button.setAttribute("aria-label",action);
 }
 function apply(value){
  const theme=value==="dark"?"dark":"light";
  if(root.dataset.theme===theme)return;
  root.dataset.theme=theme;
  colors=null;
  if(button)describe();
  window.dispatchEvent(new Event("roadinsight:theme"));
 }
 let saved;
 try{saved=localStorage.getItem(key)}catch{/* Storage may be disabled. */}
 apply(saved);
 document.addEventListener("DOMContentLoaded",()=>{
  button=document.getElementById("theme-toggle");
  describe();
  button.addEventListener("click",()=>{
   apply(root.dataset.theme==="dark"?"light":"dark");
   try{localStorage.setItem(key,root.dataset.theme)}catch{/* Keep the in-page choice. */}
  });
 });
 window.addEventListener("storage",event=>{
  if(event.key===key)apply(event.newValue);
 });
 return {
  get colors(){
   if(!colors){
    const style=getComputedStyle(root);
    const read=name=>style.getPropertyValue("--"+name).trim();
    colors={
     dark:root.dataset.theme==="dark",
     bands:[1,2,3,4].map(i=>read("band-"+i)),land:read("land"),line:read("land-line"),
     edge:read("map-edge"),focus:read("map-focus"),hover:read("land-hover"),
     reported:read("reported"),ink:read("ink"),accent:read("accent"),warning:read("warning")
    };
   }
   return colors;
  },
  streetStyles(hidePlaces=false){
   const styles=root.dataset.theme==="dark"?[
    {elementType:"geometry",stylers:[{color:"#364048"}]},
    {elementType:"labels.text.fill",stylers:[{color:"#e2e5e6"}]},
    {elementType:"labels.text.stroke",stylers:[{color:"#252d33"}]},
    {featureType:"poi.park",elementType:"geometry",stylers:[{color:"#344f44"}]},
    {featureType:"road",elementType:"geometry.fill",stylers:[{color:"#626f78"}]},
    {featureType:"road",elementType:"geometry.stroke",stylers:[{color:"#3a444c"}]},
    {featureType:"road.highway",elementType:"geometry.fill",stylers:[{color:"#967558"}]},
    {featureType:"water",elementType:"geometry",stylers:[{color:"#1a313f"}]}
   ]:[{stylers:[{saturation:-42}]}];
   if(hidePlaces)styles.push({featureType:"poi",stylers:[{visibility:"off"}]});
   return styles;
  }
 };
})();
