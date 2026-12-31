"""Where POI candidates for a search actually come from.

Behind one interface: OverpassPoiSource queries the public Overpass API live
(the free tier, always available); LocalPoiSource reads a locally maintained
Parquet file instead, for premium searches once that data exists (see the
randoo-infra repository for how the file gets built and kept current);
RegionalPoiSource combines the two, because that file only holds some
countries: it asks Overpass about the parts of a route the file does not cover. poi_filter.py does the real category/distance
filtering afterward regardless of which one answered, so a source only has
to return a reasonable candidate set, not a precise one - the same contract
Overpass's own bbox/poly prefilter already has today.
"""

import asyncio
import functools
import json
import logging
import math
from pathlib import Path
from typing import Protocol

import duckdb

from . import config, geometry, overpass
from .categories import Category, classify
from .entitlements import PREMIUM
from .gpx import Point
from .overpass import Poi

log = logging.getLogger(__name__)

# The local file covers a place when it has any POI at all, of whatever
# category, in the same grid cell (a tenth of a degree, about 7 by 11 km).
# Read from the data itself, so a country added to the pipeline counts from
# the moment its rows are there, with no second list to keep in step.
_CELLS_PER_DEGREE = 10

# A shorter stretch without local data is a lake, a forest or a training
# area, not a missing country, and not worth a request to a shared server.
MIN_UNCOVERED_M = 15_000

# Overpass gets this long when local data already answers part of the route.
# Below the reverse proxy's 180 s, so the local part always arrives.
SUPPLEMENT_TIMEOUT_S = 90

# What one search of the local file may use, and how many run at once. DuckDB
# takes every core and most of the memory it finds by default, which several
# riders searching at the same time on a small server cannot afford. A search
# takes about a second, so waiting for a turn is barely noticed.
_QUERY_THREADS = 2
_QUERY_MEMORY_LIMIT = "512MB"
_MAX_CONCURRENT_QUERIES = 2
_query_slots = asyncio.Semaphore(_MAX_CONCURRENT_QUERIES)


class PoiSource(Protocol):
    async def query(
        self, segments: list[list[Point]], radius_m: float, categories: list[Category]
    ) -> list[Poi]: ...


class OverpassPoiSource:
    """The free-tier source: queries the public Overpass API live."""

    async def query(
        self, segments: list[list[Point]], radius_m: float, categories: list[Category]
    ) -> list[Poi]:
        return await overpass.query_pois_for_route(segments, radius_m, categories)


class LocalPoiSource:
    """Reads POIs from a locally maintained Parquet file instead of querying
    Overpass live. Only pre-filters by a chain of boxes along the route;
    poi_filter.py still does the precise distance check against whatever
    this returns.
    """

    def __init__(self, parquet_path: Path):
        self.parquet_path = parquet_path

    async def query(
        self, segments: list[list[Point]], radius_m: float, categories: list[Category]
    ) -> list[Poi]:
        boxes = geometry.corridor_boxes(segments, radius_m)
        # DuckDB's Python client is synchronous; the query itself is fast
        # (a local Parquet scan), but running it in a thread keeps a slow
        # disk or a big file from blocking other requests' event loop turns.
        async with _query_slots:
            return await asyncio.to_thread(self._query_sync, boxes, categories)

    def _query_sync(
        self, boxes: list[tuple[float, float, float, float]], categories: list[Category]
    ) -> list[Poi]:
        selected = {c.id for c in categories}
        # The one box around everything lets DuckDB skip what is far away
        # cheaply; the boxes along the route decide.
        south, west = min(b[0] for b in boxes), min(b[1] for b in boxes)
        north, east = max(b[2] for b in boxes), max(b[3] for b in boxes)
        near_route = """
            lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
            AND EXISTS (
                SELECT 1 FROM route_boxes b
                WHERE lat BETWEEN b.south AND b.north AND lon BETWEEN b.west AND b.east
            )
        """
        con = duckdb.connect()
        try:
            con.execute(f"SET threads = {_QUERY_THREADS}")
            con.execute(f"SET memory_limit = '{_QUERY_MEMORY_LIMIT}'")
            con.execute("CREATE TEMP TABLE route_boxes (south DOUBLE, west DOUBLE, north DOUBLE, east DOUBLE)")
            con.executemany("INSERT INTO route_boxes VALUES (?, ?, ?, ?)", boxes)
            columns = {
                row[0]
                for row in con.execute("DESCRIBE SELECT * FROM read_parquet(?)", [str(self.parquet_path)]).fetchall()
            }
            # Files built before the weekly build parsed opening hours have no
            # such column; their POIs simply come without a parsed week.
            hours = ", hours_week" if "hours_week" in columns else ", NULL"
            if "primary_tags" in columns:
                # Current format: each row lists the "key=value" pairs that made it
                # a candidate, so the file can be narrowed to the selection before
                # the rules decide which category a row really belongs to.
                pairs = sorted({f"{key}={value}" for c in categories for key, value in c.tags})
                rows = con.execute(
                    f"""
                    SELECT osm_type, osm_id, name, tags, lat, lon{hours}
                    FROM read_parquet(?)
                    WHERE {near_route}
                      AND list_has_any(primary_tags, ?)
                    """,
                    [str(self.parquet_path), south, north, west, east, pairs],
                ).fetchall()
            else:
                # A file built before the category tree existed: its rows only
                # carry the old category column, so everything inside the box is
                # read and classified from the tags it kept.
                rows = con.execute(
                    f"""
                    SELECT osm_type, osm_id, name, tags, lat, lon{hours}
                    FROM read_parquet(?)
                    WHERE {near_route}
                    """,
                    [str(self.parquet_path), south, north, west, east],
                ).fetchall()
        finally:
            con.close()

        pois = []
        for osm_type, osm_id, name, tags, lat, lon, hours_week in rows:
            tag_dict = json.loads(tags) if tags else {}
            if name and "name" not in tag_dict:
                tag_dict["name"] = name
            category = classify(tag_dict)
            if category is None or category.id not in selected:
                continue
            pois.append(
                Poi(
                    osm_type=osm_type,
                    osm_id=osm_id,
                    lat=lat,
                    lon=lon,
                    category_id=category.id,
                    name=name,
                    tags=tag_dict,
                    hours_week=_load_week(hours_week),
                )
            )
        return overpass.dedupe_pois(pois)


