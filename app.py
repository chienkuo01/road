"""RoadInsight — Flask / SQLite starter (read-only)."""
from pathlib import Path
import os
import json
import sqlite3
from contextlib import closing
from functools import lru_cache
from threading import Lock, Thread
from flask import Flask, jsonify, render_template, request, send_file
from datetime import datetime, timedelta
from monitoring import INCIDENT_FILTERS, Monitor, TW, build_replay, historical_example, query_reports
from roadinsight import ROOT
from roadinsight.geography import CITY_NAMES, DISTRICT_NAMES
from roadinsight.hotspots import MINIMUM_RANGE, PERIODS, RADIUS, RADIUS_RANGE, area_hotspots
from official_data import CHECK_HOURS, DB, ensure_database


def has_location_flags(conn):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='location_flags'").fetchone() is not None

def has_location_matches(conn):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='location_matches'").fetchone() is not None

def ident(value):
    return '"' + value.replace('"', '""') + '"'

def choose(columns, *names):
    lookup = {c.lower(): c for c in columns}
    return next((lookup[n.lower()] for n in names if n.lower() in lookup), None)

def point_source(conn, s):
    """Share the same corrected positions and exclusions at every zoom level."""
    source = ident(s["table"])
    audited = s["table"] == "accidents" and s["accident_id"] and has_location_flags(conn)
    matched = audited and has_location_matches(conn)
    if audited:
        source += " LEFT JOIN (SELECT accident_id,reason AS flag FROM location_flags) USING(accident_id)"
    if matched:
        source += " LEFT JOIN location_matches m USING(accident_id)"

    def coord(key):
        field = ident(s[key])
        raw = f"CAST({ident(s['table'])}.{field} AS REAL)"
        if not audited:
            return raw
        correction = f"WHEN m.method IS NOT NULL THEN m.{field} " if matched else ""
        return f"CASE {correction}WHEN flag IN ('mismatch','outside','missing') THEN NULL ELSE {raw} END"

    return source, coord("lat"), coord("lon"), bool(audited), bool(matched)

def get_schema(conn, table_name=None):
    tables = [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
    )]
    candidates = []
    for table in tables:
        if table_name and table != table_name:
            continue
        columns = [r[1] for r in conn.execute(f"PRAGMA table_info({ident(table)})")]
        city = choose(columns, "city", "縣市", "county")
        if city:
            candidates.append((table, columns, city))
    if not candidates:
        raise ValueError("找不到含 city（縣市）欄位的整理後事故表。")
    preferred = [r for r in candidates if r[0].lower() == "accidents"]
    if len(candidates) > 1 and not preferred:
        raise ValueError("找到多個事故表，請設定 ROADINSIGHT_TABLE 為正確的表名。")
    table, cols, city = (preferred or candidates)[0]
    return {
        "table": table, "city": city,
        "accident_id": choose(cols, "accident_id"),
        "category": choose(cols, "category", "事故類別名稱"),
        "date": choose(cols, "date", "accident_date", "event_date", "發生日期"),
        "time": choose(cols, "time", "accident_time", "event_time", "發生時間"),
        "location": choose(cols, "location", "address", "發生地點"),
        "cause": choose(cols, "cause", "肇因研判子類別名稱-主要"),
        "district": choose(cols, "district", "行政區"),
        "lat": choose(cols, "latitude", "lat", "緯度"),
        "lon": choose(cols, "longitude", "lon", "lng", "經度"),
        "injured": choose(cols, "injured", "injuries", "injury_count", "injured_count", "injury", "受傷人數"),
    }

