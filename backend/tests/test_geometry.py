import pytest
from pyproj import Geod
from shapely.geometry import LineString, Point as ShapelyPoint

from randoo.geometry import (
    _simplify_to_vertex_budget,
    bounding_box,
    chunk_by_distance,
    clip_near,
    corridor_boxes,
    poly_filter,
    route_buffer,
    route_length_m,
    trim_route,
    utm_epsg,
)
from randoo.gpx import Point

METERS_PER_DEGREE_LAT = 111_320

ROUTE = [Point(48.0, 8.0), Point(48.1, 8.1)]

# A long, wiggly route (~1500 points): the kind that used to produce a
# buffer polygon with thousands of vertices before simplification.
LONG_WIGGLY_ROUTE = [
    Point(47.0 + i * 0.001, 7.0 + i * 0.0015 + (0.0003 if i % 2 == 0 else -0.0003))
    for i in range(1500)
]


def test_route_buffer_contains_nearby_point():
    polygon = route_buffer([ROUTE], radius_m=1000)
    # roughly 50m off the route start
    nearby = ShapelyPoint(8.0005, 48.0)
    assert polygon.contains(nearby)


def test_route_buffer_excludes_distant_point():
    polygon = route_buffer([ROUTE], radius_m=500)
    far_away = ShapelyPoint(9.0, 49.0)
    assert not polygon.contains(far_away)


def test_bounding_box_orders_coordinates_correctly():
    polygon = route_buffer([ROUTE], radius_m=500)
    south, west, north, east = bounding_box(polygon)
    assert south < north
    assert west < east


def test_poly_filter_formats_as_lat_lon_pairs():
    polygon = route_buffer([ROUTE], radius_m=500)
    poly = poly_filter(polygon)
    parts = poly.split(" ")
    assert len(parts) % 2 == 0
    # first pair should look like plausible lat/lon, not lon/lat
    lat, lon = float(parts[0]), float(parts[1])
    assert 47 < lat < 49
    assert 7 < lon < 9


def test_long_route_buffer_stays_within_vertex_budget():
    polygon = route_buffer([LONG_WIGGLY_ROUTE], radius_m=500)
    assert len(polygon.exterior.coords) <= 150


def test_simplify_skips_polygons_already_under_budget():
    # A plain two-point buffer has far fewer vertices than the budget;
    # simplifying it anyway would only add pointless distortion.
    line = LineString([(0, 0), (1000, 1000)])
    buffered = line.buffer(100, cap_style="round", join_style="round")
    assert _simplify_to_vertex_budget(buffered, radius_m=100) is buffered


def test_utm_epsg_picks_zone_32n_for_southwest_germany():
    # Freiburg-ish coordinates, squarely zone 32N.
    assert utm_epsg(ROUTE) == 32632


def test_utm_epsg_picks_zone_33n_for_eastern_germany():
    dresden_ish = [Point(51.0, 13.7), Point(51.1, 13.8)]
    assert utm_epsg(dresden_ish) == 32633


def test_utm_epsg_follows_point_majority_across_a_zone_boundary():
    # Mostly in zone 32 (up to 12°E), a handful of points just into zone 33.
    points = [Point(48.0, 7.0 + i * 0.1) for i in range(55)] + [
        Point(48.0, 12.5 + i * 0.1) for i in range(5)
    ]
    assert utm_epsg(points) == 32632


def test_utm_epsg_picks_southern_hemisphere_zone():
    santiago_ish = [Point(-33.4, -70.6), Point(-33.5, -70.7)]
    assert utm_epsg(santiago_ish) == 32719


def test_far_end_of_long_route_stays_geodesically_accurate():
    # ~600km, north-east, crossing a UTM zone boundary along the way: long
    # enough that a projection with its scale centered elsewhere would drift
    # by the time you reach either end.
    long_route = [Point(47.0 + i * (5.0 / 200), 7.0 + i * (6.0 / 200)) for i in range(201)]
    radius_m = 100
    polygon = route_buffer([long_route], radius_m=radius_m)

    geod = Geod(ellps="WGS84")
    far_end = long_route[-1]

    def true_distance_to_far_end(lat: float, lon: float) -> float:
        _, _, distance = geod.inv(far_end.lon, far_end.lat, lon, lat)
        return distance

    inside_lat = far_end.lat + (radius_m - 20) / METERS_PER_DEGREE_LAT
    assert true_distance_to_far_end(inside_lat, far_end.lon) < radius_m
    assert polygon.contains(ShapelyPoint(far_end.lon, inside_lat))

    outside_lat = far_end.lat + (radius_m + 100) / METERS_PER_DEGREE_LAT
    assert true_distance_to_far_end(outside_lat, far_end.lon) > radius_m
    assert not polygon.contains(ShapelyPoint(far_end.lon, outside_lat))


def test_simplify_tolerance_scales_with_radius():
    # A deliberately complex line so simplification actually has to kick in.
    line = LineString([(i * 10, (i % 2) * 30) for i in range(400)])
    buffered = line.buffer(100, cap_style="round", join_style="round")
    simplified = _simplify_to_vertex_budget(buffered, radius_m=100, max_vertices=50)

    # A fixed 50m tolerance (the previous behaviour) on a 100m search radius
    # can bulge the boundary out by close to half the radius, exactly what
    # let POIs well outside the requested distance turn up in results. The
    # radius-scaled tolerance should stay far tighter than that.
    deviation = simplified.hausdorff_distance(buffered)
    assert deviation < 20


