"""Build multiple levels of detail from the NLSC TOWN_MOI_1140318 shapefile ZIP.
Optional build tools: pip install pyshp shapely. Runtime does not require them.
Usage: python tools/build_boundaries.py <downloaded official ZIP>
"""
import gzip, io, json, sys, zipfile
from pathlib import Path
from collections import defaultdict
import shapefile
import shapely as sp
from shapely.geometry import shape, mapping, box, MultiPolygon
from shapely.ops import unary_union
import numpy as np

ROOT=Path(__file__).resolve().parents[1]/"static/data"
BBOX=box(117.8,21.5,122.5,26.6)

def polys(g):
    if g.geom_type=="Polygon":return [g]
    if g.geom_type in ("MultiPolygon","GeometryCollection"):
        return [p for c in g.geoms for p in polys(c)]
    return []
def polygonal(g):
    return MultiPolygon(polys(sp.make_valid(g)))
def feat(g,props):
    # 1e-6 degrees is about 11cm; preserves much more than display accuracy.
    g=sp.set_precision(g, 1e-6, mode="valid_output")
    return {"type":"Feature","properties":props,"geometry":mapping(g)}
def save(p,fs):
    p.parent.mkdir(parents=True,exist_ok=True)
    raw=json.dumps({"type":"FeatureCollection","features":fs},ensure_ascii=False,separators=(",",":")).encode("utf-8")
    p.write_bytes(raw)
    p.with_suffix(".geojson.gz").write_bytes(gzip.compress(raw,compresslevel=6,mtime=0))
def read(path):
    with zipfile.ZipFile(path) as z:
        stem="TOWN_MOI_1140318"
        r=shapefile.Reader(**{e:io.BytesIO(z.read(stem+"."+e)) for e in ("shp","dbf","shx")},encoding="utf-8")
        for row in r.iterShapeRecords():
            a=row.record.as_dict()
            g=polygonal(shape(row.shape.__geo_interface__).intersection(BBOX))
            if not g.is_empty:
                yield g,{"city":a["COUNTYNAME"],"name":a["TOWNNAME"],"code":a["TOWNCODE"]}

def build(path):
    pairs=list(read(path))
    assert len(pairs)==368
    geometries=np.array([g for g,_ in pairs],dtype=object)
    valid=sp.coverage_is_valid(geometries)
    print("Coverage valid",valid,"original vertices",sum(sp.get_num_coordinates(geometries)),flush=True)
    def simplify(geoms,tol):
        if valid:
            return sp.coverage_simplify(geoms,tol)
        # Topology-preserving simplification of each feature; no invented smoothing.
        return sp.simplify(geoms,tol,preserve_topology=True)
    bycity=defaultdict(list)
    for i,(_,prop) in enumerate(pairs):bycity[prop["city"]].append(i)
    # Shared boundaries are dissolved BEFORE the national simplification.
    county_geoms=np.array([unary_union([geometries[i] for i in idx]) for idx in bycity.values()],dtype=object)
    co_valid=sp.coverage_is_valid(county_geoms)
    print("County coverage valid",co_valid,flush=True)
    overview=sp.coverage_simplify(county_geoms,0.0007) if co_valid else sp.simplify(county_geoms,0.00035,preserve_topology=True)
    save(ROOT/"taiwan-counties.geojson",[feat(g,{"name":c}) for c,g in zip(bycity,overview)])
    print("Overview vertices",sum(sp.get_num_coordinates(overview)),flush=True)
    for dirname,tol in (("districts",0.00018),("districts-detail",0.000035)):
        gs=simplify(geometries,tol)
        print(dirname,"vertices",sum(sp.get_num_coordinates(gs)),flush=True)
        for city,idx in bycity.items():
            save(ROOT/dirname/(city+".geojson"),[feat(gs[i],pairs[i][1]) for i in idx])
    (ROOT/"district-names.json").write_text(json.dumps({city:sorted(pairs[i][1]["name"] for i in idx) for city,idx in bycity.items()},ensure_ascii=False,separators=(",",":")),encoding="utf-8")
if __name__=="__main__":build(sys.argv[1])
