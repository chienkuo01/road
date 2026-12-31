"""Compare the same API requests on the old and new implementation (warm filesystem)."""
import argparse, importlib.util, json, statistics, time
from pathlib import Path

def load(path, db):
    spec=importlib.util.spec_from_file_location('bench_app',path)
    module=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.create_app(db).test_client()

CASES={
    "summary":("/api/summary",{}),
    "summary_A2":("/api/summary",{"category":"A2"}),
    "districts":("/api/districts",{"city":"臺中市"}),
    "districts_A1":("/api/districts",{"city":"臺中市","category":"A1"}),
    "points":("/api/points",dict(city="臺中市",district="西區",south=24.137,north=24.151,west=120.65,east=120.665,category="A2")),
    "points_A1":("/api/points",dict(city="臺中市",district="西區",south=24.10,north=24.19,west=120.62,east=120.71,category="A1")),
}
if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--app",type=Path,default=Path(__file__).resolve().parents[1]/"app.py")
    parser.add_argument("--db",type=Path,default=Path(__file__).resolve().parents[1]/"data/roadinsight.db")
    parser.add_argument("--runs",type=int,default=7)
    a=parser.parse_args()
    c=load(a.app,a.db)
    report={}
    for name,(url,params) in CASES.items():
        response=c.get(url,query_string=params)
        assert response.status_code==200,response.get_json()
        times=[]
        for i in range(a.runs):
            start=time.perf_counter(); r=c.get(url,query_string=params); times.append((time.perf_counter()-start)*1000)
            assert r.status_code==200
        report[name]={"median_ms":round(statistics.median(times),3),"total":response.get_json().get("total")}
    print(json.dumps(report,ensure_ascii=False,indent=2))
