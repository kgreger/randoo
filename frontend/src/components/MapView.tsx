import { useEffect, useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useTranslation } from "react-i18next";
import {
  LngLatBounds,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  Popup,
  setWorkerUrl,
  type GeoJSONSource,
  type IControl,
} from "maplibre-gl";
import type { TFunction } from "i18next";
import { Clock, type LucideIcon } from "lucide-react";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import type { LatLon, RouteWaypoint } from "../lib/gpxPreview";
import type { Poi } from "../lib/api";
import { buildHoursPanel } from "../lib/hoursChart";
import { setMapLanguage } from "../lib/mapLanguage";
import { poiBadges } from "../lib/poiBadges";
import { popupContent } from "../lib/popupContent";
import { WAYPOINT_TYPE, categoryById, pointTypeById } from "../lib/categories";
import type { SupportedLanguage } from "../i18n";

// MapLibre looks for its worker next to its own module, which is not where the
// bundler puts it; this points it at the copy the bundler emits.
setWorkerUrl(maplibreWorkerUrl);

// The vector basemap, the same OpenFreeMap style the iOS app uses. Kept in
// configuration so the tile source can be swapped (Stadia, a self-hosted
// Protomaps server) without touching the code. The style brings its own
// attribution (OpenFreeMap, OpenMapTiles, OpenStreetMap).
const MAP_STYLE_URL = import.meta.env.VITE_MAP_STYLE_URL || "https://tiles.openfreemap.org/styles/dark";

// Zoom levels are MapLibre's (512 px tiles), one less than the same view in
// Leaflet or on osm.org.
const DEFAULT_ZOOM = 11;
const MAX_ZOOM = 18;
// Close enough to make out individual streets, without zooming in so far
// that the point of the search radius (context around the POI) is lost.
const FOCUS_ZOOM = 15;
const FIT_PADDING = 40;

// Colours of the drawn lines, as in the iOS app: the route in coral with a
// soft halo, the paths to the points in amber.
const ROUTE_COLOR = "#ff8f6b";
const CONNECTOR_COLOR = "#ffbd6b";

// A pulse plays once per click - long enough to read as deliberate feedback,
// short enough that clicking several cards in a row doesn't leave a trail of
// still-animating markers.
const PULSE_DURATION_MS = 900;

// Where to look, by the id of a found point or of a file waypoint; the nonce
// makes asking for the same one twice count as a new request.
export interface FocusRequest {
  id: string;
  lat: number;
  lon: number;
  nonce: number;
}

interface Props {
  route: LatLon[][];
  pois: Poi[];
  waypoints?: RouteWaypoint[];
  // Types given by hand, by point or waypoint id; they change the icon.
  typeOverrides?: Record<string, string>;
  excludedIds?: Set<string>;
  // Draws unticked points not at all, instead of faded, so gaps in what is
  // actually going into the export read at a glance.
  hideExcluded?: boolean;
  onToggleHideExcluded?: () => void;
  focusRequest?: FocusRequest | null;
  hoveredId?: string | null;
  selectedId?: string | null;
  onSelectPoi?: (poi: Poi) => void;
  onSelectWaypoint?: (waypoint: RouteWaypoint) => void;
}

// What a point's marker was drawn from, to tell whether it can stay.
interface DrawnPoi {
  marker: Marker;
  poi: Poi;
  look: string;
}

// Whether two versions of a point differ at most in the path to it. That is
// all a batch of routed paths changes, and the marker shows none of it.
function samePoint(a: Poi, b: Poi): boolean {
  if (a === b) return true;
  const rest = ({ meeting_point: _point, connector_path: _path, is_routed: _routed, ...point }: Poi) => point;
  const before = rest(a);
  const after = rest(b);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof typeof before>;
  return [...keys].every((key) => before[key] === after[key]);
}

