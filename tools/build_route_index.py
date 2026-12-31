"""Build the offline index from Highway Bureau datasets 95016 and 166496."""
import csv
import gzip
import json
import re
from pathlib import Path
from zipfile import ZipFile

DATA = Path(__file__).resolve().parents[1] / "data"
SOURCE = DATA / "official" / "routes"
# The interchange CSVs do not include a route column. Keys are the suffixes
# of the original filenames in dataset 166496 (2024-08-01).
ROUTES = {"095217":"1", "435259":"1高架", "554336":"2", "562622":"2甲", "571285":"3",
          "575610":"3甲", "112696":"4", "120055":"5", "160056":"6", "164410":"8", "172464":"10"}


def coord(x, y):
    lon, lat = round(float(x), 7), round(float(y), 7)
    if not (119 < lon < 123 and 21 < lat < 26):
        raise ValueError((lon, lat))
    return lat, lon


def build():
    posts, exits = {}, {}

    def read_markers(content):
        for table in re.findall(r"<TABLE\b.*?</TABLE>", content, re.S | re.I):
            route, side, x, y, _, metres, _ = re.findall("<TD>(.*?)</TD>", table, re.I)
            if not route.startswith("國") or side != "M":
                continue
            key = str(int(metres))
            # Route 4's newer extension supersedes the old endpoint.
            posts.setdefault(route[1:], {})[key] = coord(x, y)

    with ZipFile(SOURCE / "posts-main.zip", metadata_encoding="cp950") as archive:
        for name in archive.namelist():
            if name.endswith(".kml"):
                read_markers(archive.read(name).decode("utf-8-sig"))
    for name in ("posts-route4.csv", "posts-route2a.csv"):
        read_markers((SOURCE / name).read_text(encoding="utf-8-sig"))
    for suffix, route in ROUTES.items():
        raw = (SOURCE / f"exits-{suffix}.csv").read_bytes()
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = raw.decode("cp950")
        rows = csv.reader(text.splitlines())
        if next(rows)[0] != "設施名稱":
            raise ValueError(suffix)
        exits[route] = {name.strip().replace("台","臺"):coord(x,y)
                        for name, _, x, y in filter(bool, rows)}
    if set(posts) != set(exits) - {"1高架"} or sum(map(len, posts.values())) < 9500:
        raise ValueError("國道路線或里程資料不完整")
    payload = json.dumps({"posts":posts, "exits":exits}, ensure_ascii=False, separators=(",",":"))
    (DATA / "route-index.json.gz").write_bytes(gzip.compress(payload.encode(), mtime=0))
    print("里程樁", sum(map(len, posts.values())), "交流道及出入口",sum(map(len, exits.values())))


if __name__ == "__main__":
    build()
