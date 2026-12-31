"use strict";

// Cut the selected district out of a single shade. Neighbouring polygons
// can overlap or leave gaps at the coast and at county boundaries.
function districtExterior(geometry){
 const parts=geometry.type==="Polygon"?[geometry.coordinates]:geometry.coordinates;
 const frame=[[40,-50],[179,-50],[179,75],[40,75],[40,-50]];
 const exterior=[frame,...parts.map(rings=>rings[0])];
 const holes=parts.flatMap(rings=>rings.slice(1).map(ring=>[ring]));
 return {type:"MultiPolygon",coordinates:[exterior,...holes]};
}

// A separate, non-interactive layer leaves the map's own features, heat
// raster and pins in place during theme changes and report playback.
function districtShade(map){
 let layer,current;
 return feature=>{
  const geometry=roadTheme.colors.dark?feature?.geometry:null;
  if(!geometry){
   layer?.setMap(null);
   return;
  }
  if(!layer){
   layer=new google.maps.Data();
   layer.setStyle({clickable:false,strokeWeight:0,strokeOpacity:0,
    fillColor:"#040811",fillOpacity:.68,zIndex:-1});
  }
  if(current!==geometry){
   layer.forEach(f=>layer.remove(f));
   layer.addGeoJson({type:"Feature",properties:{},geometry:districtExterior(geometry)});
   current=geometry;
  }
  layer.setMap(map);
 };
}

// These districts have their own map shortcuts. Their boundaries stay on the
// main map too, but should not shrink the rest of the county to fit the sea.
const outlyingDistricts={
 "金門縣":["烏坵鄉"],
 "連江縣":["東引鄉","莒光鄉"],
 "澎湖縣":["望安鄉","七美鄉"],
 "臺東縣":["蘭嶼鄉"]
};
// Keep both main islands of these townships, including Jibei in Baisha.
const twoIslandViews=new Set(["金門縣烏坵鄉","連江縣莒光鄉","澎湖縣白沙鄉","澎湖縣望安鄉"]);
const sortedParts=new WeakMap();
function landParts(layer){
 const rings=layer.getLatLngs();
 if(!Array.isArray(rings[0]?.[0]))return [rings];
 if(rings.length<=1)return rings;
 // Leaflet replaces this array when detailed boundaries arrive.
 if(!sortedParts.has(rings)){
  const ranked=rings.map(polygon=>{
   const ring=polygon[0];
   let area=0;
   for(let i=0,j=ring.length-1;i<ring.length;j=i++)area+=ring[j].lng*ring[i].lat-ring[i].lng*ring[j].lat;
   return {polygon,area:Math.abs(area)};
  });
  sortedParts.set(rings,ranked.sort((a,b)=>b.area-a.area).map(part=>part.polygon));
 }
 return sortedParts.get(rings);
}
function mainPolygon(layer){return landParts(layer)[0]}
// On a phone the width usually limits the county zoom. Keep the whole
// outline in view, with a small gutter on both sides.
function countyPadding(size,normal=14){
 if(size.x>560)return [normal,normal];
 const margin=Math.max(6,Math.round(size.x*.02));
 return [margin,margin];
}
function viewBounds(layer,city){
 // The national overview still uses the full extent.
 if(layer.getLayers){
  if(!city||city==="縣市待確認")return layer.getBounds();
  const bounds=L.latLngBounds([]);
  const remote=outlyingDistricts[city]||[];
  for(const district of layer.getLayers()){
   if(!remote.includes(district.feature.properties.name))bounds.extend(viewBounds(district));
  }
  return bounds.isValid()?bounds:layer.getBounds();
 }
 const parts=landParts(layer);
 if(parts.length===1)return layer.getBounds();
 const {city:county,name}=layer.feature.properties;
 const bounds=L.latLngBounds(parts[0][0]);
 if(twoIslandViews.has(county+name))bounds.extend(L.latLngBounds(parts[1][0]));
 return bounds;
}

function insideRing(point,ring){
 let inside=false;
 for(let i=0,j=ring.length-1;i<ring.length;j=i++){
  const a=ring[i],b=ring[j];
  if((a.lat>point.lat)!==(b.lat>point.lat)&&
     point.lng<a.lng+(b.lng-a.lng)*(point.lat-a.lat)/(b.lat-a.lat))inside=!inside;
 }
 return inside;
}