// The marker elements keep the class names the stylesheet already knows; the
// type and state classes on the outer element, the dot inside it.
function poiMarkerElement(poi: Poi, excluded: boolean, typeId: string): HTMLElement {
  const Icon = (pointTypeById(typeId) ?? categoryById(poi.category_id))?.icon;
  const iconSvg = Icon ? renderToStaticMarkup(<Icon size={11} strokeWidth={2.4} aria-hidden="true" />) : "";
  const element = document.createElement("div");
  element.className = `poi-marker ${excluded ? "excluded" : ""} type-${typeId}`;
  element.innerHTML = `<div class="poi-marker-dot">${iconSvg}</div>`;
  return element;
}

function waypointMarkerElement(typeId: string, excluded: boolean): HTMLElement {
  const Icon = (pointTypeById(typeId) ?? WAYPOINT_TYPE).icon;
  const element = document.createElement("div");
  element.className = `waypoint-marker ${excluded ? "excluded" : ""} type-${typeId}`;
  element.innerHTML = `<div class="waypoint-marker-dot">${renderToStaticMarkup(<Icon size={12} strokeWidth={2.4} aria-hidden="true" />)}</div>`;
  return element;
}

function iconMarkup(Icon: LucideIcon | undefined, size: number): string | null {
  return Icon ? renderToStaticMarkup(<Icon size={size} strokeWidth={2.2} aria-hidden="true" />) : null;
}

const CLOCK_MARKUP = renderToStaticMarkup(<Clock size={12} strokeWidth={2.2} aria-hidden="true" />);

// The popup is as wide as its content wants within these bounds; with the week
// chart it needs room for the bars and the times beside them.
interface PopupWidth {
  minWidth: number;
  maxWidth: number;
}
const POPUP_WIDTH: PopupWidth = { minWidth: 230, maxWidth: 320 };
const POPUP_WIDTH_WIDE: PopupWidth = { minWidth: 320, maxWidth: 380 };
// How far above the point a popup's tip sits, clear of the marker.
const POPUP_OFFSET_POI = 12;
const POPUP_OFFSET_WAYPOINT = 13;

// The filter panel floats over the map's left edge, above the popups, so a popup
// that opens under it is half hidden. The map is panned to bring a popup into
// view; this is how much of the left side (or of the top, see below) it must keep
// clear. Read when the popup opens, since the panel can be folded by then.
const POPUP_PAN_MARGIN = 28;
function panelClearance(map: MapLibreMap): [number, number] {
  const clear: [number, number] = [POPUP_PAN_MARGIN, POPUP_PAN_MARGIN];
  const panel = map.getContainer().closest(".map-panel")?.querySelector<HTMLElement>(".controls-panel");
  if (!panel) return clear;
  const panelBox = panel.getBoundingClientRect();
  const mapBox = map.getContainer().getBoundingClientRect();
  // Folded to its button, or spanning the map along the top edge on a narrow
  // screen: keep clear of it from above. Open as a side panel: from the left.
  if (panelBox.width < 120 || panelBox.width > mapBox.width * 0.6) {
    clear[1] = Math.max(clear[1], panelBox.bottom - mapBox.top + 12);
  } else {
    clear[0] = Math.max(clear[0], panelBox.right - mapBox.left + 16);
  }
  return clear;
}

// Pans the map just enough that the whole popup shows, clear of the panel.
function panPopupIntoView(map: MapLibreMap, popup: Popup): void {
  const element = popup.getElement();
  if (!element) return;
  const box = element.getBoundingClientRect();
  const mapBox = map.getContainer().getBoundingClientRect();
  const [clearLeft, clearTop] = panelClearance(map);
  let dx = 0;
  let dy = 0;
  if (box.right > mapBox.right - POPUP_PAN_MARGIN) dx = box.right - (mapBox.right - POPUP_PAN_MARGIN);
  if (box.left - dx < mapBox.left + clearLeft) dx = box.left - (mapBox.left + clearLeft);
  if (box.bottom > mapBox.bottom - POPUP_PAN_MARGIN) dy = box.bottom - (mapBox.bottom - POPUP_PAN_MARGIN);
  if (box.top - dy < mapBox.top + clearTop) dy = box.top - (mapBox.top + clearTop);
  if (dx !== 0 || dy !== 0) map.panBy([dx, dy]);
}

