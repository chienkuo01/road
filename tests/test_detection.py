from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import monitoring as m


class DetectionTests(unittest.TestCase):
    now = datetime(2026, 12, 31, 21, 5, tzinfo=m.TW)

    def event(self, uid, minutes, **changes):
        row = dict(uid=str(uid), at=self.now-timedelta(minutes=minutes), modified=self.now,
                   city="桃園市", district="中壢區", kind="freeway", road="中山高速公路-國道１號",
                   direction="北上", description=f"{40+uid/10}公里事故", lat=24.96, lon=121.21,
                   source="", region="N", approx=False)
        return dict(row, **changes)

    def test_only_unambiguous_roads_directions_and_positions_qualify(self):
        ref = self.event(1, 10)
        same = dict(ref, direction="", road="國一", description="北向在40公里")
        self.assertEqual(m.corridor_name(ref), m.corridor_name(same))
        for change in [dict(direction=""), dict(direction="雙向"), dict(approx=True),
                       dict(lat=None), dict(road="桃園市-中壢區"), dict(description="南下追撞")]:
            self.assertFalse(m.corridor_name(dict(ref, **change)))
        for change in [dict(direction="南下"), dict(road="國道1號高架"), dict(road="國道三號")]:
            self.assertNotEqual(m.corridor_name(ref), m.corridor_name(dict(ref, **change)))
        self.assertEqual(m.corridor_name(dict(ref, road="快官霧峰-台74線",direction="東行")), "臺74線 東向")
        self.assertEqual(m.corridor_name(dict(ref, road="中正路",direction="往南")), "桃園市中正路 南向")

    def test_20_minutes_and_one_km_are_independent_of_proximity(self):
        rows = [self.event(1,1), self.event(2,19,lat=24.967), self.event(3,20),
                self.event(4,4,direction="南下"), self.event(5,5,lat=25.01),
                self.event(6,6,approx=True)]
        data = m.detect(rows,self.now)
        items = {i["uid"]:i for i in data["items"]}
        self.assertEqual(items["1"]["corridorPeers"],["2"])
        self.assertEqual(items["2"]["corridorPeers"],["1"])
        self.assertTrue(items["1"]["nearby"])
        self.assertFalse(items["2"]["nearby"])
        for uid in ("3","4","5","6"):
            self.assertNotIn("corridorPeers",items[uid])

    def test_exit_names_and_missing_coordinates_cannot_create_false_pairs(self):
        for note in ("屏東下交流道", "臺北下匝道"):
            self.assertFalse(m.travel_direction(self.event(1,1,direction="",description=note)))
        rows = [self.event(1,1), self.event(2,2,lon=None)]
        for result in (m.detect(rows,self.now),m.analyze_period(rows)):
            self.assertEqual(result["nearby"],0)
            self.assertFalse(any("corridorPeers" in i for i in result["items"]))

    def test_dedup_precedes_road_detection_and_history_uses_event_times(self):
        first=self.event(1,30)
        duplicate=dict(first,uid="followup",at=self.now-timedelta(minutes=25))
        second=self.event(2,11)
        third=self.event(3,10)
        result=m.road_groups([third,second,duplicate,first],m.analyze_period)
        self.assertEqual(result["reports"],4)
        self.assertEqual(len(result["items"]),3)
        self.assertEqual(result["items"][-1]["corridorPeers"],["2"])
        self.assertEqual(result["items"][0]["corridorPeers"],["2"])
        self.assertEqual(result["byRoad"]["freeway"]["items"],result["items"])

    def test_live_windows_unlock_and_recover_after_poll_failure_without_new_reports(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(m,"ARCHIVE",Path(tmp)/"test.db"), \
             patch.object(m,"datetime",wraps=datetime) as clock, patch.object(m,"read_feed") as feed:
            clock.now.return_value=self.now
            feed.return_value=self.now,[self.event(i,i) for i in range(1,6)]
            monitor=m.Monitor()
            slot=int(self.now.timestamp())//600
            for n in range(7):
                if n:
                    at=(self.now-timedelta(minutes=10*n)).isoformat()
                    with closing(m.archive()) as db, db:
                        db.execute("INSERT INTO polling(slot,checked,fetched,latest,nationwide) VALUES(?,?,?,?,1)",
                                   (slot-n,at,at,at))
                result=monitor.current()
                self.assertEqual(result["coverage"],result["windows"][60])
                self.assertEqual([s["complete"] for s in result["windows"].values()],[n>=2,n>=3,n>=6])
                self.assertEqual(result["peak"],5)
                self.assertEqual(bool(result["items"][0].get("corridorPeers")),n>=2)
                self.assertEqual(result["nearby"],5 if n>=3 else 0)
                self.assertEqual(result["burst"],n>=6)
            clock.now.return_value=self.now+timedelta(minutes=1)
            feed.side_effect=OSError("offline")
            result=monitor.current()
            self.assertTrue(result["coverage"]["complete"] and result["failed"])
            self.assertFalse(result["burst"] or result["nearby"])
            self.assertTrue(all("corridorPeers" not in r for r in result["items"]))
            clock.now.return_value=self.now+timedelta(minutes=2)
            feed.side_effect=None
            feed.return_value=self.now,[]
            recovered=monitor.current()
            self.assertFalse(recovered["failed"] or recovered["stale"])
            self.assertTrue(recovered["burst"] and recovered["items"][0]["corridorPeers"])
            self.assertEqual(recovered["nearby"],5)

    def test_unchanged_feed_keeps_alerts_until_events_leave_their_windows(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(m,"ARCHIVE",Path(tmp)/"test.db"), \
             patch.object(m,"datetime",wraps=datetime) as clock, patch.object(m,"read_feed") as feed:
            monitor=m.Monitor()
            rows=[self.event(i,i) for i in range(1,6)]
            for minutes in range(-60,0,10):
                clock.now.return_value=self.now+timedelta(minutes=minutes)
                feed.return_value=clock.now(),[]
                m.poll()
            feed.return_value=self.now,rows
            for minutes in (0,10,21,30,40,50,60):
                clock.now.return_value=self.now+timedelta(minutes=minutes)
                result=monitor.current()
                self.assertTrue(all(w["complete"] for w in result["windows"].values()))
                self.assertEqual(result["latest"],self.now.isoformat())
                self.assertFalse(result["stale"] or result["failed"])
                self.assertEqual(result["reports"],5 if minutes<60 else 0)
                self.assertEqual(any(r.get("corridorPeers") for r in result["items"]),minutes<20)
                self.assertEqual(result["nearby"],5 if minutes<30 else 0)
                self.assertEqual(result["burst"],minutes<60)
