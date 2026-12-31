import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path

from roadinsight.address_lookup import build_street_index, describe_address, lookup, consensus, near_door, resolve_reports
from monitoring import detect, TW


class ReportAddressTests(unittest.TestCase):
    def test_house_numbers_lanes_and_sections(self):
        def address(s):
            return describe_address(s,"臺南市","南區")
        self.assertEqual(address("台南市南區金華路二段９巷２號之５ 前"), ("door","金華路2段9巷","2-5"))
        self.assertEqual(address("金華路2段9巷2之5號"),("door","金華路2段9巷","2-5"))
        self.assertEqual(address("中華西街63巷巷口"),("lane","中華西街63巷",""))
        self.assertEqual(address("中社里林鳳營111-8號"),("door","林鳳營","111-8"))
        self.assertIsNone(address("中山路 車禍，機車倒地"))

    def test_intersections_match_both_orders(self):
        def address(s):
            return describe_address(s,"高雄市","新興區")
        self.assertEqual(address("新興區八德一路和民族二路  自小客與機車 事故"),
                         ("cross","八德一路","民族二路"))
        self.assertEqual(address("民族二路 / 高雄市新興區八德一路"),address("八德一路+民族二路"))
        self.assertEqual(address("民生一路和和平路"),("cross","和平路","民生一路"))
        self.assertEqual(address("中正二路 和平一路交叉路口"),("cross","中正二路","和平一路"))
        self.assertIsNone(address("民族二路往建國路 事故"))
        self.assertIsNone(consensus([(22.6,120.32),(22.8,120.31)]))

    def test_direction_is_not_the_cross_street(self):
        def parse(value):
            return describe_address(value,"臺中市","")
        self.assertEqual(parse("文心路 往台灣大道 過甘肅路 外側，2車事故"), ("cross","文心路","甘肅路"))
        self.assertEqual(parse("(16:35) 台灣大道 往火車站方向 過原子街 外側"), ("cross","原子街","臺灣大道"))
        self.assertEqual(parse("(排除，車流紓解中) 五權路 往林森路方向 民權路口"), ("cross","五權路","民權路"))
        self.assertEqual(parse("進德路 往忠孝路方向 樂業二路前 內側"), ("cross","樂業二路","進德路"))
        self.assertEqual(parse("於1222移至路側，目前後方車流紓解中*\n向上路 往文心路 大墩路前外側汽機車事故"),
                         ("cross","向上路","大墩路"))
        self.assertIsNone(parse("文心路 往台灣大道 2車事故"))
        self.assertIsNone(parse("文心路 往南屯路口"))

    def test_pbs_junction_uses_repeated_neighbourhood_and_sectioned_index(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"test.db"
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("CREATE TABLE accidents(accident_id,city,district,location,latitude,longitude,road_type)")
                db.execute("CREATE TABLE location_flags(accident_id)")
                db.execute("INSERT INTO accidents VALUES(1,'臺中市','西屯區',?,24.169575,120.656179,'市區道路')",
                           ("臺中市西屯區何仁里甘肅路一段 / 臺中市西屯區何仁里文心路三段",))
                build_street_index(db)
            row=dict(kind="local",city="臺中市",district="",road="",approx=True,lat=24.2,lon=120.52,
                     description="文心路  往台灣大道  過甘肅路  外側，2車事故，目前後方車流增加趨勢")
            resolve_reports([row],path,Path(temp)/"missing.db")
            self.assertEqual(row["district"],"西屯區")
            self.assertEqual(row["mapAddress"]["label"],"文心路 × 甘肅路")
            self.assertEqual(row["anchor"]["level"],"intersection")
            self.assertEqual(row["anchor"]["lat"],24.169575)
            self.assertTrue(row["approx"])
            self.assertEqual((row["lat"],row["lon"]),(24.2,120.52))

    def test_map_lookup_without_any_doorplates(self):
        now=datetime.now(TW)
        base=dict(at=now,city="新北市",district="三峽區",approx=True,lat=None,lon=None,
                  kind="local",road="新北市-三峽區")
        items=[dict(base,uid=1,description="*新北交大:已排除*有木里200號.汽車事故"),
               dict(base,uid=2,description="中山路和民權路 兩車碰撞"),
               dict(base,uid=3,description="中山路往民權路，車多"),
               dict(base,uid=4,description="中山路１段36號之3  自小客事故"),
               dict(base,uid=5,description="中山路36號",kind="freeway"),
               dict(base,uid=6,description="中山路36號",approx=False,lat=24.9,lon=121.4),
               dict(base,uid=7,description="北安橋北邊十字路口",city="臺南市",district="安南區",road="臺南市-安南區")]
        with tempfile.TemporaryDirectory() as temp:
            missing=Path(temp)/"missing.db"
            resolve_reports(items,missing,missing)
            self.assertFalse(missing.exists())
        rows={r["uid"]:r for r in detect(items,now)["items"]}
        self.assertEqual(rows[1]["mapAddress"],dict(kind="door",street="有木里",other="200",label="有木里200號"))
        self.assertEqual(rows[2]["mapAddress"]["label"],"中山路 × 民權路")
        self.assertEqual(rows[4]["mapAddress"]["label"],"中山路1段36-3號")
        self.assertEqual(rows[7]["mapAddress"]["label"],"北安橋附近")
        for uid in (3,5,6):
            self.assertNotIn("mapAddress",rows[uid])
        self.assertEqual(rows[1]["anchor"]["level"],"district")
        self.assertFalse(any(r["nearby"] for r in rows.values()))

    def test_verified_door_and_ambiguous_district(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE doors(city,street,district,number,lat,lon)")
            db.executemany("INSERT INTO doors VALUES('高雄市','公正路',?,?,?,?)",[
                ("前鎮區","96",22.605164,120.33086),("三民區","96",22.65,120.32),
                ("前鎮區","100",22.605564,120.33086),("前鎮區","104",25,121)])
            key=("door","公正路","96")
            self.assertEqual(lookup("高雄市","前鎮區",key,db,None)["level"],"door")
            self.assertIsNone(lookup("高雄市","",key,db,None))
            self.assertEqual(near_door(db,"高雄市","前鎮區","公正路","98"), (22.605364,120.33086))
            self.assertIsNone(near_door(db,"高雄市","前鎮區","公正路","102"))
            self.assertIsNone(lookup("高雄市","前鎮區",("door","公正路","104"),db,None))