def create_app(db_path=None):
    app = Flask(__name__)
    # Static files change on disk while the local server is running. Recheck
    # the corresponding template too, without enabling Flask's debugger.
    app.config["TEMPLATES_AUTO_RELOAD"] = True
    app.config["DB_PATH"] = Path(db_path or os.getenv("ROADINSIGHT_DB", ROOT / "data" / "roadinsight.db"))
    app.config["DB_TABLE"] = os.getenv("ROADINSIGHT_TABLE")
    # Prefer an environment override, then the ignored local file. The tracked
    # template stays blank in Git and remains readable for older installations.
    google_key = os.getenv("GOOGLE_MAPS_API_KEY", "").strip()
    for filename in ("map_config.local.json", "map_config.json"):
        if google_key:
            break
        try:
            config = json.loads((ROOT / filename).read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if isinstance(config, dict) and isinstance(config.get("GOOGLE_MAPS_API_KEY"), str):
            google_key = config["GOOGLE_MAPS_API_KEY"].strip()
    app.config["GOOGLE_MAPS_API_KEY"] = google_key


    def connect():
        path = app.config["DB_PATH"].resolve()
        if not path.is_file():
            raise FileNotFoundError("找不到事故資料庫，請確認資料庫路徑及網路連線後重新啟動網站。")
        conn = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        return conn

    def error(message, status=503):
        return jsonify({"ok": False, "error": str(message)}), status

    def aggregate_rows(conn, schema, category, city=None):
        # Only use the cache generated from the supported accident table. Other
        # DB schemas, and databases edited after optimization, use exact queries.
        if schema["table"] != "accidents" or not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='roadinsight_stats'"
        ).fetchone():
            return None
        if not conn.execute("SELECT 1 FROM roadinsight_stats LIMIT 1").fetchone():
            return None
        conditions, params = [], []
        if category:
            conditions.append("category=?"); params.append(category)
        if city:
            conditions.append("city=?"); params.append(city)
        return conn.execute("SELECT * FROM roadinsight_stats" +
            (" WHERE " + " AND ".join(conditions) if conditions else ""), params).fetchall()

    @app.get("/geo/<path:filename>")
    def geo(filename):
        # Gzip high resolution boundary data on the wire, and preserve HTTP
        # validation so repeat visits do not transfer unchanged maps.
        from werkzeug.security import safe_join
        location = safe_join(str(ROOT / "static/data"), filename)
        if not location or not location.endswith(".geojson") or not Path(location).is_file():
            return error("圖資不存在。", 404)
        compressed=Path(location+".gz")
        use_gzip=compressed.is_file() and request.accept_encodings["gzip"] > 0
        response=send_file(compressed if use_gzip else location,
            mimetype="application/geo+json", max_age=86400, conditional=True)
        response.headers["Vary"]="Accept-Encoding"
        if use_gzip: response.headers["Content-Encoding"]="gzip"
        return response

    @app.get("/")
    def home():
        response = app.make_response(render_template(
            "index.html", google_enabled=bool(app.config["GOOGLE_MAPS_API_KEY"]),
            hotspot_radius=RADIUS, radius_range=RADIUS_RANGE, minimum_range=MINIMUM_RANGE,
            cities=CITY_NAMES, districts=DISTRICT_NAMES, incidents=INCIDENT_FILTERS))
        response.cache_control.no_store = True
        return response

    monitor = Monitor()

    @app.get("/api/update-status")
    def update_status():
        if db_path is None and not app.testing:
            prepare_hotspots()
        try:
            status = json.loads((ROOT / "data/update-status.json").read_text(encoding="utf-8"))
            return jsonify(checkTimes=[f"{hour:02}:00" for hour in CHECK_HOURS],
                           **{key:status.get(key) for key in ("state", "checked", "updated", "summary")})
        except (OSError, ValueError):
            return jsonify(state="unknown")

    @app.get("/api/monitor/reports")
    def saved_reports():
        incident = request.args.get("incident","")
        if incident and incident not in INCIDENT_FILTERS:
            return error("無效的通報事故類型。",400)
        try:
            start, end = (datetime.strptime(request.args.get(key, ""), "%Y-%m-%dT%H:%M").replace(tzinfo=TW)
                          for key in ("start", "end"))
            if start > end:
                return error("結束時間必須晚於或等於開始時間。", 400)
            return jsonify(query_reports(start, end+timedelta(minutes=1), app.config["DB_PATH"], incident))
        except ValueError:
            return error("請選擇有效日期與時間，最長可查 24 小時。", 400)
        except sqlite3.Error:
            return error("無法讀取本機警廣通報紀錄。")

    @app.get("/api/monitor/live")
    def live_reports():
        incident = request.args.get("incident","")
        if incident and incident not in INCIDENT_FILTERS:
            return error("無效的通報事故類型。",400)
        response = jsonify(monitor.current(app.config["DB_PATH"], incident, cached=request.args.get("cached")=="1"))
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/monitor/history")
    def history():
        city = request.args.get("city", "").replace("台","臺")
        if city and city not in CITY_NAMES:
            return error("請選擇有效的縣市。",400)
        try:
            with closing(connect()) as conn:
                data = historical_example(conn,city)
                if data["ok"] and request.args.get("replay") == "1":
                    data["replay"] = build_replay(conn,data)
                return jsonify(data)
        except (sqlite3.Error, ValueError, TypeError, FileNotFoundError):
            return error("目前無法讀取歷史事故資料。")

    @app.get("/api/google-maps-config")
    def google_maps_config():
        # Delayed retrieval means a national/county visit does not load the key.
        # Not a secret endpoint: browser users can see the key once Google loads.
        key = app.config["GOOGLE_MAPS_API_KEY"]
        response = jsonify(enabled=bool(key), key=key)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/summary")
    def summary():
        try:
            with closing(connect()) as conn:
                schema = get_schema(conn, app.config["DB_TABLE"])
                t = ident(schema["table"])
                city = f"REPLACE(TRIM({ident(schema['city'])}), '台', '臺')"
                category = request.args.get("category", "")
                if category and category not in ("A1", "A2"):
                    return error("事故類別無效。", 400)
                if category and not schema["category"]:
                    return error("資料表沒有事故類別欄位。", 400)
                cached = aggregate_rows(conn, schema, category)
                if cached is not None:
                    counts = {n: 0 for n in CITY_NAMES}
                    for r in cached:
                        if r["city"] in counts: counts[r["city"]] += r["total"]
                    total = sum(r["total"] for r in cached)
                    first = [r["first_date"] for r in cached if r["first_date"]]
                    last = [r["last_date"] for r in cached if r["last_date"]]
                    through = {}
                    for r in cached:
                        if r["last_date"] and r["category"] in ("A1","A2"):
                            key = r["category"]
                            through[key] = max(through.get(key, ""), r["last_date"])
                    return jsonify(ok=True,total=total, through=through,
                        injuries=None if any(r["invalid_injuries"] for r in cached) else sum(r["injuries"] for r in cached),
                        date_range=[min(first,default=None),max(last,default=None)], cities=counts,
                        unrecognized=total-sum(counts.values()),category=category,table=schema["table"],
                        coordinates=bool(schema["lat"] and schema["lon"]))
                condition = f"{ident(schema['category'])} = ?" if category else "1=1"
                params = (category,) if category else ()
                rows = conn.execute(f"SELECT {city} AS city, COUNT(*) AS count FROM {t} WHERE {condition} GROUP BY 1", params)
                counts = {r["city"]: r["count"] for r in rows}
                total = conn.execute(f"SELECT COUNT(*) FROM {t} WHERE {condition}", params).fetchone()[0]
                date_range, through = None, {}
                if schema["date"]:
                    d = ident(schema["date"])
                    raw = conn.execute(f"SELECT MIN({d}), MAX({d}) FROM {t} WHERE {condition} AND {d} IS NOT NULL AND {d} != ''", params).fetchone()
                    date_range = list(raw)
                    if schema["category"]:
                        cat = ident(schema["category"])
                        through = dict(conn.execute(
                            f"SELECT {cat}, MAX({d}) FROM {t} WHERE {condition} AND {cat} IN ('A1','A2') "
                            f"AND {d} IS NOT NULL AND {d} != '' GROUP BY 1", params))
                injuries = None
                if schema["injured"]:
                    # Display only a known, numeric injury-count field.
                    c = ident(schema["injured"])
                    bad = conn.execute(f"SELECT COUNT(*) FROM {t} WHERE {condition} AND ({c} IS NULL OR TRIM(CAST({c} AS TEXT)) = '' OR TRIM(CAST({c} AS TEXT)) GLOB '*[^0-9]*')", params).fetchone()[0]
                    if not bad:
                        injuries = conn.execute(f"SELECT COALESCE(SUM(CAST({c} AS INTEGER)),0) FROM {t} WHERE {condition}", params).fetchone()[0]
                return jsonify(ok=True, total=total, injuries=injuries, through=through,
                    date_range=date_range, cities={n: counts.get(n, 0) for n in CITY_NAMES},
                    unrecognized=total-sum(counts.get(n, 0) for n in CITY_NAMES),
                    category=category, table=schema["table"], coordinates=bool(schema["lat"] and schema["lon"]))
        except (sqlite3.Error, ValueError, FileNotFoundError) as exc:
            return error(exc)

    @app.get("/api/districts")
    def districts():
        city = request.args.get("city", "").replace("台", "臺")
        category = request.args.get("category", "")
        if city not in DISTRICT_NAMES or category not in ("", "A1", "A2"):
            return error("縣市或事故類別無效。", 400)
        try:
            with closing(connect()) as conn:
                s = get_schema(conn, app.config["DB_TABLE"])
                if not s["district"] or (category and not s["category"]):
                    return error("資料表缺少行政區或事故類別欄位。")
                issues = {}
                if s["table"] == "accidents" and has_location_flags(conn):
                    issues = dict(conn.execute("""SELECT district, COUNT(*) FROM location_flags
                        WHERE city=? AND district IS NOT NULL AND (?='' OR category=?) GROUP BY district""",
                        (city,category,category)))
                cached = aggregate_rows(conn, s, category, city)
                if cached is not None:
                    counts={n:0 for n in DISTRICT_NAMES[city]}
                    for r in cached:
                        if r["district"] in counts: counts[r["district"]]+=r["total"]
                    total=sum(r["total"] for r in cached)
                    return jsonify(ok=True,city=city,category=category,total=total,
                        districts=counts,unrecognized=total-sum(counts.values()),issues=issues)
                clauses = [f"REPLACE(TRIM({ident(s['city'])}), '台','臺') = ?"]
                params = [city]
                if category:
                    clauses.append(f"{ident(s['category'])} = ?"); params.append(category)
                district_expr = f"REPLACE(TRIM({ident(s['district'])}), '台','臺')"
                rows = conn.execute(f"SELECT {district_expr}, COUNT(*) FROM {ident(s['table'])} WHERE {' AND '.join(clauses)} GROUP BY 1", params)
                counts = dict(rows)
                names = DISTRICT_NAMES[city]
                total = sum(counts.values())
                return jsonify(ok=True, city=city, category=category, total=total,
                    districts={n:counts.get(n,0) for n in names},issues=issues,
                    unrecognized=total-sum(counts.get(n,0) for n in names))
        except (sqlite3.Error, ValueError, FileNotFoundError) as exc:
            return error(exc)

    @app.get("/api/location-issues")
    def location_issues():
        city = request.args.get("city","").replace("台","臺")
        district = request.args.get("district","").replace("台","臺")
        category = request.args.get("category","")
        cause = request.args.get("cause", "").strip()
        if district not in DISTRICT_NAMES.get(city, ()) or category not in ("","A1","A2"):
            return error("請選擇有效的縣市、行政區和事故類別。",400)
        try:
            with closing(connect()) as conn:
                if not has_location_flags(conn):
                    return error("尚未完成位置檢查。")
                matched = has_location_matches(conn)
                cause_filter, params = "", [city,district,category,category]
                if cause:
                    column = get_schema(conn, "accidents")["cause"]
                    if not column:
                        return error("資料表沒有主要肇因欄位。", 400)
                    cause_filter = f" AND TRIM(a.{ident(column)})=?"
                    params.append(cause)
                link = "LEFT JOIN location_matches m ON m.accident_id=a.accident_id" if matched else ""
                info = ",m.method,m.reference_area,m.latitude AS map_lat,m.longitude AS map_lon" if matched else ""
                rows = conn.execute(f"""SELECT a.accident_id,a.category,a.location,a.date,a.time,
                    a.latitude AS lat,a.longitude AS lon,q.reason,q.actual_area,q.shared_count
                    {info} FROM location_flags q JOIN accidents a ON q.accident_id=a.accident_id {link}
                    WHERE q.city=? AND q.district=? AND (?='' OR q.category=?){cause_filter}
                    ORDER BY q.shared_count DESC, a.latitude,a.longitude,a.date DESC,a.time DESC""",
                    params)
                return jsonify(ok=True, items=[dict(r) for r in rows])
        except (sqlite3.Error,FileNotFoundError):
            return error("無法取得位置比對紀錄。")

    @app.get("/api/accidents/<accident_id>")
    def accident_detail(accident_id):
        try:
            with closing(connect()) as conn:
                row = conn.execute("SELECT * FROM accidents WHERE accident_id=?", (accident_id,)).fetchone()
                if not row:
                    return error("這筆事故已更新，請重新整理地圖。", 404)
                fields = ("category","city","district","date","time","location","deaths","injured",
                          "weather","light","road_type","road_shape","speed_limit","accident_type",
                          "accident_subtype","cause","cause_group","police_unit","vehicle","vehicle_subtype",
                          "movement","road_detail","position","surface","signal","visibility")
                accident={k:row[k] for k in fields if k in row.keys()}
                if has_location_flags(conn):
                    flag = conn.execute("SELECT reason,actual_area,shared_count FROM location_flags WHERE accident_id=?",
                                        (accident_id,)).fetchone()
                    if flag:
                        accident.update(dict(flag))
                        if has_location_matches(conn):
                            match = conn.execute("SELECT method,reference_area FROM location_matches WHERE accident_id=?",
                                                 (accident_id,)).fetchone()
                            if match:
                                accident.update(dict(match))
                return jsonify(ok=True, accident=accident)
        except sqlite3.Error:
            return error("無法取得事故詳情。")

    def make_hotspots(period, city, district, database_version, cause="", category="",
                      radius=RADIUS, minimum=None, overview=False):
        with closing(connect()) as conn:
            if not has_location_flags(conn):
                raise ValueError("請先完成事故座標核對，才能分析熱點。")
            data = area_hotspots(conn, period, city, district, cause, category, radius, minimum, overview)
        return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    # Keep the precomputed national totals separate from region and cause filters.
    national_hotspots = lru_cache(maxsize=2 * len(PERIODS))(make_hotspots)
    filtered_hotspots = lru_cache(maxsize=24)(make_hotspots)
    national_locks = {period: Lock() for period in PERIODS}
    preparation_lock = Lock()
    prepared_version = None

    def database_version():
        path = app.config["DB_PATH"]
        stat = path.stat()
        return path, stat.st_ino, stat.st_mtime_ns, stat.st_size

    @lru_cache(maxsize=128)
    def cause_counts(city, district, category, version):
        # Use the same address scope as the county totals, including records
        # without usable coordinates. The import version invalidates old counts.
        with closing(connect()) as conn:
            s = get_schema(conn, app.config["DB_TABLE"])
            if not s["cause"]:
                raise ValueError("目前的事故資料沒有主要肇因欄位。")
            clauses, params = [], []
            for field, value in (("city", city), ("district", district), ("category", category)):
                if not value:
                    continue
                if not s[field]:
                    raise ValueError("資料表缺少行政區或事故類別欄位。")
                column = ident(s[field])
                if field != "category":
                    column = f"REPLACE(TRIM({column}), '台', '臺')"
                clauses.append(f"{column} = ?")
                params.append(value)
            where = " WHERE " + " AND ".join(clauses) if clauses else ""
            rows = conn.execute(
                f"SELECT TRIM({ident(s['cause'])}), COUNT(*) FROM {ident(s['table'])}{where} "
                "GROUP BY 1 ORDER BY 2 DESC, 1", params)
            items, total, unspecified = [], 0, 0
            for name, count in rows:
                total += count
                if (not name or name in ("尚未發現肇事因素", "不明", "未明", "未填", "肇因不明")
                        or "無法釐清肇事原因" in name or "無法查明肇因" in name):
                    unspecified += count
                else:
                    items.append({"name": name, "count": count})
            return dict(total=total, unspecified=unspecified, items=items)

    @app.get("/api/causes")
    def causes():
        city = request.args.get("city", "").strip().replace("台", "臺")
        district = request.args.get("district", "").strip().replace("台", "臺")
        category = request.args.get("category", "")
        if city and city not in CITY_NAMES or district and district not in DISTRICT_NAMES.get(city, ()):
            return error("請選擇有效的縣市及行政區。", 400)
        if category not in ("", "A1", "A2"):
            return error("事故類別無效。", 400)
        try:
            result = cause_counts(city, district, category, database_version())
            response = jsonify(ok=True, **result)
            response.cache_control.no_store = True
            return response
        except ValueError as exc:
            return error(exc)
        except (OSError, sqlite3.Error):
            return error("無法讀取肇因排行。")

    @lru_cache(maxsize=8)
    def cause_map(cause, category, version):
        # One scan per cause. Send only coordinates and severity for the overview,
        # leaving street-level details to the normal viewport query.
        with closing(connect()) as conn:
            s = get_schema(conn, app.config["DB_TABLE"])
            if not all(s[k] for k in ("cause", "category", "district", "lat", "lon")):
                raise ValueError("缺少肇因地圖所需的事故欄位。")
            source, lat, lon, audited, _ = point_source(conn, s)
            cat = ident(s["category"])
            where = f"TRIM({ident(s['cause'])})=?"
            params = [cause]
            if category:
                where += f" AND {cat}=?"
                params.append(category)
            rows = conn.execute(
                f"SELECT {ident(s['city'])}, {ident(s['district'])}, {cat}, {lat}, {lon}, "
                f"{'flag' if audited else 'NULL'} FROM {source} WHERE {where}", params)
            cities = {city: 0 for city in CITY_NAMES}
            regions = {city: dict(districts=dict.fromkeys(names, 0), issues={}, positions=[])
                       for city, names in DISTRICT_NAMES.items()}
            total = 0
            for city, district, kind, y, x, flag in rows:
                total += 1
                city = (city or "").strip().replace("台", "臺")
                if city not in regions:
                    continue
                cities[city] += 1
                region = regions[city]
                district = (district or "").strip().replace("台", "臺")
                if district in region["districts"]:
                    region["districts"][district] += 1
                    if flag:
                        issues = region["issues"]
                        issues[district] = issues.get(district, 0) + 1
                if y is not None and x is not None and 20 <= y <= 27 and 117 <= x <= 123:
                    region["positions"].append((y, x, int(kind == "A1")))
            return json.dumps(dict(ok=True, total=total, cities=cities, regions=regions),
                              ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    @app.get("/api/causes/map")
    def cause_overview():
        cause = request.args.get("cause", "").strip()
        category = request.args.get("category", "")
        if not cause or category not in ("", "A1", "A2"):
            return error("請選擇有效的肇因與事故類別。", 400)
        try:
            result = cause_map(cause, category, database_version())
            response = app.response_class(result, mimetype="application/json")
            response.cache_control.no_store = True
            return response
        except ValueError as exc:
            return error(exc)
        except (OSError, sqlite3.Error):
            return error("無法讀取肇因地圖。")

    def nationwide(period, version, overview=True):
        with national_locks[period]:
            return national_hotspots(period, "", "", version, overview=overview)

    def prepare_hotspots():
        # The map already polls the local import status. Warm once per version
        # off the request thread, so opening a district never waits for the year.
        nonlocal prepared_version
        try:
            version = database_version()
        except OSError:
            return
        with preparation_lock:
            if prepared_version == version:
                return
            prepared_version = version

        def prepare():
            try:
                for period in ("90", "30", "year"):
                    if version != database_version():
                        return
                    nationwide(period, version)
            except (ValueError, OSError, sqlite3.Error):
                # An unavailable database can still be retried on demand.
                app.logger.info("無法預先計算全台事故熱點。")

        Thread(target=prepare, name="hotspot-preparation", daemon=True).start()

    def hotspot_setting(name, label, limits, default):
        raw = request.args.get(name, "").strip()
        if not raw:
            return default
        low, high = limits
        if not (raw.isascii() and raw.isdecimal() and len(raw) <= len(str(high)) and low <= int(raw) <= high):
            raise ValueError(f"{label}請輸入 {low} 到 {high} 之間的整數。")
        return int(raw)

    @app.get("/api/hotspots")
    def hotspots():
        category = request.args.get("category", "")
        if category not in ("", "A1", "A2"):
            return error("事故類別無效。", 400)
        period = request.args.get("period", "year" if category == "A1" else "90")
        overview = request.args.get("view") == "overview"
        city = request.args.get("city", "").strip().replace("台", "臺")
        district = request.args.get("district", "").strip().replace("台", "臺")
        cause = request.args.get("cause", "").strip()
        if city and city not in CITY_NAMES:
            return error("縣市名稱無效。", 400)
        if district and district not in DISTRICT_NAMES.get(city, ()):
            return error("請選擇該縣市的行政區。", 400)
        if period not in PERIODS:
            return error("請選擇近 30 天、近 90 天或本年度。", 400)
        try:
            radius = hotspot_setting("radius", "半徑（公尺）", RADIUS_RANGE, RADIUS)
            minimum = hotspot_setting("minimum", "門檻（件）", MINIMUM_RANGE, None)
        except ValueError as exc:
            return error(exc, 400)
        try:
            # A successful daily import replaces the database atomically.
            version = database_version()
            if city or cause or category or radius != RADIUS or minimum is not None:
                result = filtered_hotspots(period, city, district, version, cause, category, radius, minimum, overview)
            else:
                result = nationwide(period, version, overview)
            response = app.response_class(result, mimetype="application/json")
            response.cache_control.no_store = True
            return response
        except ValueError as exc:
            return error(exc)
        except (OSError, sqlite3.Error):
            return error("無法讀取熱點所需的事故資料。")

    @app.get("/api/points")
    def points():
        try:
            south, west, north, east = (float(request.args[k]) for k in ("south","west","north","east"))
            if not (-90 <= south < north <= 90 and -180 <= west < east <= 180):
                return error("座標範圍無效。", 400)
        except (KeyError, ValueError):
            return error("需要有效的 south、west、north、east 範圍。", 400)
        city = request.args.get("city", "").replace("台", "臺")
        if city and city not in CITY_NAMES:
            return error("縣市名稱無效。", 400)
        district = request.args.get("district", "").replace("台", "臺")
        if district and district not in DISTRICT_NAMES.get(city, []):
            return error("行政區名稱無效。", 400)
        try:
            with closing(connect()) as conn:
                s = get_schema(conn, app.config["DB_TABLE"])
                if not s["lat"] or not s["lon"]:
                    return error("資料表沒有可辨識的經緯度欄位。")
                t, lat, lon, _, matched = point_source(conn, s)
                clauses = [f"{lat} BETWEEN ? AND ?", f"{lon} BETWEEN ? AND ?", f"{lat} BETWEEN 20 AND 27", f"{lon} BETWEEN 117 AND 123"]
                params = [south, north, west, east]
                category = request.args.get("category", "")
                if category:
                    if category not in ("A1", "A2") or not s["category"]:
                        return error("事故類別無效或不存在。", 400)
                    clauses.append(f"{ident(s['category'])} = ?")
                    params.append(category)
                if city:
                    clauses.append(f"REPLACE(TRIM({ident(s['city'])}), '台','臺') = ?")
                    params.append(city)
                if district:
                    if not s["district"]:
                        return error("資料表沒有行政區欄位。")
                    clauses.append(f"REPLACE(TRIM({ident(s['district'])}), '台','臺') = ?")
                    params.append(district)
                cause = request.args.get("cause", "").strip()
                if cause:
                    if not s["cause"]:
                        return error("資料表沒有主要肇因欄位。", 400)
                    clauses.append(f"TRIM({ident(s['cause'])}) = ?")
                    params.append(cause)
                where = " AND ".join(clauses)
                # A selected district bounds the result. Return its actual coordinates
                # in one query, even for dense districts at the overview zoom.
                if not district:
                    total = conn.execute(f"SELECT COUNT(*) FROM {t} WHERE {where}", params).fetchone()[0]
                if not district and total > 1500:
                    grid = f"""
                        SELECT AVG({lat}) AS lat, AVG({lon}) AS lon, COUNT(*) AS count
                        FROM {t} WHERE {where}
                        GROUP BY MIN(23, CAST(({lon} - ?) * 24 / ? AS INTEGER)),
                                 MIN(15, CAST(({lat} - ?) * 16 / ? AS INTEGER))
                    """
                    groups = conn.execute(grid, [*params, west, east-west, south, north-south])
                    return jsonify(ok=True, total=total, too_many=True, points=[],
                                   clusters=[dict(row) for row in groups])
                fields = [f"{lat} AS lat", f"{lon} AS lon"]
                if matched:
                    fields.append("m.method")
                for k in ("city","district","date","time","location","category","accident_id"):
                    fields.append(f"{ident(s[k])} AS {ident(k)}" if s[k] else f"NULL AS {ident(k)}")
                rows = conn.execute(f"SELECT {', '.join(fields)} FROM {t} WHERE {where}", params)
                records = [dict(r) for r in rows]
                return jsonify(ok=True, total=len(records), too_many=False, points=records)
        except (sqlite3.Error, ValueError, FileNotFoundError) as exc:
            return error(exc)

    return app

def initialize_data(app):
    if app.config["DB_PATH"].resolve() != DB.resolve():
        return
    from roadinsight.address_lookup import DOORS
    if not DOORS.is_file() or not DOORS.stat().st_size:
        try:
            from tools.build_doorplates import ensure_doorplates
            ensure_doorplates()
        except Exception as exc:
            app.logger.warning("門牌庫暫時無法建立，沿用歷史地點比對。%s", exc)
    try:
        ensure_database()
    except Exception as exc:
        app.logger.error("事故庫建立失敗，警廣仍可使用。請檢查網路後重新啟動。%s", exc)


app = create_app()
if __name__ == "__main__":
    initialize_data(app)
    app.run(host="127.0.0.1", port=1000, debug=False)
