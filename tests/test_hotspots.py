import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path

from app import create_app
from roadinsight.hotspots import EAST, Neighbourhoods, distance2, nearby_name, street_name, trend


class HotspotTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "accidents.db"
        self.client = create_app(self.db).test_client()
        self.populate(self.db)

    def populate(self, path, extra=0):
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("""CREATE TABLE accidents (
                accident_id TEXT PRIMARY KEY, city TEXT, district TEXT, category TEXT,
                date TEXT, time TEXT, latitude REAL, longitude REAL, location TEXT,
                deaths INTEGER, injured INTEGER, accident_type TEXT, accident_subtype TEXT, cause TEXT)""")
            conn.execute("CREATE TABLE location_flags (accident_id TEXT PRIMARY KEY, reason TEXT)")

            def crash(uid, day, category="A2", city="臺北市", offset=0):
                conn.execute("""INSERT INTO accidents VALUES
                    (?,?, '信義區', ?,?, '08:42:10', 25.04,?, '臺北市信義區基隆路1段 / 臺北市信義區忠孝東路4段',
                     ?,1,'車與車','追撞','未保持安全距離')""",
                             (uid, city, category, day, 121.565 + offset / EAST, int(category == "A1")))

            for category in ("A1", "A2"):
                crash("start"+category, "2026-01-01", category, "新北市")
            crash("future", "2026-12-15", "A1")
            crash("old", "2026-11-02")
            crash("first", "2026-11-03", "A1", offset=95)
            crash("other", "2026-12-02", city="基隆市")
            crash("noise", "2026-12-02", offset=250)
            for i in range(3+extra):
                crash(str(i), "2026-12-02", city="台北市")
            for reason in ("missing", "shared", "mismatch", "outside"):
                crash(reason, "2026-12-02")
                conn.execute("INSERT INTO location_flags VALUES (?,?)", (reason, reason))

    def test_cutoff_filter_density_and_breakdown(self):
        data = self.client.get("/api/hotspots?city=台北市&period=30").get_json()
        self.assertEqual((data["start"], data["end"]), ("2026-11-03", "2026-12-02"))
        self.assertEqual(data["through"]["A1"], "2026-12-15")
        self.assertEqual(data["total"], 5)
        self.assertEqual(sum(cell[2] for cell in data["heat"]), 5)
        spot, = data["spots"]
        self.assertEqual((spot["a1"], spot["a2"], spot["count"]), (1, 3, 4))
        self.assertEqual((spot["deaths"], spot["injured"]), (1, 4))
        self.assertEqual(spot["name"], "基隆路 × 忠孝東路")
        self.assertEqual(spot["peak"], "08:00–10:00")
        self.assertIsNone(spot["trend"])

    def test_cache_follows_atomic_import(self):
        url = "/api/hotspots?period=30&city=臺北市"
        self.assertEqual(self.client.get("/api/hotspots?period=30").get_json()["total"], 6)
        self.assertEqual(self.client.get(url).get_json()["total"], 5)
        replacement = self.db.with_suffix(".new")
        self.populate(replacement, extra=3)
        replacement.replace(self.db)
        self.assertEqual(self.client.get(url).get_json()["spots"][0]["count"], 7)
        self.assertEqual(self.client.get("/api/hotspots?period=30").get_json()["total"], 9)

    def test_custom_radius_minimum_and_automatic_cache_are_independent(self):
        def query(**settings):
            response = self.client.get("/api/hotspots", query_string=dict(
                period="30", city="臺北市", district="信義區", cause="未保持安全距離", **settings))
            self.assertEqual(response.status_code, 200)
            return response.get_json()
        default = query()
        self.assertTrue(default["automatic"])
        self.assertEqual((default["minimum"], default["radius"], default["siteCount"]), (4, 100, 1))
        small = query(radius=25)
        self.assertEqual((small["spots"], small["repeated"][0]["count"]), ([], 3))
        manual = query(radius=25, minimum=3)
        self.assertFalse(manual["automatic"])
        self.assertEqual((manual["total"], manual["spots"][0]["count"], manual["repeated"]), (5, 3, []))
        self.assertEqual(sum(row[2] for row in manual["heat"]), 3)
        wide = query(radius=500, minimum=5)
        self.assertEqual((wide["spots"][0]["count"], sum(p[2] for p in wide["heat"])), (5, 5))
        for settings in (dict(radius=25, minimum=4), dict(radius=500, minimum=9999)):
            data = query(**settings)
            self.assertEqual((data["siteCount"], data["heat"], data["repeated"], data["spots"]), (0, [], [], []))
        self.assertEqual(query(radius=100, minimum=""), default)
        self.assertEqual(query(), default)

    def test_custom_ranges_only_accept_whole_numbers(self):
        for key, values in (("radius", ("-100", "24", "501", "50.1", "nan")),
                            ("minimum", ("0", "1", "10000", "2.5", "2e3", "9"*5000))):
            for value in values:
                with self.subTest(key=key, value=value[:20]):
                    r = self.client.get("/api/hotspots", query_string={key:value})
                    self.assertEqual(r.status_code, 400)
                    self.assertFalse(r.get_json()["ok"])

    def test_overview_keeps_heat_for_sites_outside_the_top_ten(self):
        with closing(sqlite3.connect(self.db)) as conn, conn:
            for i in range(12):
                for j in range(2):
                    conn.execute("""INSERT INTO accidents
                        SELECT ?,city,district,category,date,time,latitude,longitude+?,location,
                               deaths,injured,accident_type,accident_subtype,cause
                        FROM accidents WHERE accident_id='0'""", (f"site-{i}-{j}", (i+1)*0.01))
        args = dict(radius=50, minimum=2, period="30", category="A2")
        full = self.client.get("/api/hotspots", query_string=args).get_json()
        short = self.client.get("/api/hotspots", query_string=dict(view="overview", **args)).get_json()
        self.assertEqual((short["siteCount"],len(short["spots"])), (13,10))
        self.assertEqual(short["spots"],full["spots"][:10])
        self.assertEqual(short["heat"],full["heat"])
        self.assertEqual(sum(p[2] for p in short["heat"]),28)

    def test_scaled_grid_matches_exhaustive_neighbourhoods(self):
        for radius in (25, 67, 100, 265, 500):
            area = Neighbourhoods(radius)
            for i in range(130):
                point = (121.5 + i*0.00001, 25.04 + (i%5)*0.00001)
                area.add(point, i)
                if i % 7 == 0:
                    area.add(point, 1000+i)
            counts = area.core_counts(2)
            with patch("roadinsight.hotspots.np", None):
                self.assertEqual(counts, area.core_counts(2))
            exhaustive = {p:sum(len(ids) for q, ids in area.locations.items() if distance2(p, q) <= radius**2)
                          for p in area.locations}
            self.assertEqual(counts, exhaustive)
            self.assertEqual(counts, {p:len(area.within(p)) for p in area.locations})
            self.assertEqual(len(area.peaks(2)), 1)

    def test_category_dates_cache_and_nationwide_fatal_hotspots(self):
        def query(**filters):
            result=self.client.get("/api/hotspots",query_string=filters)
            self.assertEqual(result.status_code,200)
            return result.get_json()
        combined=query(period="30")
        fatal=query(category="A1")
        self.assertEqual(fatal["through"],{"A1":"2026-12-15"})
        self.assertEqual((fatal["category"],fatal["start"],fatal["end"]),("A1","2026-01-01","2026-12-15"))
        self.assertEqual((fatal["total"],fatal["minimum"],fatal["repeated"]),(3,2,[]))
        spot, = fatal["spots"]
        self.assertEqual((spot["count"],spot["a1"],spot["a2"],spot["deaths"]),(3,3,0,3))
        recent=query(period="30",category="A1")
        self.assertEqual((recent["start"],recent["total"],recent["repeated"]),("2026-11-16",1,[]))
        injury=query(period="30",category="A2")
        self.assertEqual(injury["through"],{"A2":"2026-12-02"})
        self.assertEqual(injury["total"],5)
        self.assertEqual(sum(p[2] for p in injury["heat"]),5)
        self.assertEqual((injury["spots"][0]["a1"],injury["spots"][0]["a2"]),(0,4))
        self.assertEqual(query(period="30"),combined)
        self.assertEqual(self.client.get("/api/hotspots?category=A3").status_code,400)
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("DELETE FROM accidents WHERE category='A2'")
        self.assertEqual(query(category="A1"),fatal)
        self.assertEqual(self.client.get("/api/hotspots?category=A2").status_code,503)

    def test_fatal_threshold_counts_crashes_not_deaths_for_every_period(self):
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("UPDATE accidents SET deaths=3, cause='逆向行駛' WHERE accident_id='future'")
        def query(period, category, **area):
            return self.client.get("/api/hotspots",query_string=dict(
                period=period,category=category,cause="逆向行駛",**area)).get_json()
        city = dict(city="臺北市",district="信義區")
        one=query("year","A1",**city)
        self.assertEqual((one["total"],one["spots"],one["repeated"]),(1,[],[]))
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("""INSERT INTO accidents
                SELECT 'second',city,district,category,'2026-12-10',time,latitude,
                       longitude+0.0005,location,1,injured,accident_type,accident_subtype,cause
                FROM accidents WHERE accident_id='future'""")
        for period,minimum in (("30",4),("90",7),("year",24)):
            for area in ({},dict(city="臺北市"),city):
                data=query(period,"A1",**area)
                self.assertEqual((data["minimum"],data["radius"],data["repeated"]),(2,100,[]))
                spot, = data["spots"]
                self.assertEqual((spot["count"],spot["deaths"]),(2,4))
            for category in ("A2",""):
                self.assertEqual(query(period,category)["minimum"],minimum)

    def test_category_and_cause_apply_before_hotspots_and_history(self):
        end=date(2026,12,15)
        with closing(sqlite3.connect(self.db)) as conn, conn:
            # National A1 coverage outside the district, plus a local mixed cluster.
            for i in range(63):
                conn.execute("""INSERT INTO accidents
                    SELECT ?, '新北市','板橋區','A1',?,time,latitude,longitude,location,
                           deaths,injured,accident_type,accident_subtype,cause
                    FROM accidents WHERE accident_id='future'""",
                    ("coverage"+str(i),(end-timedelta(days=i)).isoformat()))
            for i,age in enumerate((1,2,3,40,50)):
                conn.execute("""INSERT INTO accidents
                    SELECT ?,city,district,category,?,time,latitude,longitude,location,
                           deaths,injured,accident_type,accident_subtype,cause
                    FROM accidents WHERE accident_id='future'""",
                    ("fatal"+str(i),(end-timedelta(days=age)).isoformat()))
            conn.execute("UPDATE accidents SET cause='逆向行駛' WHERE accident_id='first'")
        args=dict(city="台北市",district="信義區",category="A1",cause="未保持安全距離",period="30")
        data=self.client.get("/api/hotspots",query_string=args).get_json()
        spot, = data["spots"]
        self.assertEqual((data["total"],spot["a1"],spot["a2"],spot["deaths"]),(4,4,0,4))
        self.assertEqual(sum(cell[2] for cell in data["heat"]),4)
        self.assertEqual(spot["trend"],dict(recent=4,average=.25,rising=True))
        args["category"]="A2"
        injury=self.client.get("/api/hotspots",query_string=args).get_json()
        self.assertEqual((injury["total"],injury["spots"]),(4,[]))
        self.assertEqual(injury["repeated"][0]["a2"],3)

    def test_filter_cause_before_density_ranking_and_repeated_sites(self):
        distance, gap = "未保持行車安全距離", "未保持行車安全間隔"
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("UPDATE accidents SET cause=?", (" "+distance+" ",))
            conn.execute("UPDATE accidents SET cause=? WHERE accident_id IN ('first','noise')", (gap,))
            # A second cause forms a stronger cluster on a different street.
            for i in range(7):
                conn.execute("""INSERT INTO accidents
                    SELECT ?, city,district,category,date,time,latitude,longitude+0.01,
                        '臺北市信義區松仁路',deaths,injured,accident_type,accident_subtype,?
                    FROM accidents WHERE accident_id='0'""", ("gap"+str(i),gap))

        def query(cause="", **area):
            return self.client.get("/api/hotspots",query_string=dict(
                period="30",cause=cause,**area)).get_json()
        all_causes = query()
        self.assertEqual((all_causes["total"],all_causes["spots"][0]["name"]), (13,"松仁路"))
        filtered = query(distance)
        self.assertEqual(filtered["cause"], distance)
        self.assertEqual(filtered["through"],all_causes["through"])
        self.assertEqual((filtered["total"],sum(p[2] for p in filtered["heat"])),(4,4))
        spot, = filtered["spots"]
        self.assertEqual((spot["cause"],spot["count"],spot["a1"],spot["injured"]), (distance,4,0,4))
        self.assertEqual(spot["name"],"基隆路 × 忠孝東路")
        self.assertEqual(query(gap)["spots"][0]["name"],"松仁路")
        for area in (dict(city="台北市"),dict(city="臺北市",district="信義區")):
            data=query(distance,**area)
            self.assertEqual((data["total"],data["spots"]),(3,[]))
            self.assertEqual(data["repeated"][0]["count"],3)
            self.assertEqual(query(gap,**area)["spots"][0]["count"],7)
        for name in ("未保持行車安全","' OR 1=1 --"):
            data=query(name)
            self.assertEqual((data["total"],data["heat"],data["spots"],data["repeated"]),(0,[],[],[]))
        self.assertEqual(query(),all_causes)

    def test_cause_trend_uses_filtered_history_but_national_date_coverage(self):
        end = date(2026,12,2)
        with closing(sqlite3.connect(self.db)) as conn, conn:
            # One different-cause crash per day at the same spot, including
            # 33 days preceding the visible 30-day period.
            for i in range(63):
                conn.execute("""INSERT INTO accidents
                    SELECT ?,city,district,category,?,time,latitude,longitude,location,
                           deaths,injured,accident_type,accident_subtype,'其他肇因'
                    FROM accidents WHERE accident_id='0'""",
                    ("history"+str(i),(end-timedelta(days=i)).isoformat()))
        filtered=self.client.get("/api/hotspots",query_string=dict(
            period="30",city="臺北市",cause="未保持安全距離")).get_json()
        spot, = filtered["spots"]
        self.assertEqual(spot["count"],4)
        self.assertEqual(spot["trend"],dict(recent=3, average=.25, rising=True))

    def test_scope_filters_before_finding_and_ranking_peaks(self):
        with closing(sqlite3.connect(self.db)) as conn, conn:
            # The same district name occurs in Keelung and Taipei. Place
            # synthetic events close to a city and a district boundary.
            conn.execute("""INSERT INTO accidents
                SELECT 'other-town',city,'大安區',category,date,time,latitude,longitude,location,
                       deaths,injured,accident_type,accident_subtype,cause
                FROM accidents WHERE accident_id='0'""")
        def scoped(city="",district=""):
            return self.client.get("/api/hotspots", query_string={
                "city":city,"district":district,"period":"30"}).get_json()
        for city,district,total,count in [
                ("","",7,6), ("台北市","",6,5), ("臺北市","信義區",5,4)]:
            data = scoped(city,district)
            self.assertEqual((data["total"], data["spots"][0]["count"]), (total,count))
            self.assertEqual(sum(item[2] for item in data["heat"]), total)
            self.assertEqual(data["district"], district)
        for city,district in [("基隆市","信義區"),("臺北市","大安區")]:
            data = scoped(city,district)
            self.assertEqual((data["total"], data["spots"]), (1,[]))
        empty = scoped("連江縣", "東引鄉")
        self.assertEqual((empty["total"],empty["spots"],empty["heat"]), (0,[],[]))

    def test_streets_in_different_counties(self):
        self.assertEqual(street_name("苗栗縣頭份市興隆路446巷與上埔路83巷口"), "上埔路 × 興隆路")
        self.assertEqual(street_name("臺中市北區三民路一段、太平路口"), "三民路 × 太平路")
        self.assertEqual(street_name("嘉義市東區興南里吳鳳南路"), "吳鳳南路")
        self.assertEqual(street_name("桃園市蘆竹區國道2號 5公里300公尺"), "國道2號")

    def test_windows_and_sparse_data(self):
        for period, first, minimum in [("90", "2026-09-04", 7), ("year", "2026-01-01", 24)]:
            data = self.client.get("/api/hotspots?city=台北市&period="+period).get_json()
            self.assertEqual((data["start"], data["minimum"]), (first, minimum))
            self.assertEqual(data["total"], 6)
            self.assertEqual(data["spots"], [])
            self.assertEqual(data["repeated"][0]["count"], 5)
        for query in ("city=北部", "district=東區", "city=臺中市&district=中壢區", "period=0", "period=all"):
            self.assertEqual(self.client.get("/api/hotspots?"+query).status_code, 400)
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("DROP TABLE location_flags")
        self.assertEqual(self.client.get("/api/hotspots").status_code, 503)

    def test_no_double_reporting_of_repeated_sites(self):
        data = self.client.get("/api/hotspots?city=臺北市&period=30").get_json()
        self.assertEqual(len(data["spots"]),1)
        self.assertEqual(data["repeated"],[])

    def test_metric_distance_depends_on_latitude(self):
        area = Neighbourhoods()
        for lat in (22.0,26.0):
            for lon in (120,120.00099):
                area.add((lon,lat), (lon,lat))
        self.assertEqual(len(area.within((120,22.0))),1)
        self.assertEqual(len(area.within((120,26.0))),2)
        self.assertEqual(len(area.peaks(2)),1)

    def test_dbscan_connected_cores_and_overlapping_neighbourhoods(self):
        rows = [{"longitude":121.5 + x/EAST, "latitude":25.04}
                for x, n in [(0, 5), (90, 1), (180, 4), (340, 4), (600, 8), (800, 1)]
                for _ in range(n)]
        def build(records):
            area = Neighbourhoods()
            for i, row in enumerate(records):
                area.add((row["longitude"],row["latitude"]), i)
            return area
        area = build(rows)
        centers = area.peaks(4)
        self.assertEqual([len(area.within(p)) for p in centers], [10, 8, 4])
        self.assertEqual(centers, build(reversed(rows)).peaks(4))

    def test_tied_junctions_use_more_frequent_streets(self):
        names = ["中山北路 / 北安路", "中山北路 / 民生西路"] * 2 + ["民生西路1段"]
        self.assertEqual(nearby_name([dict(location=n) for n in names]), "中山北路 × 民生西路")

    def test_trend_compares_eight_weeks_with_zero_weeks_included(self):
        end = date(2026, 12, 2)
        rows = [dict(date=(end-timedelta(days=d)).isoformat()) for d in (0, 1, 6, 7, 62, 63)]
        self.assertEqual(trend(rows, end, True), dict(recent=3, average=.25, rising=True))
        self.assertFalse(trend(rows[1:], end, True)["rising"])
        self.assertIsNone(trend(rows, end, False))
