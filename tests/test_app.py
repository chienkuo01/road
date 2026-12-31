import sqlite3
import re
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from app import create_app
from roadinsight.geography import CITY_NAMES, audit_locations

class ApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "test.db"
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("CREATE TABLE accidents (city TEXT, district TEXT, date TEXT, time TEXT, location TEXT, latitude REAL, longitude REAL, injured INTEGER)")
            conn.executemany("INSERT INTO accidents VALUES (?,?,?,?,?,?,?,?)", [
                ("台中市","西區","2026-11-01","08:00","測試位置",24.1,120.7,2),
                ("臺中市","南屯區","2026-11-02","09:00","測試位置2",24.2,120.8,1),
                ("新北市","板橋區","2026-11-03","10:00","測試位置3",25.0,121.45,1)])
        self.client = create_app(self.db).test_client()
    def tearDown(self):
        self.tmp.cleanup()
    def test_road_logo_and_favicon(self):
        html = self.client.get("/").get_data(as_text=True)
        self.assertIn("<title>Road</title>", html)
        icon = "/static/brand/road.svg"
        self.assertEqual(html.count(icon), 2)
        with self.client.get(icon) as response:
            self.assertEqual(response.mimetype, "image/svg+xml")
    def test_open_server_picks_up_new_page_without_debug_mode(self):
        from jinja2 import DictLoader
        app = self.client.application
        templates = {"index.html": "old page"}
        app.jinja_loader = DictLoader(templates)
        first = self.client.get("/")
        self.assertTrue(first.cache_control.no_store)
        self.assertEqual(first.get_data(as_text=True), "old page")
        templates["index.html"] = "new detector"
        self.assertEqual(self.client.get("/").get_data(as_text=True), "new detector")
    def test_map_city_menus_follow_the_same_order(self):
        html=self.client.get("/").get_data(as_text=True)
        expected=[("", "全台灣")]+[(name,name) for name in CITY_NAMES]
        for field in ("city-select","hotspot-city"):
            menu=re.search(r'<select[^>]+id="'+field+r'"[^>]*>(.*?)</select>',html,re.S)
            self.assertEqual(re.findall(r'<option value="([^"]*)">([^<]+)</option>',menu[1]),expected)
    def test_map_menus_start_closed_and_target_unique_panels(self):
        html=self.client.get("/").get_data(as_text=True)
        menus=re.findall(r'<button\b[^>]*class="(?:filter|island)-toggle"[^>]*>',html)
        targets=[]
        for menu in menus:
            self.assertIn('aria-expanded="false"',menu)
            target=re.search(r'aria-controls="([^"]+)"',menu)[1]
            self.assertEqual(html.count(f'id="{target}"'),1)
            targets.append(target)
        self.assertCountEqual(targets,["map-filters","report-filters","islands","hotspot-islands","report-islands"])
        self.assertEqual(html.count('aria-label="回到台灣中心"'),3)
    def test_rank_toggle_targets_both_rankings_and_district_defaults_are_consistent(self):
        html=self.client.get("/").get_data(as_text=True)
        toggle=re.search(r'<button[^>]+id="rank-toggle"[^>]*>',html)[0]
        self.assertIn('aria-expanded="true"',toggle)
        panels=re.search(r'aria-controls="([^"]+)"',toggle)[1].split()
        self.assertCountEqual(panels,["distribution-panel","hotspot-panel"])
        for panel in panels:
            self.assertEqual(html.count(f'id="{panel}"'),1)
        for field in ("district-select","hotspot-district","report-district"):
            self.assertRegex(html,r'<select[^>]+id="'+field+r'"[^>]*>\s*<option value="">全部行政區</option>')
    def test_report_list_has_an_independent_toggle_outside_the_filters(self):
        html=self.client.get("/").get_data(as_text=True)
        toggle=re.search(r'<button[^>]+id="report-list-toggle"[^>]*>',html)[0]
        self.assertIn('aria-expanded="true"',toggle)
        self.assertIn('aria-controls="report-list-panel"',toggle)
        self.assertEqual(html.count('id="report-list-panel"'),1)
        panel=html.split('id="report-list-panel"',1)[1].split('</section>',1)[0]
        self.assertIn('id="live-list"',panel)
        self.assertNotIn('id="live-map"',panel)
    def test_summary(self):
        d = self.client.get("/api/summary").get_json()
        self.assertTrue(d["ok"])
        self.assertEqual(d["total"],3)
        self.assertEqual(d["cities"]["臺中市"],2)
        self.assertEqual(d["injuries"],4)
        self.assertEqual(d["unrecognized"],0)
    def test_causes_by_address_and_category(self):
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("ALTER TABLE accidents ADD COLUMN cause TEXT")
            conn.execute("ALTER TABLE accidents ADD COLUMN category TEXT")
            conn.execute("UPDATE accidents SET category='A2',cause='起步時未注意安全'")
            conn.executemany("INSERT INTO accidents (city,district,category,cause) VALUES (?,?,?,?)", [
                ("臺中市","西區","A1"," 未保持行車安全距離 "),
                ("台中市","西區","A2","未保持行車安全距離"),
                ("臺中市","西區","A2","尚未發現肇事因素"),
                ("臺中市","西區","A2","肇事逃逸未查獲,無法查明肇因"),
                ("臺中市","西區","A2","相關跡證不足,經分析後無法釐清肇事原因"),
                ("臺中市","西區","A2","  "),
                ("臺中市","西區","A1",None),
            ])
        def causes(**params):
            d = self.client.get("/api/causes",query_string=params).get_json()
            self.assertTrue(d["ok"])
            self.assertEqual(d["total"],sum(i["count"] for i in d["items"])+d["unspecified"])
            return d
        self.assertEqual(causes()["total"],10)
        self.assertEqual(causes(city="台中市")["total"],9)
        area = dict(city="臺中市",district="西區")
        result = causes(**area)
        self.assertEqual(result["unspecified"],5)
        self.assertEqual(result["items"],[dict(name="未保持行車安全距離",count=2),
                                          dict(name="起步時未注意安全",count=1)])
        self.assertEqual(causes(**area,category="A1")["items"],[dict(name="未保持行車安全距離",count=1)])
        self.assertEqual(causes(**area,category="A2")["total"],6)
        self.assertEqual(causes(city="臺北市")["total"],0)
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("INSERT INTO accidents (city,district,category,cause) VALUES ('臺中市','西區','A2','逆向行駛')")
        self.assertEqual(causes(**area)["total"],9)
    def test_causes_invalid_filters_and_missing_field(self):
        for args in (dict(city="台中"),dict(district="西區"),dict(city="臺中市",district="板橋區"),dict(category="A3")):
            self.assertEqual(self.client.get("/api/causes",query_string=args).status_code,400)
        self.assertIn("主要肇因",self.client.get("/api/causes").get_json()["error"])
    def test_cause_map_and_street_view_match_the_same_exact_cause(self):
        cause="未保持行車安全距離"
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("ALTER TABLE accidents ADD COLUMN cause TEXT")
            conn.execute("ALTER TABLE accidents ADD COLUMN category TEXT")
            conn.execute("UPDATE accidents SET category='A2',cause=?",(" "+cause+" ",))
            conn.executemany("INSERT INTO accidents (city,district,category,cause,latitude,longitude) VALUES (?,?,?,?,?,?)", [
                ("臺中市","西區","A1",cause,24.14,120.69),
                ("臺中市","西區","A2","未保持行車安全間隔",24.15,120.67),
                ("臺中市","西區","A2",cause,None,None),
            ])
        def overview(**params):
            return self.client.get("/api/causes/map",query_string=dict(cause=cause,**params)).get_json()
        def points(**params):
            return self.client.get("/api/points",query_string=dict(
                city="臺中市",district="西區",south=20,north=27,west=117,east=123,**params)).get_json()
        data=overview()
        self.assertEqual(data["total"],5)
        self.assertEqual(data["cities"]["臺中市"],4)
        region=data["regions"]["臺中市"]
        self.assertEqual(region["districts"]["西區"],3)
        self.assertEqual(len(region["positions"]),3)
        self.assertEqual(overview(category="A1")["regions"]["臺中市"]["positions"],[[24.14,120.69,1]])
        self.assertEqual(overview(category="A2")["total"],4)
        self.assertEqual(points(cause=cause)["total"],2)
        self.assertEqual(points(cause=cause,category="A1")["points"][0]["lat"],24.14)
        self.assertEqual(points(cause="未保持行車安全")["total"],0)
        self.assertEqual(points(cause="' OR 1=1 --")["total"],0)
        self.assertEqual(points()["total"],3)
        for params in ({},{"cause":cause,"category":"A3"}):
            self.assertEqual(self.client.get("/api/causes/map",query_string=params).status_code,400)
    def test_points(self):
        r=self.client.get("/api/points?south=24&north=24.5&west=120&east=121&city=臺中市")
        self.assertEqual(r.status_code,200)
        self.assertEqual(r.get_json()["total"],2)
        self.assertEqual(len(r.get_json()["points"]),2)
    def test_districts(self):
        r=self.client.get("/api/districts?city=臺中市")
        self.assertEqual(r.status_code,200)
        d=r.get_json()
        self.assertEqual(d["districts"]["西區"],1)
        self.assertEqual(d["districts"]["南屯區"],1)
        self.assertEqual(d["unrecognized"],0)
        self.assertEqual(len(d["districts"]),29)
    def test_district_points(self):
        r=self.client.get("/api/points?south=24&north=24.5&west=120&east=121&city=臺中市&district=西區")
        self.assertEqual(r.get_json()["total"],1)
        self.assertEqual(r.get_json()["points"][0]["district"],"西區")
        self.assertEqual(self.client.get("/api/points?south=24&north=24.5&west=120&east=121&city=臺中市&district=板橋區").status_code,400)
    def test_map_excludes_out_of_district_positions_but_keeps_audit_and_counts(self):
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("ALTER TABLE accidents ADD COLUMN accident_id TEXT")
            conn.execute("ALTER TABLE accidents ADD COLUMN category TEXT")
            conn.execute("ALTER TABLE accidents ADD COLUMN road_type TEXT")
            conn.execute("DELETE FROM accidents")
            conn.executemany("""INSERT INTO accidents
                (accident_id,city,district,category,longitude,latitude,location,road_type)
                VALUES (?,?,?,?,?,?,?,?)""",[
                ("in","苗栗縣","苗栗市","A1",120.826731,24.564129,"建功街","市區道路"),
                ("across","苗栗縣","苗栗市","A2",120.825746,24.528163,"國道1號","國道"),
                ("outside","苗栗縣","苗栗市","A2",121,21,"界線外","其他"),
                ("missing","苗栗縣","苗栗市","A2",None,None,"缺座標","其他"),
                ("s1","桃園市","中壢區","A2",121.216,24.956,"共用一","國道"),
                ("s2","桃園市","中壢區","A2",121.216,24.956,"共用二","國道"),
                ("other","桃園市","中壢區","A1",121.504833,25.043033,"跨縣市","其他")])
            audit_locations(conn)
        area=dict(city="苗栗縣",district="苗栗市")
        def points(**filters):
            return self.client.get("/api/points",query_string=dict(
                south=20,north=27,west=117,east=123,**filters)).get_json()
        self.assertEqual(points(**area)["total"],1)
        self.assertEqual(points(**area,category="A2")["points"],[])
        self.assertEqual(points(city="桃園市",district="中壢區")["total"],2)
        self.assertEqual({p["accident_id"] for p in points()["points"]},{"in","s1","s2"})
        stats=self.client.get("/api/districts",query_string=area).get_json()
        self.assertEqual(stats["districts"]["苗栗市"],4)
        self.assertEqual(stats["issues"]["苗栗市"],3)
        issues=self.client.get("/api/location-issues",query_string=area).get_json()
        self.assertEqual({p["accident_id"] for p in issues["items"]},{"across","outside","missing"})
        self.assertEqual(self.client.get("/api/accidents/across").get_json()["accident"]["actual_area"],"苗栗縣公館鄉")
    def test_missing_db(self):
        r=create_app(self.db.parent/"missing.db").test_client().get("/api/summary")
        self.assertEqual(r.status_code,503)
    def test_home(self):
        self.assertEqual(self.client.get("/").status_code,200)
if __name__=="__main__":
    unittest.main()
