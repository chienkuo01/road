"use strict";

function closeOnBackdrop(dialog){
 dialog.addEventListener("click",event=>{
  if(event.target!==dialog)return;
  const box=dialog.getBoundingClientRect();
  if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)dialog.close();
 });
}

// The mobile drawer overlays the map. Only desktop panels change its size.
const mobilePanels=window.matchMedia("(max-width:850px), (max-width:980px) and (max-height:500px)");
// Canvas and Leaflet icons use pixels. Match the mobile rem scale without
// changing projected locations, hit testing or the clustering distance.
function mapSymbolScale(){
 return mobilePanels.matches?Math.min(1,parseFloat(getComputedStyle(document.documentElement).fontSize)/14):1;
}
const rankToggle=document.getElementById("rank-toggle");
function wideMap(button=rankToggle){
 return mobilePanels.matches||button.getAttribute("aria-expanded")==="false";
}
for(const button of document.querySelectorAll(".panel-toggle")){
 const panels=button.getAttribute("aria-controls").split(" ").map(id=>document.getElementById(id));
 const drawer=document.createElement("dialog"),close=document.createElement("button");
 const label=button===rankToggle?"排行":"清單";
 let desktopExpanded=true;
 function setExpanded(expanded){
  button.setAttribute("aria-expanded",String(expanded));
  button.querySelector(".panel-action").textContent=expanded?"收起":"展開";
  button.setAttribute("aria-label",(expanded?"收起":"展開")+label);
 }
 drawer.className="map-drawer";
 drawer.setAttribute("aria-label",button===rankToggle?"事故排行":"通報清單");
 close.type="button";
 close.className="drawer-close";
 close.setAttribute("aria-label","關閉"+label);
 close.textContent="×";
 drawer.append(close);
 closeOnBackdrop(drawer);
 close.addEventListener("click",()=>drawer.close());
 drawer.addEventListener("close",()=>{
  if(mobilePanels.matches&&!drawer.open)setExpanded(false);
 });
 // The map may replace the selected row immediately. Dismiss before that
 // happens, leaving tabs, retry buttons and expandable report details alone.
 drawer.addEventListener("click",event=>{
  if(event.target.closest(".rank-row,#cause-ranking button,.hotspot-row,button.report-row"))drawer.close();
 },true);
 button.addEventListener("click",()=>{
  if(mobilePanels.matches){
   drawer.showModal();
   setExpanded(true);
  }else{
   desktopExpanded=!desktopExpanded;
   setExpanded(desktopExpanded);
  }
 });
 // Reuse the original list nodes, including their scroll position and handlers.
 function layout(){
  if(mobilePanels.matches){
   panels[0].before(drawer);
   drawer.append(...panels);
   button.setAttribute("aria-haspopup","dialog");
   setExpanded(false);
  }else{
   if(drawer.open)drawer.close();
   if(drawer.isConnected)drawer.replaceWith(...panels);
   button.removeAttribute("aria-haspopup");
   setExpanded(desktopExpanded);
  }
 }
 mobilePanels.addEventListener("change",layout);
 layout();
}

// The same fields stay mounted on both layouts, including unapplied edits.
function collapseFilters(name){
 const toggle=document.getElementById(name+"-toggle");
 if(toggle.getAttribute("aria-expanded")!=="true")return;
 const panel=document.getElementById(toggle.getAttribute("aria-controls"));
 const focused=panel.contains(document.activeElement);
 toggle.setAttribute("aria-expanded","false");
 if(focused)toggle.focus({preventScroll:true});
}

(()=>{
 const menus=new Map();
 for(const button of document.querySelectorAll(".filter-toggle, .island-toggle")){
  const panel=document.getElementById(button.getAttribute("aria-controls"));
  menus.set(button,panel);
  button.addEventListener("click",()=>{
   const open=button.getAttribute("aria-expanded")==="true";
   closeOutside(button);
   button.setAttribute("aria-expanded",String(!open));
   if(!open)panel.scrollTop=0;
  });
  if(panel.classList.contains("island-list"))panel.addEventListener("click",event=>{
   if(event.target.closest("button"))button.setAttribute("aria-expanded","false");
  });
 }
 function closeOutside(target){
  for(const [button,panel] of menus){
   if(button.getAttribute("aria-expanded")==="true"&&!button.contains(target)&&!panel.contains(target)){
    button.setAttribute("aria-expanded","false");
   }
  }
 }
 // Leaflet stops click propagation. Close before a tap or a drag reaches it.
 document.addEventListener("pointerdown",event=>closeOutside(event.target),true);
 document.addEventListener("focusin",event=>closeOutside(event.target));
 document.addEventListener("keydown",event=>{
  if(event.key!=="Escape"||document.querySelector("dialog[open]"))return;
  const button=document.querySelector('.island-toggle[aria-expanded="true"]')||
   document.querySelector('.filter-toggle[aria-expanded="true"]');
  if(!button)return;
  button.setAttribute("aria-expanded","false");
  button.focus({preventScroll:true});
  event.stopPropagation();
 },true);
 for(const button of document.querySelectorAll(".nav,.recenter,#report-home")){
  button.addEventListener("click",()=>closeOutside(button));
 }
})();