// A popup's content gets the width it may take: on a phone the map is
// narrower than the popup would like to be.
const POPUP_FRAME = 34; // the popup's own padding and border around its content
function sizePopupContent(map: MapLibreMap, content: HTMLElement, width: PopupWidth): HTMLElement {
  const room = map.getContainer().clientWidth - 2 * 16 - POPUP_FRAME;
  content.style.minWidth = `${Math.min(width.minWidth, room)}px`;
  content.style.maxWidth = `${Math.min(width.maxWidth, room)}px`;
  return content;
}

// What a found point shows when it is clicked: its type, how far it is from
// the route and where along it, the same notes as on its list card, and the
// opening hours.
function poiPopup(poi: Poi, typeId: string, t: TFunction, language: string): HTMLElement {
  const type = pointTypeById(typeId) ?? categoryById(poi.category_id);
  const typeLabel = pointTypeById(typeId) ? t(`categories.${typeId}`) : poi.category_id;
  const hours = buildHoursPanel(poi, t, language);
  // A place where hours usually matter and none are mapped says so, instead of
  // leaving the question open.
  const section = hours
    ? { title: t("hours.title"), iconSvg: CLOCK_MARKUP, body: hours }
    : categoryById(poi.category_id)?.hours === true
      ? { title: t("hours.title"), iconSvg: CLOCK_MARKUP, body: t("poiList.hoursUnknownHint"), muted: true }
      : null;
  return popupContent({
    title: poi.name ?? typeLabel,
    subtitle: poi.name ? typeLabel : null,
    iconSvg: iconMarkup(type?.icon, 17),
    facts: [
      t("poiList.metaKm", { km: (poi.distance_along_route_m / 1000).toFixed(1) }),
      t("map.popupDistance", { distance: Math.round(poi.distance_to_route_m) }),
    ],
    badges: poiBadges(poi).map((badge) => ({ label: t(`badges.${badge}`), className: `poi-badge-${badge}` })),
    section,
  });
}

// A waypoint the file came with: its name and type, and the description it
// carried.
function waypointPopup(waypoint: RouteWaypoint, typeId: string, t: TFunction): HTMLElement {
  const typeLabel = t(`categories.${typeId}`);
  return popupContent({
    title: waypoint.name ?? typeLabel,
    subtitle: waypoint.name ? typeLabel : null,
    iconSvg: iconMarkup((pointTypeById(typeId) ?? WAYPOINT_TYPE).icon, 17),
    description: waypoint.description,
  });
}

const EYE_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
  '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
  '<path d="M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6C3.7 8.5 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 4.4-1"/>' +
  '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2M3 3l18 18"/></svg>';

