"""Offline highway references for accident addresses and PBS reports."""
from functools import lru_cache
import gzip
import json
import math
from pathlib import Path
import re
import unicodedata

INDEX = Path(__file__).resolve().parent / "data/route-index.json.gz"
ROUTE = re.compile(r"國(?:道)?(10|[1-9]|[一二三四五六七八九十])(甲?)號?(高架)?(?![\d甲乙丙路街巷])")
MILE = re.compile(r"(\d{1,3}(?:\.\d{1,3})?)(?:公里|[Kk])"
                  r"(?:(\d{1,3})(?:\.0+)?(?:公尺|米)|\+(\d{1,3})(?!\d))?")


@lru_cache(maxsize=1)
def references():
    try:
        with gzip.open(INDEX, "rt", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, EOFError):
        return {"posts":{}, "exits":{}}


def at_metre(route, metres):
    # Elevated sections have a separate alignment, with no mainline post file.
    posts = references()["posts"].get(route, {})
    if str(metres) in posts:
        return posts[str(metres)]
    low, extra = divmod(metres, 100)
    left, right = posts.get(str(low*100)), posts.get(str(low*100+100))
    if not left or not right or not extra:
        return None
    distance = math.hypot((left[0]-right[0])*111200, (left[1]-right[1])*101800)
    if 65 <= distance <= 130:
        return tuple(round(a+(b-a)*extra/100, 7) for a,b in zip(left,right))


def route_position(road, description=None):
    """Return an estimate, never a replacement for the source GPS."""
    road = unicodedata.normalize("NFKC", road or "").replace("台","臺")
    route_match = ROUTE.search(road)
    if not route_match:
        return None
    n, branch, elevated = route_match.groups()
    if not n.isdigit():
        n = str("〇一二三四五六七八九十".index(n))
    route = n + branch + (elevated or "")
    if description is None:
        body = road[route_match.end():]
        if "高架" in body:
            return None
    else:
        # PBS inserts status notes between stars, often containing queue lengths.
        body = unicodedata.normalize("NFKC",description).replace("台","臺")
        body = re.sub(r"\*+[^*]+\*+", "", body)
    body = re.sub(r"\s+", "", body)
    # Only accept a leading position, never a queue length / speed / detour.
    body = re.sub(r"^[.。,:，]*(?:雙向|[南北東西][上下行向])?[.。,:，]*(?:在|約|於)?", "", body)
    mile = MILE.match(body)
    if mile:
        km, metres_suffix, plus_suffix = mile.groups()
        offset = metres_suffix or plus_suffix
        remainder = body[mile.end():]
        if (offset and "." in km) or re.match(r"公里|/|每|時速|回堵|\+|\d+(?:\.\d+)?(?:公尺|米)",remainder):
            return None
        metres = round(float(km)*1000) + int(offset or 0)
        pos = at_metre(route, metres)
        if pos:
            suffix = "" if branch else "號"
            return dict(lat=pos[0], lon=pos[1], level="milepost",
                        label=f"國道{route}{suffix} {metres/1000:g} 公里")
        return None
    if description is None:
        return None
    hits = []
    for name, point in references()["exits"].get(route, {}).items():
        base = name.removesuffix("交流道")
        # Only a named exit on this route. Do not match 林口 inside another name.
        if re.search(r"(?:^|[.。,，、:)(]|近|過)" + re.escape(base) +
                     r"(?=交流道|[AB]?[出入]口|匝道|前|附近|路段|[.。，,(]|$)", body):
            hits.append((name, point))
    if len(hits)==1:
        name, (lat, lon) = hits[0]
        return dict(lat=lat, lon=lon, level="interchange", label=name+"附近")
