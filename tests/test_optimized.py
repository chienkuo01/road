import gzip
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from app import create_app
from optimize_database import optimize

class OptimizationTests(unittest.TestCase):
    def test_aggregates_and_invalidation(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=Path(tmp)/"test.db"
            with closing(sqlite3.connect(db)) as c, c:
                c.execute("CREATE TABLE accidents (category TEXT, city TEXT, district TEXT, date TEXT, injured INTEGER, latitude REAL, longitude REAL)")
                c.executemany("INSERT INTO accidents VALUES (?,?,?,?,?,?,?)",[
                    ("A1","台中市","西區","2026-11-01",2,24.14,120.66),
                    ("A2","臺中市","南屯區","2026-11-02",1,24.13,120.63),
                    ("A2","臺中市",None,"2026-11-03",None,24.15,120.67)])
            client=create_app(db).test_client()
            before=[client.get(url).get_json() for url in ("/api/summary","/api/summary?category=A1","/api/districts?city=臺中市")]
            with closing(sqlite3.connect(db)) as c, c: optimize(c)
            after=[client.get(url).get_json() for url in ("/api/summary","/api/summary?category=A1","/api/districts?city=臺中市")]
            self.assertEqual(before,after)
            with closing(sqlite3.connect(db)) as c, c:
                c.execute("INSERT INTO accidents VALUES (?,?,?,?,?,?,?)",("A2","臺中市","西區","2026-11-05",1,24.14,120.65))
                self.assertEqual(c.execute("SELECT COUNT(*) FROM roadinsight_stats").fetchone()[0],0)
            self.assertEqual(client.get("/api/summary").get_json()["total"],4)
    def test_google_key_not_embedded_in_page(self):
        app=create_app()
        app.config["GOOGLE_MAPS_API_KEY"]="TEST_ONLY_BROWSER_KEY"
        c=app.test_client()
        html=c.get("/").get_data(as_text=True)
        self.assertIn("googleEnabled: true",html)
        self.assertNotIn("TEST_ONLY_BROWSER_KEY",html)
        r=c.get("/api/google-maps-config")
        self.assertEqual(r.get_json(),{"enabled":True,"key":"TEST_ONLY_BROWSER_KEY"})
        self.assertEqual(r.headers["Cache-Control"],"no-store")
        app.config["GOOGLE_MAPS_API_KEY"]=""
        self.assertEqual(c.get("/api/google-maps-config").get_json(),{"enabled":False,"key":""})
        self.assertIn("googleEnabled: false",c.get("/").get_data(as_text=True))
    def test_compressed_geometry(self):
        c=create_app().test_client()
        for path,count in (("taiwan-counties.geojson",22),("districts/臺中市.geojson",29),("districts-detail/臺中市.geojson",29)):
            r=c.get("/geo/"+path,headers={"Accept-Encoding":"gzip"})
            self.assertEqual(r.headers["Content-Encoding"],"gzip")
            self.assertEqual(len(json.loads(gzip.decompress(r.data))["features"]),count)
            r.close()
            r=c.get("/geo/"+path,headers={"Accept-Encoding":"identity"})
            self.assertEqual(len(r.get_json()["features"]),count)
            r.close()
        self.assertEqual(c.get("/geo/../app.py").status_code,404)

if __name__=="__main__":unittest.main()