export function MapView({
  route,
  pois,
  waypoints = [],
  typeOverrides = {},
  excludedIds,
  hideExcluded = false,
  onToggleHideExcluded,
  focusRequest,
  hoveredId,
  selectedId,
  onSelectPoi,
  onSelectWaypoint,
}: Props) {
  const { t, i18n } = useTranslation();
  const mapLanguage = (i18n.resolvedLanguage ?? "en") as SupportedLanguage;
  // Read once the style arrives, which can be after a change of language.
  const labelsReadyRef = useRef(false);
  const mapLanguageRef = useRef(mapLanguage);
  mapLanguageRef.current = mapLanguage;
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  // The route and the paths to the points are drawn by MapLibre itself, as
  // GeoJSON sources. Their data is kept here too, so whatever arrives before
  // the style has loaded is drawn once it has. Two separate sources, not one:
  // redrawing the paths (say, after a checkbox toggle) must never touch the
  // route, or fitBounds below would re-run and snap the view back out of
  // whatever the rider just focused in on.
  const styleLoadedRef = useRef(false);
  const routeDataRef = useRef<GeoJSON.FeatureCollection>(EMPTY_COLLECTION);
  const connectorDataRef = useRef<GeoJSON.FeatureCollection>(EMPTY_COLLECTION);
  // Looked up by id when the list is hovered or a card is clicked, so
  // those effects can touch one marker's element directly instead of
  // rebuilding all of them just to toggle a class.
  const markersRef = useRef<Map<string, DrawnPoi>>(new Map());
  const waypointMarkersRef = useRef<Map<string, Marker>>(new Map());
  // The one open popup, and the point it belongs to: clicking that point
  // again closes it, clicking another moves it.
  const popupRef = useRef<{ id: string; popup: Popup } | null>(null);
  // The button reads this at click time rather than closing over `route`
  // directly - it's created once, in the init effect below, while `route`
  // keeps changing on every render.
  const routeBoundsRef = useRef<LngLatBounds | null>(null);
  const fitButtonRef = useRef<HTMLButtonElement | null>(null);
  const hideButtonRef = useRef<HTMLButtonElement | null>(null);
  const onToggleHideExcludedRef = useRef(onToggleHideExcluded);
  onToggleHideExcludedRef.current = onToggleHideExcluded;
  // Read from inside the POI effect below instead of adding onSelectPoi to
  // its deps - the markers only need rebuilding when the POIs themselves
  // change, not on every render a new inline callback comes in.
  const onSelectPoiRef = useRef(onSelectPoi);
  onSelectPoiRef.current = onSelectPoi;
  const onSelectWaypointRef = useRef(onSelectWaypoint);
  onSelectWaypointRef.current = onSelectWaypoint;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    // Default view before a route is loaded. Fixed to Düsseldorf for now;
    // centering on the signed-in user's home location is a later step.
    const map = new MapLibreMap({
      container: containerRef.current,
      style: MAP_STYLE_URL,
      center: [6.7735, 51.2277],
      zoom: DEFAULT_ZOOM,
      maxZoom: MAX_ZOOM,
      // North stays up, as on a paper map: planning has no use for a turned or
      // tilted view, and a turned one is easy to get by accident on a trackpad.
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new NavigationControl({ showCompass: false }), "bottom-right");

    // A custom control next to the zoom buttons - only shown once a route
    // is loaded (toggled in the route effect below, not here, since that's
    // where the current route's bounds are actually known).
    const fitButton = mapButton(
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
        '<path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/>' +
        "</svg>",
    );
    fitButton.title = t("map.zoomToRoute");
    fitButton.setAttribute("aria-label", t("map.zoomToRoute"));
    fitButton.addEventListener("click", () => {
      if (routeBoundsRef.current) map.fitBounds(routeBoundsRef.current, { padding: FIT_PADDING });
    });
    map.addControl(new ButtonControl(fitButton), "bottom-right");
    fitButtonRef.current = fitButton;

    // Toggles whether unticked points are drawn at all; its icon and title
    // follow the current state (set in the effect below), and it only shows
    // once there are points.
    const hideButton = mapButton("");
    hideButton.addEventListener("click", () => onToggleHideExcludedRef.current?.());
    map.addControl(new ButtonControl(hideButton), "bottom-right");
    hideButtonRef.current = hideButton;

    // Before the first tiles are drawn, so no label shows in another language
    // first.
    map.on("style.load", () => {
      labelsReadyRef.current = true;
      setMapLanguage(map, mapLanguageRef.current);
    });

    map.on("load", () => {
      addRouteLayers(map, routeDataRef.current, connectorDataRef.current);
      styleLoadedRef.current = true;
    });

    // A click on the map itself, not on a point, closes the open popup.
    map.on("click", (event) => {
      const target = event.originalEvent.target as Element | null;
      if (target?.closest(".maplibregl-marker, .maplibregl-popup")) return;
      popupRef.current?.popup.remove();
    });

    mapRef.current = map;

    // The container's real size can settle after this runs (web fonts loading,
    // flex layout reflow), and MapLibre only watches the window on its own.
    const resizeObserver = new ResizeObserver(() => map.resize());
    resizeObserver.observe(containerRef.current);

    return () => {
      resizeObserver.disconnect();
      map.remove();
      mapRef.current = null;
      styleLoadedRef.current = false;
      labelsReadyRef.current = false;
      markersRef.current.clear();
      waypointMarkersRef.current.clear();
      popupRef.current = null;
    };
  }, []);

  // Opens the popup of a point, or closes it when it is already open.
  const togglePopup = useRef(
    (map: MapLibreMap, id: string, lngLat: [number, number], offset: number, width: PopupWidth, build: () => HTMLElement) => {
      const open = popupRef.current;
      if (open) {
        open.popup.remove();
        if (open.id === id) return;
      }
      const popup = new Popup({ offset, anchor: "bottom", closeOnClick: false, focusAfterOpen: false, maxWidth: "none" })
        .setLngLat(lngLat)
        .setDOMContent(sizePopupContent(map, build(), width))
        .addTo(map);
      popup.on("close", () => {
        if (popupRef.current?.popup === popup) popupRef.current = null;
      });
      popupRef.current = { id, popup };
      requestAnimationFrame(() => panPopupIntoView(map, popup));
    },
  ).current;

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // Each recorded segment gets its own line, never connected to the next:
    // a segment break is a real gap in the ride, not a road the rider took.
    const segments = route.filter((segment) => segment.length > 1);
    routeDataRef.current = {
      type: "FeatureCollection",
      features: segments.map((segment) => ({
        type: "Feature",
        properties: {},
        geometry: { type: "LineString", coordinates: segment.map(([lat, lon]) => [lon, lat]) },
      })),
    };
    if (styleLoadedRef.current) (map.getSource(ROUTE_SOURCE) as GeoJSONSource | undefined)?.setData(routeDataRef.current);

    if (segments.length > 0) {
      const bounds = new LngLatBounds();
      for (const segment of segments) for (const [lat, lon] of segment) bounds.extend([lon, lat]);
      map.fitBounds(bounds, { padding: FIT_PADDING, animate: false });
      routeBoundsRef.current = bounds;
    } else {
      routeBoundsRef.current = null;
    }

    setControlHidden(fitButtonRef.current, segments.length === 0);
  }, [route]);

  useEffect(() => {
    const map = mapRef.current;
    if (map && labelsReadyRef.current) setMapLanguage(map, mapLanguage);
  }, [mapLanguage]);

  // The fit button is built once, imperatively (not JSX) - it doesn't
  // re-render on its own when the language changes, so its title needs
  // reapplying here instead.
  useEffect(() => {
    const button = fitButtonRef.current;
    if (!button) return;
    button.title = t("map.zoomToRoute");
    button.setAttribute("aria-label", t("map.zoomToRoute"));
  }, [i18n.language, t]);

  useEffect(() => {
    const button = hideButtonRef.current;
    if (!button) return;
    const label = t(hideExcluded ? "map.showExcluded" : "map.hideExcluded");
    setControlHidden(button, pois.length === 0);
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(hideExcluded));
    button.innerHTML = hideExcluded ? EYE_OFF_ICON : EYE_ICON;
  }, [hideExcluded, pois.length, i18n.language, t]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // Markers that would look the same stay in place: with many hundred points,
    // building all of them again for every batch of routed paths kept a phone
    // busy the whole time.
    const drawnBefore = markersRef.current;
    const drawn = new Map<string, DrawnPoi>();
    const connectors: GeoJSON.Feature[] = [];

    for (const poi of pois) {
      // Faded, not hidden, for a POI the rider unchecked in the list - still
      // there to reconsider, just clearly not going into the export.
      const excluded = excludedIds?.has(poi.id) ?? false;
      if (excluded && hideExcluded) continue;

      // The path from the route to this POI: a straight beeline unless
      // is_routed says a real bike route was found for it instead. Dashed
      // for the beeline, since it's an approximation worth reading as one
      // (and doubles as a way to see where free-tier connectors land);
      // solid for a real routed path.
      if (poi.connector_path.length > 1) {
        connectors.push({
          type: "Feature",
          properties: { routed: poi.is_routed, opacity: 0.85 * (excluded ? 0.35 : 1) },
          geometry: { type: "LineString", coordinates: poi.connector_path.map(([lat, lon]) => [lon, lat]) },
        });
      }

      const typeId = typeOverrides[poi.id] ?? poi.category_id;
      const look = `${typeId}|${excluded}|${i18n.language}`;
      const before = drawnBefore.get(poi.id);
      if (before && before.look === look && samePoint(before.poi, poi)) {
        drawn.set(poi.id, before);
        drawnBefore.delete(poi.id);
        continue;
      }
      // Room for the week chart; a point without hours keeps the narrow popup.
      const width = poi.opening_hours || poi.hours_week ? POPUP_WIDTH_WIDE : POPUP_WIDTH;
      const element = poiMarkerElement(poi, excluded, typeId);
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        togglePopup(map, poi.id, [poi.lon, poi.lat], POPUP_OFFSET_POI, width, () =>
          poiPopup(poi, typeId, t, i18n.language),
        );
        onSelectPoiRef.current?.(poi);
      });
      const marker = new Marker({ element }).setLngLat([poi.lon, poi.lat]).addTo(map);
      drawn.set(poi.id, { marker, poi, look });
    }
    // What is left was not taken over: gone, or drawn anew above.
    for (const { marker } of drawnBefore.values()) marker.remove();
    markersRef.current = drawn;

    connectorDataRef.current = { type: "FeatureCollection", features: connectors };
    const drawConnectors = () => {
      if (!styleLoadedRef.current) return;
      (map.getSource(CONNECTOR_SOURCE) as GeoJSONSource | undefined)?.setData(connectorDataRef.current);
    };
    // New data makes the map redo every visible tile of the paths, which shows
    // as a hitch while it is being dragged or zoomed: wait until it rests.
    if (!map.isMoving()) {
      drawConnectors();
      return;
    }
    map.once("moveend", drawConnectors);
    return () => {
      map.off("moveend", drawConnectors);
    };
  }, [pois, excludedIds, hideExcluded, typeOverrides, i18n.language, t, togglePopup]);

  // The waypoints the file came with, drawn apart from the found points (a
  // flag in a light square) so they read as reference marks, not results.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    for (const marker of waypointMarkersRef.current.values()) marker.remove();
    waypointMarkersRef.current.clear();
    for (const waypoint of waypoints) {
      const excluded = excludedIds?.has(waypoint.id) ?? false;
      if (excluded && hideExcluded) continue;
      const typeId = typeOverrides[waypoint.id] ?? waypoint.fixedType ?? WAYPOINT_TYPE.id;
      const element = waypointMarkerElement(typeId, excluded);
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        togglePopup(map, waypoint.id, [waypoint.lon, waypoint.lat], POPUP_OFFSET_WAYPOINT, POPUP_WIDTH, () =>
          waypointPopup(waypoint, typeId, t),
        );
        onSelectWaypointRef.current?.(waypoint);
      });
      const marker = new Marker({ element }).setLngLat([waypoint.lon, waypoint.lat]).addTo(map);
      waypointMarkersRef.current.set(waypoint.id, marker);
    }
  }, [waypoints, excludedIds, hideExcluded, typeOverrides, i18n.language, t, togglePopup]);

  // Mirrors the hovered list card and the clicked-and-selected one on the
  // map, each with its own look: a hover follows the mouse, a selection stays
  // picked out until another point is chosen.
  useEffect(() => {
    const toggle = (id: string, marker: Marker) => {
      const element = marker.getElement();
      element.classList.toggle("hovered", id === hoveredId);
      element.classList.toggle("selected", id === selectedId);
    };
    for (const [id, { marker }] of markersRef.current) toggle(id, marker);
    for (const [id, marker] of waypointMarkersRef.current) toggle(id, marker);
  }, [hoveredId, selectedId, pois, waypoints, excludedIds, hideExcluded, typeOverrides]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusRequest) return;
    map.easeTo({ center: [focusRequest.lon, focusRequest.lat], zoom: Math.max(map.getZoom(), FOCUS_ZOOM) });

    const el = (markersRef.current.get(focusRequest.id)?.marker ?? waypointMarkersRef.current.get(focusRequest.id))?.getElement();
    if (!el) return;
    // Restart the animation even if it's already mid-pulse from a rapid
    // second click on the same card - a class that's already present
    // doesn't retrigger a CSS animation on its own.
    el.classList.remove("pulse");
    void el.offsetWidth;
    el.classList.add("pulse");
    const timer = window.setTimeout(() => el.classList.remove("pulse"), PULSE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [focusRequest]);

  return <div ref={containerRef} style={{ width: "100%", height: "100%" }} />;
}

