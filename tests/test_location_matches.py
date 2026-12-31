from contextlib import closing
from datetime import datetime
from pathlib import Path
import sqlite3
import tempfile
import unittest

import monitoring
from app import create_app
from build_database import CREATE
from roadinsight.address_lookup import accident_address
from roadinsight.geography import audit_locations, district_at
from roadinsight.road_positions import route_position


class PositionTests(unittest.TestCase):
    def test_mileages_and_queue_lengths(self):
        pin = route_position("臺北市文山區國道3號 21公里800.0公尺處南向中線")
        self.assertEqual(district_at(pin["lon"],pin["lat"]), ("臺北市","文山區"))
        self.assertEqual(pin,route_position("國道３號","南下在21.8公里*已排除回堵5K*"))
        self.assertEqual(pin,route_position("國道3號","南下21K+800，事故"))
        self.assertNotEqual(pin,route_position("國道3號","北上在21公里2車事故"))
        self.assertNotEqual(route_position("國道3甲","3公里"),route_position("國道3號","3公里"))
        self.assertIsNone(route_position("國道1號","北上事故 回堵3公里"))
        self.assertIsNone(route_position("國道1號","北上*回堵3公里*事故"))
        self.assertIsNone(route_position("國道1號高架","北上在70.6公里"))
        self.assertIsNone(route_position("桃園市中壢區國道1號 54公里800.0公尺處北向五楊高架"))
        self.assertIsNone(route_position("國道3號","南下900公里"))
        self.assertIsNone(route_position("國道1號","新營入口、麻豆出口"))

    def test_distance_from_address_is_not_the_house(self):
        self.assertIsNone(accident_address("大溪路13號往南約200公尺","彰化縣","大村鄉"))
        self.assertEqual(accident_address("大溪路13號前0.0公尺","彰化縣","大村鄉"),("door","大溪路","13"))

    def test_recovered_coordinates_apply_before_viewport_and_category_filters(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp)/"sample.db"
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute(CREATE)
                conn.executemany("""INSERT INTO accidents
                  (accident_id,city,district,date,source_file,category,longitude,latitude,road_type,location)
                  VALUES(?,'臺北市','文山區','2026-11-01','test',?,?,?,?,?)""",[
                    ("resolved","A1",121.592161,24.9903,"國道","國道3號 21公里800.0公尺處"),
                    ("conflict","A2",121.592161,24.9903,"國道","國道3號 19公里800.0公尺處"),
                    ("missing","A2",None,None,"國道","國道3甲 5公里300.0公尺處"),
                    ("street","A2",121.51,25.04,"市區道路","甲甲路與乙乙路口"),
                    ("first","A2",121.59215,24.99025,"市區道路","乙乙路 / 甲甲路"),
                    ("second","A2",121.59225,24.99035,"市區道路","甲甲路與乙乙路口"),
                    ("single","A2",None,None,"市區道路","甲甲路5號"),
                    ("only","A2",121.59231,24.99033,"市區道路","甲甲路5號")])
                audit_locations(conn)
                audit_locations(conn)
                conn.execute("UPDATE accidents SET cause='逆向行駛' WHERE accident_id IN ('resolved','conflict','first')")
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM location_flags").fetchone()[0],5)
                self.assertEqual(conn.execute("SELECT latitude FROM accidents WHERE accident_id='resolved'").fetchone()[0],24.9903)
            client=create_app(db).test_client()
            scope = dict(city="臺北市", district="文山區")
            def points(south=24.9, north=25.1, category=""):
                return client.get("/api/points",query_string=dict(
                    **scope,south=south,north=north,west=121.5,east=121.7,category=category)).get_json()["points"]
            result = {p["accident_id"]:p for p in points()}
            self.assertEqual(set(result), {"resolved","missing","first","second","street","only"})
            self.assertEqual(result["street"]["method"],"intersection")
            self.assertEqual(points(24.992,24.993,"A1")[0]["accident_id"],"resolved")
            self.assertEqual(points(24.990,24.991,"A1"),[])
            self.assertEqual(client.get("/api/accidents/conflict").get_json()["accident"]["method"],"conflict")
            self.assertEqual(client.get("/api/districts",query_string=scope).get_json()["districts"]["文山區"],8)
            issues=client.get("/api/location-issues",query_string=scope).get_json()["items"]
            self.assertEqual(sum(p["map_lat"] is not None for p in issues),3)
            filtered = dict(scope,cause="逆向行駛")
            data=client.get("/api/causes/map",query_string={"cause":"逆向行駛"}).get_json()
            region=data["regions"]["臺北市"]
            self.assertEqual(region["districts"]["文山區"],3)
            self.assertEqual(region["issues"]["文山區"],2)
            issues=client.get("/api/location-issues",query_string=filtered).get_json()["items"]
            self.assertEqual({row["accident_id"] for row in issues},{"resolved","conflict"})
            pins=client.get("/api/points",query_string=dict(filtered,
                south=24.9,north=25.1,west=121.5,east=121.7)).get_json()["points"]
            self.assertEqual({p["accident_id"] for p in pins},{"resolved","first"})
            self.assertCountEqual(region["positions"],[[p["lat"],p["lon"],int(p["category"]=="A1")] for p in pins])

    def test_exit_estimates_do_not_affect_proximity(self):
        item = dict(city=monitoring.UNKNOWN, district="",kind="freeway",region="S",approx=True,
                    at=datetime.now(monitoring.TW),lat=25.12263,lon=121.73558,
                    road="中山高速公路-國道１號",description="南下新營入口(初報)2小客車追撞")
        wrong_area = dict(item,region="N")
        monitoring.resolve_route(wrong_area)
        self.assertNotIn("anchor", wrong_area)
        monitoring.resolve_route(item)
        self.assertEqual((item["city"],item["district"]),("臺南市","新營區"))
        self.assertEqual(item["anchor"]["level"],"interchange")
        self.assertEqual(item["lat"],25.12263)
        for output in (monitoring.detect([dict(item,uid=1)],item["at"]),
                       monitoring.analyze_period([dict(item,uid=1),dict(item,uid=2)])):
            self.assertEqual(output["nearby"],0)
            self.assertEqual(output["items"][0]["incidentType"],"追撞")
        blank = monitoring.display_item(dict(wrong_area,uid=3),set(),"%H:%M")
        self.assertEqual(blank["city"],"")
        self.assertIsNone(blank["anchor"])

    def test_only_reported_types_and_causes(self):
        summarize = monitoring.incident_summary
        self.assertEqual(summarize("因路面濕滑導致自撞護欄，翻車"),("自撞、翻覆","因路面濕滑"))
        self.assertEqual(summarize("疑似因爆胎造成翻覆")[1],"疑似因爆胎")
        self.assertEqual(summarize("內側2自小事故，回堵5K"),("2車事故",""))
        self.assertEqual(summarize("自小+2小貨事故"),("多車事故",""))
        self.assertEqual(summarize("小客車與機車事故"),("汽機車事故",""))
        for msg in ("注意避免追撞", "並非因爆胎導致事故", "不是追撞", "沒有2車事故", "已排除，交通事故", "民生路20號", ""):
            self.assertEqual(summarize(msg),("",""))