class RegionalPoiSource:
    """The local file where it has data, Overpass for the rest of the route."""

    def __init__(self, parquet_path: Path):
        self.parquet_path = parquet_path

    async def query(
        self, segments: list[list[Point]], radius_m: float, categories: list[Category]
    ) -> list[Poi]:
        cells = await asyncio.to_thread(covered_cells, self.parquet_path)
        missing = uncovered_parts(segments, cells)
        if not missing:
            return await LocalPoiSource(self.parquet_path).query(segments, radius_m, categories)

        missing_m = geometry.route_length_m(missing)
        if missing_m >= geometry.route_length_m(segments) * 0.99:
            # Nothing to fall back on, so an Overpass failure has to show.
            return await OverpassPoiSource().query(segments, radius_m, categories)

        log.info("no local data along %.0f km of the route, asking Overpass", missing_m / 1000)
        local, supplement = await asyncio.gather(
            LocalPoiSource(self.parquet_path).query(segments, radius_m, categories),
            self._supplement(missing, radius_m, categories),
        )
        # Local rows last: dedupe_pois keeps the last one, and only they
        # carry the parsed opening hours.
        return overpass.dedupe_pois([*supplement, *local])

    async def _supplement(
        self, missing: list[list[Point]], radius_m: float, categories: list[Category]
    ) -> list[Poi]:
        try:
            return await asyncio.wait_for(
                OverpassPoiSource().query(missing, radius_m, categories), SUPPLEMENT_TIMEOUT_S
            )
        except (RuntimeError, TimeoutError) as exc:
            log.warning("Overpass could not fill in the part of the route without local data: %r", exc)
            return []


def covered_cells(parquet_path: Path) -> frozenset[tuple[int, int]]:
    """The grid cells the local file has any POI in. Scanned once per file:
    the pipeline swaps in a new one, which changes its modification time."""
    try:
        modified = parquet_path.stat().st_mtime_ns
    except OSError as exc:
        # The same error a query on the missing file raises, so callers have
        # one kind of "the local index is broken" to handle.
        raise duckdb.IOException(f"cannot read {parquet_path}: {exc}") from exc
    return _scan_cells(parquet_path, modified)


@functools.lru_cache(maxsize=1)
def _scan_cells(parquet_path: Path, _modified: int) -> frozenset[tuple[int, int]]:
    con = duckdb.connect()
    try:
        rows = con.execute(
            f"""
            SELECT DISTINCT floor(lat * {_CELLS_PER_DEGREE})::INTEGER, floor(lon * {_CELLS_PER_DEGREE})::INTEGER
            FROM read_parquet(?)
            """,
            [str(parquet_path)],
        ).fetchall()
    finally:
        con.close()
    return frozenset(rows)


def uncovered_parts(
    segments: list[list[Point]], cells: frozenset[tuple[int, int]]
) -> list[list[Point]]:
    """The stretches of the route, at least MIN_UNCOVERED_M long, that run
    through grid cells without any local POI."""
    parts: list[list[Point]] = []
    for segment in segments:
        run: list[Point] = []
        for a, b in zip(segment, segment[1:]):
            if _cell(a) in cells or _cell(b) in cells:
                if run:
                    parts.append(run)
                    run = []
                continue
            if not run:
                run.append(a)
            run.append(b)
        if run:
            parts.append(run)
    return [part for part in parts if geometry.route_length_m([part]) >= MIN_UNCOVERED_M]


def _cell(point: Point) -> tuple[int, int]:
    return math.floor(point.lat * _CELLS_PER_DEGREE), math.floor(point.lon * _CELLS_PER_DEGREE)


def _load_week(raw: str | None) -> dict | None:
    """The parsed opening-hours week the data build stored as JSON text. The
    file is our own, but a row the app cannot read just loses its chart (the
    raw text is still shown) instead of failing the whole search."""
    if not raw:
        return None
    try:
        week = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(week, dict) or not isinstance(week.get("days"), list) or len(week["days"]) != 7:
        return None
    return week


def get_poi_source(tier: str) -> PoiSource:
    """Which source answers a search, given the caller's tier (see
    entitlements.get_tier).

    A premium tier alone isn't enough: RANDOO_LOCAL_POI_PARQUET_PATH also has
    to be configured, so a deployment with no local data yet (or a caller
    who isn't premium) always falls back to the free-tier Overpass path. So
    does the part of a premium route the local data doesn't reach.
    """
    if tier == PREMIUM and config.LOCAL_POI_PARQUET_PATH:
        return RegionalPoiSource(Path(config.LOCAL_POI_PARQUET_PATH))
    return OverpassPoiSource()