const ROUTE_SOURCE = "route";
const CONNECTOR_SOURCE = "connectors";
const EMPTY_COLLECTION: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };

// The route and the paths to the points, on top of the basemap. The paths go
// over the route, as before; the points themselves are HTML markers above both.
function addRouteLayers(map: MapLibreMap, route: GeoJSON.FeatureCollection, connectors: GeoJSON.FeatureCollection): void {
  map.addSource(ROUTE_SOURCE, { type: "geojson", data: route });
  map.addSource(CONNECTOR_SOURCE, { type: "geojson", data: connectors });
  const round = { "line-cap": "round", "line-join": "round" } as const;
  // A soft wide halo under the actual line: a plain thin stroke got lost
  // against the map, especially over busy areas.
  map.addLayer({
    id: "route-halo",
    type: "line",
    source: ROUTE_SOURCE,
    layout: round,
    paint: { "line-color": ROUTE_COLOR, "line-width": 10, "line-opacity": 0.28 },
  });
  map.addLayer({
    id: "route-line",
    type: "line",
    source: ROUTE_SOURCE,
    layout: round,
    paint: { "line-color": ROUTE_COLOR, "line-width": 5 },
  });
  map.addLayer({
    id: "connector-routed",
    type: "line",
    source: CONNECTOR_SOURCE,
    filter: ["==", ["get", "routed"], true],
    layout: round,
    paint: { "line-color": CONNECTOR_COLOR, "line-width": 3, "line-opacity": ["get", "opacity"] },
  });
  map.addLayer({
    id: "connector-beeline",
    type: "line",
    source: CONNECTOR_SOURCE,
    filter: ["!=", ["get", "routed"], true],
    paint: {
      "line-color": CONNECTOR_COLOR,
      "line-width": 2,
      "line-opacity": ["get", "opacity"],
      // In line widths: short dashes with wide gaps, read as dots.
      "line-dasharray": [1, 3],
    },
  });
}

// A round map button in the look of the zoom buttons.
function mapButton(innerHTML: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "map-fit-route-btn";
  button.innerHTML = innerHTML;
  return button;
}

// Shows or hides a button together with the control box around it, so a
// hidden one leaves no gap in the column of controls.
function setControlHidden(button: HTMLButtonElement | null, hidden: boolean): void {
  if (!button) return;
  button.hidden = hidden;
  if (button.parentElement) button.parentElement.hidden = hidden;
}

class ButtonControl implements IControl {
  private container: HTMLElement | null = null;
  constructor(private readonly button: HTMLButtonElement) {}
  onAdd(): HTMLElement {
    const container = document.createElement("div");
    container.className = "maplibregl-ctrl map-button-ctrl";
    container.hidden = this.button.hidden;
    container.append(this.button);
    this.container = container;
    return container;
  }
  onRemove(): void {
    this.container?.remove();
    this.container = null;
  }
}
