import hashlib
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import monitoring as m
import official_data as official


class MonitorTests(unittest.TestCase):
    def test_system_curl_reads_same_feed_and_propagates_transport_errors(self):
        with patch.object(m,"WINDOWS_CURL",Path(__file__)), \
             patch.object(m.subprocess,"CREATE_NO_WINDOW",0,create=True), \
             patch.object(m.subprocess,"run") as run:
            run.return_value.stdout=b'{"result":[{"modDttm":"2026-12-29 18:12:00","roadtype":"other"}]}'
            latest,items=m.read_feed()
            self.assertEqual((latest.isoformat(),items),("2026-12-29T18:12:00+08:00",[]))
            self.assertEqual(run.call_args.args[0][-1],m.FEED)
            run.side_effect=m.subprocess.TimeoutExpired("curl",27)
            with self.assertRaises(OSError):
                m.read_feed()

    def test_minute_checks_share_one_download_and_keep_ten_minute_history(self):
        start=datetime(2026,12,29,18,10,2,tzinfo=m.TW)
        with tempfile.TemporaryDirectory() as tmp, patch.object(m,"ARCHIVE",Path(tmp)/"reports.db"), \
             patch.object(m,"datetime",wraps=datetime) as clock, patch.object(m,"read_feed") as feed:
            clock.now.return_value=start
            monitor=m.Monitor()
            initial=monitor.current(cached=True)
            self.assertEqual((initial["ok"],initial["retryAfter"],feed.call_count),(False,0,0))
            def concurrent_download():
                concurrent=monitor.current()
                self.assertTrue(concurrent["pending"])
                self.assertEqual(concurrent["retryAfter"],3)
                return start,[]
            feed.side_effect=concurrent_download
            self.assertEqual(monitor.current()["retryAfter"],58)
            m.poll()
            self.assertEqual(feed.call_count,1)
            clock.now.return_value=start+timedelta(minutes=1)
            self.assertEqual(monitor.current(cached=True)["retryAfter"],0)
            feed.side_effect=OSError("interrupted")
            failed=monitor.current()
            self.assertTrue(failed["failed"] and failed["stale"])
            self.assertEqual(failed["latest"],start.isoformat())
            with closing(m.archive()) as db:
                self.assertTrue(m.coverage(db,start,clock.now())["complete"])
            clock.now.return_value=start+timedelta(minutes=2)
            feed.side_effect=None
            feed.return_value=clock.now(),[]
            result=monitor.current()
            self.assertFalse(result["pending"] or result["failed"] or result["stale"])
            self.assertEqual(feed.call_count,3)
            with closing(m.archive()) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM polling").fetchone()[0],1)

    def test_stale_feed_recovers_on_next_fresh_minute_without_restart(self):
        start=datetime(2026,12,31,0,13,2,tzinfo=m.TW)
        with tempfile.TemporaryDirectory() as tmp, patch.object(m,"ARCHIVE",Path(tmp)/"reports.db"), \
             patch.object(m,"datetime",wraps=datetime) as clock, patch.object(m,"read_feed") as feed:
            monitor=m.Monitor()
            for minutes in range(-60,0,10):
                clock.now.return_value=start+timedelta(minutes=minutes)
                feed.return_value=clock.now(),[]
                m.poll()
            clock.now.return_value=start
            feed.return_value=start-timedelta(minutes=21),[]
            old=monitor.current()
            self.assertTrue(old["coverage"]["complete"] and old["stale"])
            clock.now.return_value=start+timedelta(minutes=1)
            feed.return_value=clock.now(),[]
            fresh=monitor.current()
            self.assertTrue(fresh["coverage"]["complete"])
            self.assertFalse(fresh["stale"] or fresh["failed"] or fresh["pending"])

    def test_live_recomputes_alerts_when_events_arrive_and_expire(self):
        start=datetime(2026,12,29,18,12,2,tzinfo=m.TW)
        with tempfile.TemporaryDirectory() as tmp, patch.object(m,"ARCHIVE",Path(tmp)/"reports.db"), \
             patch.object(m,"datetime",wraps=datetime) as clock, patch.object(m,"read_feed") as feed:
            clock.now.return_value=start
            first_slot=int(start.timestamp())//600
            with closing(m.archive()) as db, db:
                db.executemany("INSERT INTO polling(slot,fetched,latest,nationwide) VALUES(?,?,?,1)",
                    [(i,start.isoformat(),start.isoformat()) for i in range(first_slot-6,first_slot)])
            events=[dict(uid=str(i),modified=start,at=start-timedelta(minutes=59-i),city="高雄市",
                         district="新興區",road=str(i)+"路",description="追撞",source="",direction="",
                         region="S",lat=22.63,lon=120.302,approx=True) for i in range(5)]
            feed.return_value=start,events[:4]
            monitor=m.Monitor()
            self.assertEqual(monitor.current()["peak"],4)
            clock.now.return_value=start+timedelta(seconds=59)
            feed.return_value=clock.now(),events
            fresh=monitor.current()
            self.assertTrue(fresh["coverage"]["complete"] and fresh["burst"])
            self.assertEqual(fresh["peak"],5)
            clock.now.return_value=start+timedelta(minutes=2)
            self.assertFalse(monitor.current()["burst"])
            self.assertEqual(monitor.current()["peak"],3)
            self.assertEqual(feed.call_count,3)

    def test_display_anchors_stay_in_their_area(self):
        for city in m.CITY_NAMES:
            for district in ["", *m.DISTRICT_NAMES[city]]:
                point = m.area_anchor(city,district)
                self.assertEqual(point["level"], "district" if district else "city")
                area = m.district_at(point["lon"],point["lat"])
                self.assertEqual(area[0],city)
                if district:
                    self.assertEqual(area[1],district)
        self.assertIsNone(m.area_anchor(m.UNKNOWN))

    def test_approximate_reports_are_visible_but_never_nearby(self):
        now = datetime.now(m.TW)
        base = dict(at=now,city="高雄市",district="新興區",approx=True,lat=None,lon=None,kind="local")
        items = m.detect([dict(base,uid=1),dict(base,uid=2,lat=25,lon=121),
                          dict(base,uid=3,city=m.UNKNOWN,district="")],now)["items"]
        self.assertEqual(items[0]["anchor"]["level"],"district")
        self.assertEqual(items[0]["anchor"],items[1]["anchor"])
        self.assertIsNone(items[0]["lat"])
        self.assertIsNone(items[2]["anchor"])
        self.assertFalse(any(r["nearby"] for r in items))

    def test_replay_and_history_follow_the_same_scope(self):
        from app import create_app
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"history.db"
            day=datetime(2026,11,1)
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("CREATE TABLE accidents(city TEXT,district TEXT,date TEXT,time TEXT,category TEXT,"
                           "location TEXT,latitude REAL,longitude REAL)")
                for city in ("高雄市","臺南市"):
                    for w,n in enumerate([1,1,1,2,1,1,1,1,7,1]):
                        stamp=(day+timedelta(weeks=w)).date().isoformat()
                        db.executemany("INSERT INTO accidents VALUES(?,'',?,?,'A2','',NULL,NULL)",
                                       [(city,stamp,f"08:0{i}:00") for i in range(n)])
            client=create_app(path).test_client()
            for requested,cities in [("",{"高雄市","臺南市"}),("台南市",{"臺南市"})]:
                data=client.get("/api/monitor/history",query_string={"city":requested,"replay":1}).get_json()
                events=data["replay"]["events"]
                self.assertEqual({r["city"] for r in events},cities)
                self.assertEqual(data["actual"],7*len(cities))
                self.assertEqual(len(events),data["actual"])
                self.assertEqual(len(data["replay"]["frames"]),len(events))
            self.assertEqual(client.get("/api/monitor/history?city=bad").status_code,400)
            self.assertFalse(client.get("/api/monitor/history?city=新北市").get_json()["ok"])

    def test_previous_archive_and_road_filters(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, "ARCHIVE", Path(temp)/"old.db"):
            start = datetime(2026, 12, 24, tzinfo=m.TW)
            with closing(sqlite3.connect(m.ARCHIVE)) as db, db:
                db.execute("CREATE TABLE reports(uid TEXT PRIMARY KEY, modified TEXT, at TEXT, district TEXT, "
                           "lat REAL, lon REAL, road TEXT, description TEXT)")
                roads = ["中山高速公路-國道１號", "台３線", ""]
                for i, road in enumerate(roads):
                    db.execute("INSERT INTO reports VALUES(?,?,?,?,?,?,?,?)",
                               (str(i), "", start.isoformat(), "中壢區", 24.96, 121.21, road, "追撞"))
            data = m.query_reports(start, start+timedelta(hours=1))
            self.assertEqual(data["nearby"], 3)
            self.assertEqual(data["peaks"]["桃園市"], 3)
            for name in ("freeway", "local", "unknown"):
                self.assertEqual(len(data["byRoad"][name]["items"]), 1)
                self.assertEqual(data["byRoad"][name]["nearby"], 0)

    def test_incident_filter_before_grouping_and_alerts(self):
        from app import create_app
        start=datetime(2026,12,28,15,0,tzinfo=m.TW)
        with tempfile.TemporaryDirectory() as temp, patch.object(m,"ARCHIVE",Path(temp)/"reports.db"):
            with closing(m.archive()) as db, db:
                rows=[
                    ("中正路","中正路和文化路交叉路口兩台自小客事故"),
                    ("中正路","中正路和文化路交叉路口兩台自小客追撞事故"),
                    ("國道１號","北上在40公里自撞翻車"),
                    ("民生路","機車倒地"),
                    ("中山路","因未注意車前狀況發生追撞，翻車"),
                    ("建國路","請小心避免追撞"),
                ]
                for uid,(road,comment) in enumerate(rows):
                    db.execute("""INSERT INTO reports(uid,at,city,district,road,description,lat,lon)
                        VALUES(?,?,'桃園市','中壢區',?,?,24.96,121.21)""",
                        (str(uid),(start+timedelta(minutes=uid)).isoformat(),road,comment))
                db.execute("INSERT INTO polling(slot,fetched,latest,nationwide) VALUES(?,?,?,1)",
                           (int(start.timestamp())//600,start.isoformat(),start.isoformat()))
            client=create_app(Path(temp)/"accidents.db").test_client()
            args=dict(start="2026-12-28T15:00",end="2026-12-28T15:09")
            def query(incident):
                return client.get("/api/monitor/reports",query_string=dict(args,incident=incident)).get_json()
            rear=query("追撞")
            self.assertEqual((rear["reports"],rear["peak"],rear["nearby"]),(2,2,2))
            self.assertEqual(rear["byRoad"]["freeway"]["reports"],0)
            self.assertEqual([r["uid"] for r in rear["byRoad"]["local"]["items"]],["4","1"])
            self.assertEqual(rear["items"][0]["reportedCause"],"因未注意車前狀況")
            self.assertEqual(rear["items"][1]["time"],"2026-12-28T15:01:00+08:00")
            self.assertFalse(any(r["related"] for r in rear["items"]))
            self.assertEqual(query("翻覆")["reports"],2)
            self.assertEqual(query("自撞")["nearby"],0)
            self.assertEqual(query("機車倒地")["peak"],1)
            self.assertEqual(query("擦撞")["reports"],0)
            self.assertEqual(query("")["reports"],6)
            with patch.object(m,"poll"),patch.object(m,"datetime",wraps=datetime) as clock:
                clock.now.return_value=start+timedelta(minutes=9)
                live=client.get("/api/monitor/live",query_string={"incident":"追撞"}).get_json()
                self.assertEqual([r["uid"] for r in live["items"]],["4","1"])
                self.assertEqual(live["peak"],2)
            for url in ("/api/monitor/live","/api/monitor/reports"):
                self.assertEqual(client.get(url,query_string=dict(args,incident="bad")).status_code,400)

    def test_report_cause_and_type_are_distinct(self):
        self.assertTrue(m.incident_matches("3車連環追撞","追撞"))
        self.assertTrue(m.incident_matches("2自小追尾翻覆","追撞"))
        self.assertTrue(m.incident_matches("2自小追尾翻覆","翻覆"))
        self.assertTrue(m.incident_matches("大寮路870號 交通事故","類型未載"))
        self.assertFalse(m.incident_matches("2車事故","追撞"))
        self.assertFalse(m.incident_matches("並非追撞","追撞"))
        self.assertTrue(m.incident_matches("2小客車事故","多車事故"))
        self.assertEqual(m.incident_summary("光明路二段 自小/機車"),("汽機車事故",""))
        self.assertEqual(m.incident_summary("路口 轎車與機車"),("汽機車事故",""))
        self.assertEqual(m.incident_summary("機車倒地"),("機車倒地",""))
        self.assertEqual(m.incident_summary("貨車因爆胎撞上護欄"),("撞固定物","因爆胎"))
        self.assertEqual(m.incident_summary("機車因路面濕滑自摔"),("摔車","因路面濕滑"))
        self.assertEqual(m.incident_summary("疑似闖紅燈導致追撞"),("追撞","疑似闖紅燈"))
        self.assertEqual(m.incident_summary("自撞，肇事原因初判為天雨路滑"),("自撞","初判為天雨路滑"))
        for comment in ("因事故造成回堵","因天雨路滑造成車多","非因酒駕導致追撞","路口，2車事故"):
            self.assertEqual(m.incident_summary(comment)[1],"")

    def test_per_city_burst_and_unconfirmed_location(self):
        now = datetime.now(m.TW)
        rows = [dict(uid=i, at=now, city="新北市" if i<3 else "基隆市", district="中山區",
                     lat=25, lon=121.5, approx=True, road="", description="") for i in range(5)]
        for data in (m.detect(rows, now), m.analyze_period(rows)):
            self.assertFalse(data["burst"])
            self.assertEqual(data["districts"], 2)
            self.assertEqual(data["nearby"], 0)
        for row in rows:
            row["city"] = "新北市"
        self.assertTrue(m.detect(rows, now)["burst"])
        self.assertTrue(m.analyze_period(rows)["burst"])

    def test_period_replay_alerts_start_when_the_second_report_arrives(self):
        start = datetime(2026, 12, 31, 23, 50, tzinfo=m.TW)
        rows = [dict(uid=n, at=start+timedelta(minutes=n), city="臺中市", district="中區",
                     lat=24.14, lon=120.68, approx=False, road="", description="")
                for n in (75, 15, 10, 0)]
        result = m.analyze_period(rows)
        last, third, second, first = result["items"]
        self.assertEqual([r["hourCount"] for r in result["items"]], [1, 3, 2, 1])
        self.assertEqual(first["time"], start.isoformat())
        self.assertEqual(first["nearbyFrom"], second["time"])
        self.assertEqual(second["nearbyFrom"], second["time"])
        self.assertEqual(third["nearbyFrom"], third["time"])
        self.assertNotIn("nearbyFrom", last)
        self.assertEqual(result["peak"], 3)

    def test_district_peaks_and_pairs_exclude_other_districts_and_namesakes(self):
        start = datetime(2026,12,28,12,tzinfo=m.TW)
        def event(uid, city, district):
            return dict(uid=uid, city=city, district=district, kind="local", road="",
                        description="", at=start+timedelta(minutes=uid), lat=24, lon=121, approx=False)
        rows=[event(4,"臺中市","北區"),event(3,"臺中市",""),event(2,"臺南市","北區"),
              event(1,"臺中市","西區"),event(0,"臺中市","北區")]
        result=m.analyze_period(rows)["items"]
        self.assertEqual(result[0]["hourCount"],4)
        self.assertEqual(result[0]["districtHourCount"],2)
        self.assertEqual(result[-1]["nearbyFrom"],rows[-2]["at"].isoformat())
        self.assertEqual(result[-1]["districtNearbyFrom"],rows[0]["at"].isoformat())
        self.assertFalse(any("districtNearbyFrom" in r for r in result[1:4]))
        live=m.detect(rows,start+timedelta(minutes=5))["items"]
        self.assertEqual({r["uid"] for r in live if r["districtNearby"]},{0,4})
        self.assertTrue(all(r["nearby"] for r in live))

    def test_all_counties(self):
        points = [(121.565,25.033),(121.465,25.012),(121.74,25.129),(121.216,24.956),
                  (120.97,24.804),(121.014,24.838),(120.82,24.565),(120.66,24.14),
                  (120.54,24.07),(120.69,23.91),(120.54,23.71),(120.45,23.48),
                  (120.292,23.46),(120.21,22.99),(120.30,22.63),(120.49,22.67),
                  (121.75,24.755),(121.60,23.98),(121.14,22.75),(119.566,23.571),
                  (118.32,24.436),(119.93,26.15)]
        for city, coords in zip(m.CITY_NAMES, points, strict=True):
            self.assertEqual(m.district_at(*coords)[0], city)
        self.assertIsNone(m.district_at(121,21))

    def test_nationwide_general_roads_and_missing_pin(self):
        base = dict(modDttm="2026-12-25 08:01:00", happendate="2026-12-25", happentime="08:00:00",
                    region="S", roadtype="事故",areaNm="臺南市-中西區",comment="健康路一段164號")
        _,rows=m.parse_feed([dict(base, UID="1"),dict(base,UID="1"),dict(base,UID="2",roadtype="道路施工"),
                            dict(base,UID="3",region="M",areaNm="",road="公益路",x1=120.66,y1=24.14),
                            dict(base,UID="4",areaNm="高雄市-左營區",comment="左營大路",x1=121.74,y1=25.129),
                            dict(base,UID="5",areaNm="台南市-安定區",comment="許中營78-10號")])
        self.assertEqual(len(rows),4)
        self.assertEqual({r["kind"] for r in rows},{"local"})
        self.assertEqual({r["city"] for r in rows},{"臺南市","高雄市","臺中市"})
        self.assertEqual([r["uid"] for r in rows if not r["approx"]],["3"])

    def test_streets_near_freeways(self):
        for comment in ("建國一路70號前 近高速公路 事故", "介壽東路 東向往高速公路", "中正一路 高速公路西側便道"):
            self.assertEqual(m.road_kind(dict(road="高雄市-苓雅區", description=comment, source="")), "local")
        for road in ("高雄市-路竹區", "中山高速公路-國道１號", "國一"):
            self.assertEqual(m.road_kind(dict(road=road, description="國道1號北上 路肩", source="")), "freeway")

    def test_similar_reports_group_but_keep_every_uid(self):
        base = dict(modDttm="2026-12-24 15:10:00", happendate="2026-12-24", region="N",
                    roadtype="事故", areaNm="(西濱快速)-台61線",x1=121.2846,y1=25.11669)
        _,rows=m.parse_feed([dict(base,UID="1",happentime="14:31:00",comment="南下在22公里.竹圍交流道.外.事故.通知"),
                             dict(base,UID="2",happentime="14:41:00",srcdetail="桃園市交控中心",comment="南下在22公里竹圍交流道 外側車道發生事故")])
        result=m.road_groups(rows,m.analyze_period)
        self.assertEqual((len(result["items"]),result["reports"],result["nearby"]),(1,2,0))
        self.assertEqual(result["items"][0]["related"][0]["uid"],"2")
        self.assertEqual(result["districtItems"][0]["uid"],"1")
        self.assertEqual(result["districtItems"][0]["related"],[])
        self.assertEqual(result["items"][0]["related"][0]["time"],"2026-12-24T14:41:00+08:00")
        for comment in ("北上在22公里竹圍交流道 外側車道發生事故","南下在23公里竹圍交流道 外側車道發生事故"):
            self.assertEqual(len(m.group_events([rows[1],dict(rows[0],description=comment)])),2)
        spaced=[dict(rows[1],uid=n,at=rows[1]["at"]+timedelta(minutes=20*n)) for n in range(8)]
        self.assertEqual(len(m.group_events(spaced)),8)

    def test_coverage_gaps_and_legacy(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(m,"ARCHIVE",Path(tmp)/"coverage.db"), closing(m.archive()) as db:
            start=datetime(2026,12,25,1,tzinfo=m.TW)
            slot=int(start.timestamp())//600
            end=start+timedelta(hours=1)
            self.assertEqual(m.coverage(db,start,end)["missing"],6)
            db.executemany("INSERT INTO polling(slot,fetched,nationwide) VALUES(?,?,?)",
                           [(slot+i,start.isoformat(),int(i>0)) for i in range(6)])
            self.assertFalse(m.coverage(db,start,end)["complete"])
            db.execute("UPDATE polling SET nationwide=1")
            self.assertTrue(m.coverage(db,start,end)["complete"])
            db.execute("UPDATE polling SET error='failed' WHERE slot=?",(slot+2,))
            self.assertEqual(m.coverage(db,start,end)["missing"],1)

    def test_audit_keeps_original_records(self):
        from roadinsight.geography import audit_locations
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE accidents(accident_id TEXT,city TEXT,district TEXT,category TEXT,"
                       "longitude REAL,latitude REAL,road_type TEXT,location TEXT)")
            db.executemany("INSERT INTO accidents VALUES(?,'桃園市','中壢區','A2',?,?,'國道',?)",
                [(i,121.216,24.956,str(i)) for i in range(43)]+[(43,121.504833,25.043033,"錯位"),(44,None,None,"缺座標")])
            self.assertEqual(audit_locations(db),{"mismatch":1,"missing":1,"shared":43})
            self.assertEqual(db.execute("SELECT COUNT(*) FROM accidents").fetchone()[0],45)
            self.assertEqual(db.execute("SELECT actual_area FROM location_flags WHERE reason='mismatch'").fetchone()[0],"臺北市萬華區")


class UpdateTests(unittest.TestCase):
    def test_older_a1_does_not_block_a2_and_warning_clears(self):
        a1 = "NPA_TMA1_JSON.json"
        a2 = "115_NPA_TMA2_JSON_12.zip"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def snapshot(name, date):
                path = root / name
                official.save(path, {"result": {"records": [
                    {"當事者順位": 1, "發生日期": date},
                    {"當事者順位": "2", "發生日期": "20261231"},
                ]}})
                return {"file": name, "hash": hashlib.sha256(path.read_bytes()).hexdigest()}
            with patch.multiple(official, DATA=root, CACHE=root, DB=root/"test.db",
                                MANIFEST=root/"manifest.json", STATUS=root/"status.json"):
                with closing(sqlite3.connect(official.DB)) as db:
                    db.execute("CREATE TABLE imports(filename, category, max_date)")
                    db.executemany("INSERT INTO imports VALUES(?,?,?)",
                                   [(a1, "A1", "2026-12-15"), (a2, "A2", "2026-12-02")])
                    db.commit()
                original = {a1: snapshot("local.json", "20261215"), a2: snapshot("dec.json", "20261202")}
                offered = {a1: snapshot("older.json", "20261207"), a2: snapshot("new.json", "20261205")}
                official.save(official.MANIFEST, original)
                accepted = {a1: original[a1], a2: offered[a2]}
                with patch.object(official, "prepare", return_value=[{"category":"A1"},{"category":"A2"}]) as build:
                    official.update(offered.copy(), force=True)
                    self.assertEqual(build.call_args.args[0], accepted)
                    self.assertEqual(official.load(official.MANIFEST), accepted)
                    status = official.load(official.STATUS)
                    self.assertEqual(status["summary"][0]["retained"],
                                     [{"filename": a1, "offered":"2026-12-07", "kept":"2026-12-15"}])
                    official.update(offered.copy(), force=True)
                    self.assertEqual(official.load(official.STATUS)["state"], "unchanged")
                    official.update(accepted.copy(), force=True)
                    self.assertNotIn("retained", official.load(official.STATUS)["summary"][0])
                    build.assert_called_once()

    def test_recheck_current_official_files(self):
        entries = {"A1":{"NPA_TMA1_JSON.json":{}},
                   "A2":{"115_NPA_TMA2_JSON_12.zip":{}, "115_NPA_TMA2_JSON_11.zip":{}}}
        with patch.object(official, "catalog", side_effect=entries.get), patch.object(official, "download") as fetch:
            official.collect({})
            checked = {c.args[0] for c in fetch.call_args_list if c.kwargs["recheck"]}
            self.assertEqual(checked, {"NPA_TMA1_JSON.json", "115_NPA_TMA2_JSON_12.zip"})