// Move only the text when neighbouring names collide. The polygon remains
// the tap target, and a displaced label must still belong to its own land.
const phoneLabelOffsets=[4,8,12,16,20].flatMap(d=>[[-d,0],[d,0],[0,-d],[0,d]]);
// Keep the same breathing room around Taiwan on all three phone maps.
function overviewMargin(size,fallback){
 return size.x<=560?Math.round(Math.min(size.x,size.y)*.06):fallback;
}
// A national count sits on the county's label centre. Try the space
// directly below or above the circle, then the wider parts of the county.
function reportLabelOffsets(half,narrow){
 const dy=narrow?24:28,dx=Math.ceil(half)+(narrow?16:18);
 return [[0,dy],[0,-dy],[-dx,0],[dx,0],
  ...[10,20,30].flatMap(x=>[[-x,dy],[x,dy],[-x,-dy],[x,-dy]]),
  [0,12],[0,-12]];
}
function labelFits(size,used,half,{x,y}){
 return x>=half&&x<=size.x-half&&y>=10&&y<=size.y-10&&
  !used.some(p=>Math.abs(p.x-x)<p.half+half&&Math.abs(p.y-y)<(p.gapY??18));
}
function labelObstacles(container,controls){
 const origin=container.getBoundingClientRect(),used=[];
 for(const control of controls){
  const box=control.getBoundingClientRect();
  if(!box.width||!box.height)continue;
  used.push({x:box.left-origin.left+box.width/2,y:box.top-origin.top+box.height/2,
   half:box.width/2+3,gapY:box.height/2+12});
 }
 return used;
}
// Small coastal cities may be entirely covered by their count. In that
// case only, put the name in free space and draw a short line to the pin.
function reportCallout(size,used,half,pin,onLand){
 const dx=Math.ceil(pin.half+half+10),dy=Math.ceil(pin.gapY+11);
 const side=pin.x<size.x/2?-1:1;
 const horizontal=[[side*dx,0],[-side*dx,0]],vertical=[[0,-dy],[0,dy]];
 const candidates=pin.y<size.y*.2?[...vertical,...horizontal]:[...horizontal,...vertical];
 // A pin such as Taipei's may sit one more label height inland.
 for(const [x,y] of [...candidates,...candidates.map(([x,y])=>[x+Math.sign(x)*14,y+Math.sign(y)*14])]){
  const label={x:pin.x+x,y:pin.y+y,half};
  if(!labelFits(size,used,half,label)||onLand(label))continue;
  used.push(label);
  return {label,end:[label.x-Math.sign(x)*half,label.y-Math.sign(y)*10]};
 }
 return null;
}
// On short landscape screens most of the island is covered by counts.
// Route names into the two empty margins, in the same north-to-south order.
function landscapeCallouts(size,pins,used){
 const result=new Map(),middle=size.x/2;
 const column=Math.min(middle-26,Math.round(size.y*.28)+46);
 const visible=[...pins.values()].filter(p=>p.x>=0&&p.x<=size.x&&p.y>=0&&p.y<=size.y);
 const side=pin=>{
  const row=visible.filter(other=>other!==pin&&Math.abs(other.y-pin.y)<16);
  if(row.length&&row.every(other=>other.x>pin.x))return -1;
  if(row.length&&row.every(other=>other.x<pin.x))return 1;
  return pin.x<middle?-1:1;
 };
 for(const dir of [-1,1]){
  const items=visible.filter(p=>side(p)===dir).sort((a,b)=>a.y-b.y);
  let top=11;
  for(const [i,pin] of items.entries()){
   const bottom=size.y-11-19*(items.length-i-1);
   const y=Math.max(top,Math.min(pin.y,bottom));
   const label={x:middle+dir*column,y,half:21};
   if(!labelFits(size,used,label.half,label))continue;
   used.push(label);
   result.set(pin,{label,end:[label.x-dir*label.half,y]});
   top=y+19;
  }
 }
 return result;
}
function regionLabelPosition(view,layer,used,half,offsets,containText=false){
 const size=view.getSize(),center=layer.labelCenter,origin=view.latLngToContainerPoint(center);
 const rings=mainPolygon(layer);
 const inside=point=>{
  const location=view.containerPointToLatLng(point);
  return insideRing(location,rings[0])&&!rings.slice(1).some(r=>insideRing(location,r));
 };
 // A county name can start on one fill and end on a different one along
 // a narrow coast. Try keeping both end characters on the same colour.
 const contained=point=>!containText||[3-half,half-3].every(dx=>inside(point.add([dx,0])));
 const fits=point=>labelFits(size,used,half,point);
 if(fits(origin)&&contained(origin)){
  used.push({x:origin.x,y:origin.y,half});
  return center;
 }
 offsets??=size.x<=560?phoneLabelOffsets:[];
 if(!offsets.length||origin.x<0||origin.x>size.x||origin.y<0||origin.y>size.y)return null;
 for(const [dx,dy] of offsets){
  const point=origin.add([dx,dy]);
  if(!fits(point)||!inside(point)||!contained(point))continue;
  used.push({x:point.x,y:point.y,half});
  return view.containerPointToLatLng(point);
 }
 return null;
}
function regionCenter(layer,crs){
 const rings=mainPolygon(layer);
 const center=L.PolyUtil.polygonCenter(rings[0],crs);
 if(insideRing(center,rings[0])&&!rings.slice(1).some(r=>insideRing(center,r)))return center;
 // For a concave coast the centroid can be in a harbour. Choose the widest
 // continuous strip of land along a few horizontal cuts instead.
 const box=L.latLngBounds(rings[0]);
 let best=0,point=center;
 for(const t of [.5,.35,.65]){
  const lat=box.getSouth()+(box.getNorth()-box.getSouth())*t,xs=[];
  for(const ring of rings)for(let i=0,j=ring.length-1;i<ring.length;j=i++){
   const a=ring[i],b=ring[j];
   if((a.lat>lat)!==(b.lat>lat))xs.push(a.lng+(b.lng-a.lng)*(lat-a.lat)/(b.lat-a.lat));
  }
  xs.sort((a,b)=>a-b);
  for(let i=1;i<xs.length;i+=2){
   const width=xs[i]-xs[i-1];
   if(width>best){best=width;point=L.latLng(lat,(xs[i]+xs[i-1])/2)}
  }
 }
 return point;
}