def test_chunk_by_distance_keeps_a_short_route_as_one_chunk():
    short_route = [Point(48.0, 8.0), Point(48.001, 8.001), Point(48.002, 8.002)]
    chunks = chunk_by_distance(short_route, max_chunk_m=80_000)
    assert chunks == [short_route]


def test_chunk_by_distance_splits_a_long_route_with_overlapping_boundaries():
    # ~500km north, comfortably more than six 80km chunks.
    long_route = [Point(45.0 + i * 0.05, 8.0) for i in range(101)]
    chunks = chunk_by_distance(long_route, max_chunk_m=80_000)

    assert len(chunks) > 1
    # every point is covered by some chunk, and consecutive chunks share
    # exactly their boundary point so nothing between them is skipped
    for a, b in zip(chunks, chunks[1:]):
        assert a[-1] == b[0]

    geod = Geod(ellps="WGS84")
    for chunk in chunks[:-1]:
        lons = [p.lon for p in chunk]
        lats = [p.lat for p in chunk]
        _, _, dists = geod.inv(lons[:-1], lats[:-1], lons[1:], lats[1:])
        # a chunk stops as soon as it crosses the budget, so it can overshoot
        # by at most one point-to-point step, never come in far short of it
        assert sum(dists) >= 80_000


def test_chunk_by_distance_handles_trivial_inputs():
    assert chunk_by_distance([], max_chunk_m=1000) == []
    single = [Point(48.0, 8.0)]
    assert chunk_by_distance(single, max_chunk_m=1000) == [single]


def test_segment_gap_is_not_bridged_into_the_buffer():
    # Two segments ~100km apart: a paused-and-resumed recording, not a
    # continuous ride. A point sitting on the straight line between them
    # (e.g. a gas station where the rider stopped) must not be treated as
    # near the route just because it's near that imaginary connector.
    first_segment = [Point(48.0, 8.0), Point(48.01, 8.01)]
    second_segment = [Point(49.0, 9.0), Point(49.01, 9.01)]

    polygon = route_buffer([first_segment, second_segment], radius_m=100)

    # Roughly the midpoint of the straight line connecting the two segments,
    # nowhere near either actual segment.
    midpoint = ShapelyPoint(8.505, 48.505)
    assert not polygon.contains(midpoint)

    # Sanity check: the buffer still covers the segments themselves.
    assert polygon.contains(ShapelyPoint(8.0, 48.0))
    assert polygon.contains(ShapelyPoint(9.0, 49.0))


# Two segments of about 1112 m each, due north.
TWO_SEGMENTS = [
    [Point(48.0, 8.0), Point(48.005, 8.0), Point(48.01, 8.0)],
    [Point(48.01, 8.0), Point(48.02, 8.0)],
]


def test_trim_route_keeps_the_part_between_the_skipped_start_and_end():
    total = route_length_m(TWO_SEGMENTS)
    trimmed = trim_route(TWO_SEGMENTS, skip_start_m=0.1 * total, skip_end_m=0.05 * total)

    assert route_length_m(trimmed) == pytest.approx(0.85 * total, rel=1e-3)
    assert trimmed[0][0].lat == pytest.approx(48.002, abs=1e-5)
    assert trimmed[-1][-1].lat == pytest.approx(48.019, abs=1e-5)


def test_trim_route_drops_a_segment_that_lies_wholly_in_the_skipped_start():
    total = route_length_m(TWO_SEGMENTS)
    trimmed = trim_route(TWO_SEGMENTS, skip_start_m=0.6 * total, skip_end_m=0)

    assert len(trimmed) == 1
    assert trimmed[0][-1] == Point(48.02, 8.0)


def test_trim_route_without_skipping_keeps_the_route():
    assert trim_route(TWO_SEGMENTS, 0, 0) == TWO_SEGMENTS


def test_trim_route_skipping_everything_leaves_nothing():
    assert trim_route(TWO_SEGMENTS, 2000, 1000) == []


def test_corridor_boxes_cover_the_whole_radius_around_the_track():
    geod = Geod(ellps="WGS84")
    boxes = corridor_boxes([LONG_WIGGLY_ROUTE], radius_m=800)

    assert len(boxes) > 10
    for p in LONG_WIGGLY_ROUTE[::25]:
        for bearing in range(0, 360, 45):
            lon, lat, _ = geod.fwd(p.lon, p.lat, bearing, 799)
            assert any(s <= lat <= n and w <= lon <= e for s, w, n, e in boxes)


def test_clip_near_keeps_a_long_straight_line_passing_by():
    # Neither end is anywhere near the point, the line between them is.
    segments = [[Point(48.0, 8.0), Point(48.0, 9.0), Point(49.0, 9.0), Point(49.0, 9.5)]]
    assert clip_near(segments, [Point(48.0001, 8.5)], margin_m=50) == [[Point(48.0, 8.0), Point(48.0, 9.0)]]


def test_clip_near_splits_a_track_that_comes_by_twice():
    there = [Point(48.0, 8.0 + i / 100) for i in range(11)]
    back = [Point(48.0005, p.lon) for p in reversed(there)]
    parts = clip_near([there + back], [Point(48.0, 8.0)], margin_m=100)
    assert len(parts) == 2
