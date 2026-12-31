import csv
import io
import json
import tempfile
import unittest
import zipfile
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import official_data as official


def accident(category, date):
    return {**dict.fromkeys(official.REQUIRED, ""), "發生年度": date[:4], "發生日期": date,
            "發生時間": "081520", "當事者順位": "1", "事故類別名稱": category}


def csv_data(category, date):
    row = accident(category, date)
    data = io.StringIO()
    writer = csv.DictWriter(data, fieldnames=["發生年度", *sorted(official.REQUIRED)])
    writer.writeheader()
    writer.writerow(row)
    data.write("資料提供日期：114年12月20日\r\n事故類別："+category+"類\r\n")
    raw = data.getvalue().encode("utf-8-sig")
    if category == "A1":
        return raw
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("file.csv", "name,description\nNPA_TMA2_12.csv,NPA_TMA2_12")
        archive.writestr("NPA_TMA2_12.csv", raw)
    return buf.getvalue()


class SourceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        cache = patch.object(official, "CACHE", self.root)
        cache.start()
        self.addCleanup(cache.stop)

    def test_scheduled_check_reopens_at_noon_and_evening(self):
        def due(checked, now, state="unchanged"):
            status = {"state":state, "checked":checked+"+08:00"}
            return official.check_due(status, datetime.fromisoformat(now+"+08:00"))
        self.assertFalse(due("2026-12-28T18:00", "2026-12-29T01:00"))
        self.assertTrue(due("2026-12-28T12:00", "2026-12-29T01:00"))
        self.assertTrue(due("2026-12-29T01:00", "2026-12-29T12:00"))
        self.assertFalse(due("2026-12-29T12:05", "2026-12-29T17:59"))
        self.assertTrue(due("2026-12-29T12:05", "2026-12-29T18:00", "updated"))
        self.assertFalse(due("2026-12-29T18:01", "2026-12-29T23:59"))
        self.assertTrue(due("2026-12-29T18:01", "2026-12-29T18:02", "error"))

    def test_failed_check_keeps_last_verified_official_date(self):
        summary=[{"category":"A1","sources":{"json_updated":"2026-12-28 15:13:20"}}]
        with patch.multiple(official, STATUS=self.root/"status.json", MANIFEST=self.root/"manifest.json"):
            official.save(official.STATUS, {"summary":summary})
            with patch.object(official,"collect",side_effect=OSError("offline")), self.assertRaises(OSError):
                official.update()
            result=official.load(official.STATUS)
            self.assertEqual(result["state"],"error")
            self.assertEqual(result["summary"],summary)

    def compare(self, category, csv_date, *, failure=False):
        name = "NPA_TMA1_JSON.json" if category == "A1" else "114_NPA_TMA2_JSON_12.zip"
        official.save(self.root/"base.json", {"result":{"records":[accident(category, "20251202")]}})
        current = {name: {"file": "base.json"}}
        with patch.object(official, "catalog", return_value={name: {"url":"test"}}), \
                patch.object(official, "fetch", side_effect=OSError("offline") if failure else None,
                             return_value=csv_data(category, csv_date)):
            info = official.choose_latest(current, category, name)
        self.assertEqual(list(current), [name])
        return info, current[name]

    def test_newer_csv_wins_once_for_both_file_formats(self):
        for category in ("A1", "A2"):
            with self.subTest(category=category):
                info, entry = self.compare(category, "20251215")
                self.assertEqual(info, {"json":"2025-12-02", "csv":"2025-12-15"})
                self.assertEqual(entry["format"], "CSV")
                result = official.read_source(self.root/entry["file"])["result"]
                self.assertEqual(result["records"], [accident(category, "20251215")])
                self.assertEqual(result["資料提供日期"], "114年12月20日")
                self.assertEqual(entry, self.compare(category, "20251215")[1])

    def test_equal_or_older_csv_keeps_original_json(self):
        for date in ("20251202", "20251201"):
            info, entry = self.compare("A2", date)
            self.assertIn("csv", info)
            self.assertEqual(entry["file"], "base.json")

    def test_official_timestamp_is_independent_of_the_imported_file(self):
        versions = {"A1": "2026-12-26 15:11:22", "A2": "2026-12-16 23:49:29"}
        def alternate(manifest, category, name):
            manifest[name] = {"version": "2026-12-10 12:00:00", "format": "CSV"}
            return {"json": "2026-12-07", "csv": "2026-12-15"}
        checks = {}
        with patch.object(official, "catalog", side_effect=lambda cat:{cat:{"version":versions[cat]}}), \
             patch.object(official, "download"), patch.object(official, "choose_latest", side_effect=alternate):
            current = official.collect({}, checks=checks)
        for category, value in versions.items():
            self.assertEqual(checks[category]["json_updated"], value)
            self.assertNotEqual(current[category]["version"], value)

    def test_csv_failure_or_wrong_month_keeps_json(self):
        with patch("builtins.print"):
            for failure in (True, False):
                info, entry = self.compare("A2", "20260101", failure=failure)
                self.assertTrue(info["csv_error"])
                self.assertEqual(entry["file"], "base.json")

    def test_csv_month_maps_to_existing_logical_filename(self):
        url = "https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/"+"a"*36+"/resource/"+"b"*36+"/download"
        result = {"datasetId": "13139", "modifiedDate":"2025-12-19", "distribution":[
            {"resourceDescription":"114_NPA_TMA2_12.zip", "resourceDownloadUrl":url}]}
        with patch.object(official, "fetch", return_value=json.dumps({"success":True,"result":result})) as get:
            entries = official.catalog("A2", as_csv=True)
        self.assertEqual(list(entries), ["114_NPA_TMA2_JSON_12.zip"])
        self.assertEqual(get.call_args.args[0], official.CATALOG+"13139")
