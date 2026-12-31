import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, ChevronUp, Menu, SlidersHorizontal, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AccountControl } from "./components/AccountControl";
import { AccountDialog } from "./components/AccountDialog";
import { DeleteAccountDialog } from "./components/DeleteAccountDialog";
import { CategoryFilter } from "./components/CategoryFilter";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { ExportNameDialog } from "./components/ExportNameDialog";
import { SplitExportDialog } from "./components/SplitExportDialog";
import { LegalLinks } from "./components/LegalLinks";
import { PlansDialog } from "./components/PlansDialog";
import { PoiList } from "./components/PoiList";
import { SavePlanDialog } from "./components/SavePlanDialog";
import { SignInDialog } from "./components/SignInDialog";
import { SUPPORTED_LANGUAGES, type SupportedLanguage } from "./i18n";
import {
  analyzeRoute,
  ApiError,
  exportGpx,
  exportGpxParts,
  PointLimitError,
  routeConnectors,
  type Poi,
  type RoutedConnector,
} from "./lib/api";
import { routeEndsFromUser } from "./lib/routeEnds";
import { DEFAULT_CATEGORY_IDS, GROUPS, knownCategoryIds, toggleGroupSelection } from "./lib/categories";
import { defaultCategoriesFromUser, hasSavedDefaultCategories } from "./lib/defaultCategories";
import { positionOnRoute, routeLengthM } from "./lib/geo";
import { isStackedLayout } from "./lib/layout";
import { parseGpxCourseName, parseGpxPreview, parseGpxWaypoints, type LatLon, type RouteWaypoint } from "./lib/gpxPreview";
import { deviceFromUser } from "./lib/devices";
import { fileBaseName } from "./lib/fileName";
import { countProperties, poiProperties, propertyKey } from "./lib/poiProperties";
import { countTypes, isControlPoi, poiTypeId } from "./lib/pointTypes";
import { createPlan, updatePlan, type LoadedPlan, type PlanSummary } from "./lib/plans";
import { supabase } from "./lib/supabase";
import { useAuth } from "./lib/useAuth";
import { useCanSavePlans } from "./lib/useTier";
import type { FocusRequest } from "./components/MapView";
import logoUrl from "./assets/randoo-logo.svg";

// MapLibre is the largest part of the bundle by far; loaded on its own, the
// rest of the page can show while the map is still coming.
const MapView = lazy(() => import("./components/MapView").then((module) => ({ default: module.MapView })));

// Comparable form of what a plan stores, for telling saved results from
// changed ones.
function resultsSignature(state: {
  poiIds: string[];
  excludedIds: string[];
  hideExcluded: boolean;
  categoryIds: string[];
  radiusM: number;
  typeOverrides: Record<string, string>;
}): string {
  return JSON.stringify([
    state.poiIds,
    [...state.excludedIds].sort(),
    state.hideExcluded,
    [...state.categoryIds].sort(),
    state.radiusM,
    Object.entries(state.typeOverrides).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

// How close, in degrees, a file waypoint has to be to the first or last point
// of the route to count as sitting exactly on it (about 10 cm, which only
// absorbs differences in how the coordinates were written down).
const SAME_POINT_DEG = 1e-6;

// The start and the end of the route as points of their own, each one only
// when no waypoint of the file sits exactly on it: such a waypoint already
// marks the place and follows the usual rules for file waypoints.
function routeEndPoints(
  route: LatLon[][],
  waypoints: RouteWaypoint[],
  labels: { start: string; end: string },
): RouteWaypoint[] {
  const segments = route.filter((segment) => segment.length > 1);
  if (segments.length === 0) return [];
  const start = segments[0][0];
  const lastSegment = segments[segments.length - 1];
  const end = lastSegment[lastSegment.length - 1];

  const covered = (point: LatLon) =>
    waypoints.some((w) => Math.abs(w.lat - point[0]) <= SAME_POINT_DEG && Math.abs(w.lon - point[1]) <= SAME_POINT_DEG);
  const make = (id: string, name: string, point: LatLon): RouteWaypoint => ({
    id,
    name,
    description: null,
    lat: point[0],
    lon: point[1],
    fixedType: "control",
  });

  const points: RouteWaypoint[] = [];
  if (!covered(start)) points.push(make("route:start", labels.start, start));
  if (!covered(end)) points.push(make("route:end", labels.end, end));
  return points;
}

// Points per routing request. Each point takes several BRouter calls, so
// this keeps one request well within the reverse proxy's timeout.
const ROUTE_BATCH = 20;
// How long to wait before asking for a batch again that failed for a passing
// reason. Together longer than the ten seconds after which a server that takes
// six requests a minute lets the next one through.
const ROUTE_RETRY_DELAYS_MS = [2000, 5000, 10000, 15000];

// Too many requests, a server that is busy or restarting, or no connection
// for a moment (fetch itself throws then) - not a refusal that would stay one.
function isPassingFailure(err: unknown): boolean {
  return err instanceof ApiError ? [429, 502, 503, 504].includes(err.status) : err instanceof TypeError;
}

const NO_PATHS: ReadonlyMap<string, RoutedConnector> = new Map();
const IDEAS_URL = import.meta.env.VITE_IDEAS_URL as string | undefined;

export default function App() {
  const { t, i18n } = useTranslation();
  const { user, recoveryMode, clearRecoveryMode } = useAuth();
  const skippedEnds = routeEndsFromUser(user?.user_metadata);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [routeName, setRouteName] = useState<string | null>(null);
  const [route, setRoute] = useState<LatLon[][]>([]);
  // The points as found or loaded, and the routed paths that come in for them
  // batch by batch. Kept apart so a batch only concerns the map: the list shows
  // no paths, and drawing its many cards again each time kept a phone busy.
  const [foundPois, setFoundPois] = useState<Poi[]>([]);
  const [routedPaths, setRoutedPaths] = useState<ReadonlyMap<string, RoutedConnector>>(NO_PATHS);
  const pois = useMemo(
    () =>
      routedPaths.size === 0
        ? foundPois
        : foundPois.map((poi) => {
            const path = routedPaths.get(poi.id);
            return path ? { ...poi, ...path } : poi;
          }),
    [foundPois, routedPaths],
  );
  // Every point the rider unticked for this route, not only those in the
  // current results: a search that finds one again restores its state, and a
  // saved plan keeps them all. Cleared when another route is loaded.
  const [excludedPoiIds, setExcludedPoiIds] = useState(new Set<string>());
  // Types the rider gave points by hand (point or waypoint id -> type id),
  // remembered like the unticked points; the point itself keeps its original
  // type, so removing the entry restores it. Cleared with a new route.
  const [typeOverrides, setTypeOverrides] = useState<Record<string, string>>({});
  // A found point whose type is about to change, waiting for confirmation.
  const [pendingTypeChange, setPendingTypeChange] = useState<{ poi: Poi; typeId: string } | null>(null);
  // Waypoints the loaded file already has, shown for orientation next to the
  // found points.
  const [waypoints, setWaypoints] = useState<RouteWaypoint[]>([]);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  const [hoveredPoiId, setHoveredPoiId] = useState<string | null>(null);
  const [selectedPoiId, setSelectedPoiId] = useState<string | null>(null);
  const [selectedCategories, setSelectedCategories] = useState(() => new Set<string>(DEFAULT_CATEGORY_IDS));
  // Whether the rider has picked kinds of place themselves yet, and how the
  // last attempt to save the selection as their default went.
  const selectionTouched = useRef(false);
  const [defaultStatus, setDefaultStatus] = useState<"idle" | "saved" | "reset" | "error">("idle");
  const [radiusM, setRadiusM] = useState(500);
  const [loading, setLoading] = useState(false);
  const [searchElapsedS, setSearchElapsedS] = useState(0);
  const [exporting, setExporting] = useState(false);
  // The name suggested for the export while the rider is asked for one.
  const [exportName, setExportName] = useState<string | null>(null);
  const [pointLimit, setPointLimit] = useState<{
    coursePoints: number;
    limit: number;
    parts: number;
    courseName: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [hideExcluded, setHideExcluded] = useState(false);
  // The types whose points are hidden from list and map, and the properties of a
  // type (see propertyKey). A view only: it changes neither the selection nor
  // the export.
  const [hiddenTypes, setHiddenTypes] = useState(new Set<string>());
  const [hiddenProperties, setHiddenProperties] = useState(new Set<string>());
  // Set while the rider is asked to confirm a search that drops points
  // already found, with how many of each category would go.
  const [searchWarning, setSearchWarning] = useState<{ categoryId: string; count: number }[] | null>(null);
  // A plan the rider picked while the current results are not saved, waiting
  // for the confirmation to replace them.
  const [pendingPlan, setPendingPlan] = useState<LoadedPlan | null>(null);
  // Same for choosing another route file.
  const [routeChangePending, setRouteChangePending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // What the shown results looked like when they were last saved or opened
  // as a plan (see resultsSignature), to tell unsaved results from saved ones.
  const [savedSignature, setSavedSignature] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  // Which saved route and plan the current results belong to, so a further
  // save can add a plan to the same route or overwrite the open plan.
  const [savedRouteId, setSavedRouteId] = useState<string | null>(null);
  const [openPlan, setOpenPlan] = useState<{ id: string; name: string } | null>(null);
  // Categories and radius the shown results were searched with; the filter
  // controls may have been changed since without searching again.
  const [searched, setSearched] = useState<{ categoryIds: string[]; radiusM: number } | null>(null);
  const canSavePlans = useCanSavePlans();
  const [filtersOpen, setFiltersOpen] = useState(true);
  const menuRef = useRef<HTMLDivElement>(null);
  const mapPanelRef = useRef<HTMLDivElement>(null);
  // A slow search (real Overpass round-trips can take tens of seconds) that
  // a rider re-runs before it finishes - a new category, say - must never
  // have its late answer overwrite the newer search's already-shown
  // results. Bumped at the start of every search; a response only gets
  // applied if it's still the most recent one requested.
  const searchRequestId = useRef(0);
  // Bumped whenever the points on screen are replaced (a new search, another
  // route or plan), so batches of an earlier search stop and never land on
  // points they weren't asked for.
  const routingRunId = useRef(0);
  const [routingProgress, setRoutingProgress] = useState<{ done: number; total: number } | null>(null);

  useEffect(() => {
    if (user && !recoveryMode) setSignInOpen(false);
  }, [user, recoveryMode]);

  useEffect(() => {
    if (recoveryMode) setSignInOpen(true);
  }, [recoveryMode]);

  useEffect(() => {
    if (!menuOpen) return;
    function handlePointerDown(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [menuOpen]);

  // Control points always stay: those the rider set by hand and all waypoints
  // of the file. One unticked before it became a control point, or in an older
  // plan, counts as ticked.
  const excludedIds = useMemo(() => {
    const ids = new Set(excludedPoiIds);
    for (const waypoint of waypoints) ids.delete(waypoint.id);
    for (const poi of foundPois) if (isControlPoi(poi, typeOverrides)) ids.delete(poi.id);
    return ids;
  }, [excludedPoiIds, waypoints, foundPois, typeOverrides]);
  const filterablePois = useMemo(
    () => foundPois.filter((poi) => !isControlPoi(poi, typeOverrides)),
    [foundPois, typeOverrides],
  );
  // The types present among the points, and which of them are hidden (a type
  // can disappear when points are re-typed, so only those present count).
  const typeCounts = useMemo(
    () => countTypes(filterablePois.map((poi) => poiTypeId(poi, typeOverrides))),
    [filterablePois, typeOverrides],
  );
  const propertyCounts = useMemo(() => countProperties(foundPois, typeOverrides), [foundPois, typeOverrides]);
  // Only what is present counts as hidden.
  const hiddenTypesNow = useMemo(
    () => new Set(typeCounts.map((entry) => entry.typeId).filter((typeId) => hiddenTypes.has(typeId))),
    [typeCounts, hiddenTypes],
  );
  const hiddenPropertiesNow = useMemo(
    () => new Set(propertyCounts.map((entry) => entry.key).filter((key) => hiddenProperties.has(key))),
    [propertyCounts, hiddenProperties],
  );
  // The points the filter hides.
  const filteredOutIds = useMemo(
    () =>
      new Set(
        filterablePois
          .filter(
            (poi) =>
              hiddenTypesNow.has(poiTypeId(poi, typeOverrides)) ||
              poiProperties(poi, typeOverrides).some((property) => hiddenPropertiesNow.has(propertyKey(poi.category_id, property))),
          )
          .map((poi) => poi.id),
      ),
    [filterablePois, typeOverrides, hiddenTypesNow, hiddenPropertiesNow],
  );
  // What the export and a saved plan leave out: unticked or filtered out.
  const leftOutIds = useMemo(() => Array.from(new Set([...excludedIds, ...filteredOutIds])), [excludedIds, filteredOutIds]);
  const mapPois = useMemo(() => pois.filter((poi) => !filteredOutIds.has(poi.id)), [pois, filteredOutIds]);

  // Closing or reloading the tab with unsaved results: the browser asks
  // first, with its own fixed wording. Accounts that cannot save plans are
  // asked too, they lose the same results.
  const unsavedResults = hasUnsavedResults();
  useEffect(() => {
    if (!unsavedResults) return;
    function warnBeforeLeaving(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [unsavedResults]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!user) {
      setAccountOpen(false);
      setDeleteOpen(false);
      setSaveOpen(false);
      setPlansOpen(false);
      setSavedRouteId(null);
      setOpenPlan(null);
    }
  }, [user]);

  // A search over Overpass can take from a couple of seconds to over a
  // minute - with no way to report real progress from a single
  // request/response, showing elapsed time at least confirms it's still
  // working, not stuck. Routing the connectors comes afterwards, with its
  // own count (see routeAll).
  useEffect(() => {
    if (!loading) return;
    setSearchElapsedS(0);
    const interval = window.setInterval(() => setSearchElapsedS((s) => s + 1), 1000);
    return () => window.clearInterval(interval);
  }, [loading]);

  // An account-level preference (set via AccountDialog's language switcher)
  // wins over whatever this browser had detected/stored on its own once at
  // sign-in - it's the whole point of persisting it on the account rather
  // than just locally. Applied once per login (tracked by user id), not on
  // every `user` update: a later manual switch updates `user_metadata`
  // asynchronously (and may not land at all, say the update call fails),
  // so re-applying it on every render would otherwise fight a rider's own
  // more recent choice and snap it back.
  const languageSyncedForUserId = useRef<string | null>(null);
  useEffect(() => {
    if (!user || languageSyncedForUserId.current === user.id) return;
    languageSyncedForUserId.current = user.id;
    const accountLanguage = user.user_metadata?.language as string | undefined;
    if (accountLanguage && (SUPPORTED_LANGUAGES as readonly string[]).includes(accountLanguage)) {
      if (accountLanguage !== i18n.language) i18n.changeLanguage(accountLanguage as SupportedLanguage);
    }
  }, [user, i18n]);

  // A signed-in rider's own default selection replaces Randoo's once per login,
  // unless they had already started picking kinds of place by then (see the
  // language sync above for why it is not re-applied on every user update).
  const defaultsSyncedForUserId = useRef<string | null>(null);
  useEffect(() => {
    if (!user || defaultsSyncedForUserId.current === user.id) return;
    defaultsSyncedForUserId.current = user.id;
    if (!selectionTouched.current) setSelectedCategories(new Set(defaultCategoriesFromUser(user.user_metadata)));
  }, [user]);

  // Picking the route that is already loaded changes nothing: no results are
  // dropped, no selection is lost.
  async function handlePickedFile(selected: File) {
    if (file && selected.size === file.size && (await selected.text()) === (await file.text())) {
      setNotice(t("app.sameRoute"));
      return;
    }
    handleFile(selected);
  }

  async function handleFile(selected: File) {
    stopRouting();
    setNotice(null);
    setFile(selected);
    setRouteName(selected.name.replace(/\.gpx$/i, ""));
    showPois([]);
    setExcludedPoiIds(new Set());
    setTypeOverrides({});
    setHideExcluded(false);
    setHiddenTypes(new Set());
    setHiddenProperties(new Set());
    setSelectedPoiId(null);
    setFiltersOpen(true);
    setSavedRouteId(null);
    setOpenPlan(null);
    setSavedSignature(null);
    setSearched(null);
    setError(null);
    setWaypoints([]);
    try {
      const [preview, fileWaypoints] = await Promise.all([parseGpxPreview(selected), parseGpxWaypoints(selected)]);
      setRoute(preview);
      setWaypoints(fileWaypoints);
    } catch {
      setError(t("app.errorGpxParse"));
      setRoute([]);
    }
  }

  function toggleCategory(id: string) {
    selectionTouched.current = true;
    setDefaultStatus("idle");
    setSelectedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleCategoryGroup(groupId: string) {
    const group = GROUPS.find((g) => g.id === groupId);
    if (!group) return;
    selectionTouched.current = true;
    setDefaultStatus("idle");
    setSelectedCategories((prev) => toggleGroupSelection(group, prev));
  }

  // The selection a signed-in rider starts every search with, kept on the
  // account like the language and the device.
  async function saveDefaultCategories() {
    if (!supabase || selectedCategories.size === 0) return;
    const { error } = await supabase.auth.updateUser({
      data: { default_categories: knownCategoryIds(selectedCategories) },
    });
    setDefaultStatus(error ? "error" : "saved");
  }

  async function resetDefaultCategories() {
    if (!supabase) return;
    const { error } = await supabase.auth.updateUser({ data: { default_categories: null } });
    if (!error) {
      selectionTouched.current = true;
      setSelectedCategories(new Set(DEFAULT_CATEGORY_IDS));
    }
    setDefaultStatus(error ? "error" : "reset");
  }

  // A search replaces the shown results, so points of a category that is no
  // longer selected would silently disappear: ask first.
  function requestSearch() {
    const dropped = new Map<string, number>();
    for (const poi of pois) {
      if (!selectedCategories.has(poi.category_id)) {
        dropped.set(poi.category_id, (dropped.get(poi.category_id) ?? 0) + 1);
      }
    }
    if (dropped.size === 0) {
      runSearch();
      return;
    }
    setSearchWarning(Array.from(dropped, ([categoryId, count]) => ({ categoryId, count })));
  }

  function toggleExcluded(id: string) {
    setExcludedPoiIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Ticks or unticks several points at once, as the list's range selection and
  // space bar do.
  function setExcluded(ids: string[], excluded: boolean) {
    setExcludedPoiIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (excluded) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  // Giving a found point another type is a bigger step than re-typing a point
  // from the file, so it asks first; going back to the original does not.
  function changePointType(id: string, typeId: string | null) {
    const poi = pois.find((candidate) => candidate.id === id);
    if (poi && typeId !== null) {
      setPendingTypeChange({ poi, typeId });
      return;
    }
    applyPointType(id, typeId);
  }

  function applyPointType(id: string, typeId: string | null) {
    setTypeOverrides((prev) => {
      const next = { ...prev };
      if (typeId === null) delete next[id];
      else next[id] = typeId;
      return next;
    });
  }

  function focusWaypoint(waypoint: RouteWaypoint) {
    if (waypoint.id === selectedPoiId) {
      setSelectedPoiId(null);
      return;
    }
    setSelectedPoiId(waypoint.id);
    setFocusRequest((prev) => ({ id: waypoint.id, lat: waypoint.lat, lon: waypoint.lon, nonce: (prev?.nonce ?? 0) + 1 }));
    if (isStackedLayout()) mapPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function focusPoi(poi: Poi) {
    // The nonce means clicking the same card twice in a row (say, after
    // panning away from it) re-centers the map both times - relying on the
    // poi object alone wouldn't re-trigger the effect the second time,
    // since it's the same reference as last render.
    // Clicking the selected point again clears the selection instead.
    if (poi.id === selectedPoiId) {
      setSelectedPoiId(null);
      return;
    }
    setFocusRequest((prev) => ({ id: poi.id, lat: poi.lat, lon: poi.lon, nonce: (prev?.nonce ?? 0) + 1 }));
    setSelectedPoiId(poi.id);
    // With the list below the map, the picked point would otherwise be
    // centered somewhere off-screen.
    if (isStackedLayout()) mapPanelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function runSearch() {
    if (!file || selectedCategories.size === 0) return;
    const requestId = ++searchRequestId.current;
    stopRouting();
    setLoading(true);
    setError(null);
    setHideExcluded(false);
    setFiltersOpen(false);
    try {
      // Sent along when there's a session, but search runs fine without one
      // too - this only ever upgrades a signed-in premium caller's results,
      // never gates the search itself the way export's sign-in does.
      const { data } = supabase ? await supabase.auth.getSession() : { data: { session: null } };
      const accessToken = data.session?.access_token;

      const results = await analyzeRoute(file, Array.from(selectedCategories), radiusM, skippedEnds, accessToken);
      // A newer search already started (and maybe already finished) while
      // this one was still in flight - its results are stale, showing them
      // now would silently undo whatever the rider is already looking at.
      if (requestId !== searchRequestId.current) return;
      showPois(results.pois);
      if (results.routing) routeAll(results.searchId, results.pois.map((poi) => poi.id));
      setHiddenTypes(new Set());
      setHiddenProperties(new Set());
      // The unticked points stay remembered (see excludedPoiIds), so a point
      // found again comes back unticked; only the highlighted one is reset.
      setSelectedPoiId(null);
      setSearched({ categoryIds: Array.from(selectedCategories), radiusM });
    } catch (err) {
      if (requestId !== searchRequestId.current) return;
      setError(requestErrorMessage(err, t("app.errorSearchFailed")));
    } finally {
      if (requestId === searchRequestId.current) setLoading(false);
    }
  }

  function showPois(next: Poi[]) {
    setFoundPois(next);
    setRoutedPaths(NO_PATHS);
  }

  function stopRouting() {
    routingRunId.current++;
    setRoutingProgress(null);
  }

  // Swaps the straight connectors for routed ones, a batch at a time in
  // route order, so no single request runs into the proxy's timeout and the
  // map fills in from the start of the route. A point BRouter finds no route
  // for keeps its straight line.
  async function routeAll(searchId: string, poiIds: string[]) {
    const runId = ++routingRunId.current;
    setRoutingProgress({ done: 0, total: poiIds.length });
    for (let start = 0; start < poiIds.length; start += ROUTE_BATCH) {
      const batch = poiIds.slice(start, start + ROUTE_BATCH);
      let routed: RoutedConnector[] | null = null;
      for (let attempt = 0; routed === null; attempt++) {
        try {
          // Fetched per batch: a long route can outlast the access token.
          const { data } = supabase ? await supabase.auth.getSession() : { data: { session: null } };
          routed = await routeConnectors(searchId, batch, data.session?.access_token);
        } catch (err) {
          if (runId !== routingRunId.current) return;
          if (attempt >= ROUTE_RETRY_DELAYS_MS.length || !isPassingFailure(err)) {
            setNotice(t("app.routingIncomplete"));
            setRoutingProgress(null);
            return;
          }
          await new Promise((resolve) => window.setTimeout(resolve, ROUTE_RETRY_DELAYS_MS[attempt]));
          if (runId !== routingRunId.current) return;
        }
      }
      if (runId !== routingRunId.current) return;
      const batchPaths = routed;
      setRoutedPaths((current) => {
        const next = new Map(current);
        for (const path of batchPaths) next.set(path.id, path);
        return next;
      });
      setRoutingProgress({ done: start + batch.length, total: poiIds.length });
    }
    if (runId === routingRunId.current) setRoutingProgress(null);
  }

  function requestErrorMessage(err: unknown, fallback: string): string {
    if (err instanceof ApiError && err.status === 413) return t("app.errorRequestTooLarge");
    return err instanceof Error ? err.message : fallback;
  }

  function currentSignature() {
    return resultsSignature({
      poiIds: pois.map((poi) => poi.id),
      excludedIds: Array.from(new Set([...excludedPoiIds, ...filteredOutIds])),
      hideExcluded,
      categoryIds: searched?.categoryIds ?? [],
      radiusM: searched?.radiusM ?? radiusM,
      typeOverrides,
    });
  }

  function handleSaveClick() {
    if (!user) {
      setSignInOpen(true);
    } else if (!canSavePlans) {
      setError(t("plans.premiumOnly"));
    } else {
      setSaveOpen(true);
    }
  }

  async function savePlan(name: string, asNew: boolean) {
    if (!file || !searched) return;
    const input = {
      name,
      categoryIds: searched.categoryIds,
      radiusM: searched.radiusM,
      pois,
      // A plan does not keep the filter, so what it hides is saved as unticked.
      excludedPoiIds: leftOutIds,
      hideExcluded,
      typeOverrides,
    };
    if (openPlan && !asNew) {
      await updatePlan(openPlan.id, input);
      setOpenPlan({ id: openPlan.id, name });
    } else {
      const saved = await createPlan(input, {
        id: savedRouteId,
        name: routeName ?? file.name,
        gpx: await file.text(),
        distanceM: distanceKm !== null ? distanceKm * 1000 : null,
      });
      setSavedRouteId(saved.routeId);
      setOpenPlan({ id: saved.planId, name });
    }
    setSavedSignature(currentSignature());
    setSaveOpen(false);
  }

  // Results that are shown but neither saved nor opened from a plan would be
  // lost by loading another plan or another route, so those ask first.
  function hasUnsavedResults() {
    return pois.length > 0 && currentSignature() !== savedSignature;
  }

  function requestRouteChange() {
    if (hasUnsavedResults()) setRouteChangePending(true);
    else fileInputRef.current?.click();
  }

  function requestOpenPlan(plan: LoadedPlan) {
    if (hasUnsavedResults()) {
      setPlansOpen(false);
      setPendingPlan(plan);
    } else {
      handleOpenPlan(plan);
    }
  }

  async function handleOpenPlan(plan: LoadedPlan) {
    const gpx = new File([plan.route.gpx], `${plan.route.name}.gpx`, { type: "application/gpx+xml" });
    handleFile(gpx);
    setRouteName(plan.route.name);
    showPois(plan.pois);
    setExcludedPoiIds(new Set(plan.excluded_poi_ids));
    setHideExcluded(plan.hide_excluded);
    setTypeOverrides(plan.type_overrides ?? {});
    selectionTouched.current = true;
    setSelectedCategories(new Set(knownCategoryIds(plan.category_ids)));
    setRadiusM(plan.radius_m);
    setSearched({ categoryIds: plan.category_ids, radiusM: plan.radius_m });
    setSavedRouteId(plan.route.id);
    setOpenPlan({ id: plan.id, name: plan.name });
    setSavedSignature(
      resultsSignature({
        poiIds: plan.pois.map((poi) => poi.id),
        excludedIds: plan.excluded_poi_ids,
        hideExcluded: plan.hide_excluded,
        categoryIds: plan.category_ids,
        radiusM: plan.radius_m,
        typeOverrides: plan.type_overrides ?? {},
      }),
    );
    setFiltersOpen(false);
    setPlansOpen(false);
  }

  function handlePlanDeleted(plan: PlanSummary, routeRemoved: boolean) {
    if (openPlan?.id === plan.id) setOpenPlan(null);
    if (routeRemoved && savedRouteId === plan.route.id) setSavedRouteId(null);
  }

  async function currentAccessToken(): Promise<string | null> {
    const { data } = supabase ? await supabase.auth.getSession() : { data: { session: null } };
    const accessToken = data.session?.access_token;
    if (!accessToken) setSignInOpen(true);
    return accessToken ?? null;
  }

  // Asks for the name first, starting from the one the route file carries.
  async function requestExport() {
    if (!file || !(await currentAccessToken())) return;
    setExportName((await parseGpxCourseName(file)) ?? routeName ?? file.name);
  }

  async function handleExport(courseName: string, ignorePointLimit = false) {
    if (!file) return;

    const accessToken = await currentAccessToken();
    if (!accessToken) return;

    setExporting(true);
    try {
      const blob = await exportGpx(
        file,
        pois,
        accessToken,
        courseName,
        leftOutIds,
        typeOverrides,
        deviceFromUser(user?.user_metadata),
        ignorePointLimit,
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${fileBaseName(courseName)}.gpx`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      if (err instanceof PointLimitError) {
        setPointLimit({
          coursePoints: err.coursePoints,
          limit: err.limit,
          parts: err.parts,
          courseName,
        });
      } else {
        setError(requestErrorMessage(err, t("app.errorExportFailed")));
      }
    } finally {
      setExporting(false);
    }
  }

  async function handleSplitExport(courseName: string) {
    const accessToken = await currentAccessToken();
    if (!file || !accessToken) throw new Error("not signed in");
    return exportGpxParts(
      file,
      pois,
      accessToken,
      courseName,
      leftOutIds,
      typeOverrides,
      deviceFromUser(user?.user_metadata),
    );
  }

  async function handleIdeas() {
    if (!IDEAS_URL) return;

    const { data } = supabase ? await supabase.auth.getSession() : { data: { session: null } };
    const session = data.session;
    if (!session) {
      setSignInOpen(true);
      return;
    }

    // Tokens travel in the fragment, not the query string, so they never
    // reach a server log or a Referer header - the idea portal reads them
    // client-side and immediately scrubs the URL.
    const url = new URL(IDEAS_URL);
    url.searchParams.set("project", "randoo");
    url.hash = `access_token=${session.access_token}&refresh_token=${session.refresh_token}`;
    window.open(url.toString(), "_blank", "noopener,noreferrer");
  }

  // The map redraws all its markers when the arrays it gets change identity,
  // and that closes an open popup. So what goes to the map is memoised and only
  // changes when its content does, not on every render (a click on a marker,
  // a hover over a list card).
  const startLabel = t("route.start");
  const endLabel = t("route.end");
  const routeEnds = useMemo(
    () => routeEndPoints(route, waypoints, { start: startLabel, end: endLabel }),
    [route, waypoints, startLabel, endLabel],
  );
  const shownWaypoints = useMemo(() => [...routeEnds, ...waypoints], [routeEnds, waypoints]);

  // Each waypoint with its place along the route, for the list's order.
  // The route's own start and end sit at 0 and at the full length, whatever
  // the projection says: on a loop the end lies on the start and would
  // otherwise come out at 0 km too.
  const waypointsOnRoute = useMemo(
    () =>
      shownWaypoints.map((waypoint) => {
        const position = positionOnRoute(route, [waypoint.lat, waypoint.lon]);
        if (waypoint.id === "route:start") return { ...waypoint, ...position, alongM: 0 };
        if (waypoint.id === "route:end") return { ...waypoint, ...position, alongM: routeLengthM(route) };
        return { ...waypoint, ...position };
      }),
    [route, shownWaypoints],
  );

  // One type, or null for everything at once: all shown becomes all hidden,
  // anything else all shown.
  function toggleType(typeId: string | null) {
    if (typeId === null) {
      const allShown = hiddenTypesNow.size === 0 && hiddenPropertiesNow.size === 0;
      setHiddenTypes(new Set(allShown ? typeCounts.map((entry) => entry.typeId) : []));
      setHiddenProperties(new Set());
      return;
    }
    const hidden = new Set(hiddenTypesNow);
    if (!hidden.delete(typeId)) hidden.add(typeId);
    setHiddenTypes(hidden);
  }

  function toggleProperty(key: string) {
    const hidden = new Set(hiddenPropertiesNow);
    if (!hidden.delete(key)) hidden.add(key);
    setHiddenProperties(hidden);
  }

  const hasRoute = route.some((segment) => segment.length > 1);
  const distanceKm = hasRoute ? routeLengthM(route) / 1000 : null;

  // Reused as it is while nothing it shows has changed, so routing progress and
  // incoming paths leave the list alone. The handlers it holds read no other
  // state than what is listed here.
  const poiList = useMemo(
    () => (
      <PoiList
        pois={foundPois}
        radiusM={radiusM}
        excludedIds={excludedIds}
        hideExcluded={hideExcluded}
        onToggleHideExcluded={() => setHideExcluded((hidden) => !hidden)}
        selectedId={selectedPoiId}
        onToggleExcluded={toggleExcluded}
        onSetExcluded={setExcluded}
        onSelectCursor={setSelectedPoiId}
        onFocusPoi={focusPoi}
        waypoints={waypointsOnRoute}
        onFocusWaypoint={focusWaypoint}
        typeOverrides={typeOverrides}
        onChangeType={changePointType}
        onHoverPoi={setHoveredPoiId}
        typeCounts={typeCounts}
        hiddenTypes={hiddenTypesNow}
        onToggleType={toggleType}
        propertyCounts={propertyCounts}
        hiddenProperties={hiddenPropertiesNow}
        onToggleProperty={toggleProperty}
        filteredOutIds={filteredOutIds}
      />
    ),
    [
      foundPois,
      waypointsOnRoute,
      radiusM,
      excludedIds,
      hideExcluded,
      selectedPoiId,
      typeOverrides,
      typeCounts,
      propertyCounts,
      hiddenTypesNow,
      hiddenPropertiesNow,
      filteredOutIds,
    ],
  );

  return (
    <div className="app">
      <input
        ref={fileInputRef}
        className="file-input"
        type="file"
        accept=".gpx"
        onChange={(e) => {
          const selected = e.target.files?.[0];
          // Cleared so picking the same file again still fires a change.
          e.target.value = "";
          if (selected) handlePickedFile(selected);
        }}
      />

      <div className="topbar">
        <div className="brand">
          <h1>
            <img className="brand-logo" src={logoUrl} alt={t("app.title")} />
          </h1>
          <span className="beta-badge">Beta</span>
          {IDEAS_URL && (
            <button className="feedback-link" onClick={handleIdeas}>
              {t("app.ideas")}
            </button>
          )}
        </div>

        {routeName && (
          <div className="route-meta">
            <span className="name">{routeName}</span>
            {distanceKm !== null && (
              <span className="stat">{t("app.distanceKm", { km: distanceKm.toFixed(1) })}</span>
            )}
            {pois.length > 0 && <span className="stat">{t("app.pointsFound", { count: pois.length })}</span>}
          </div>
        )}

        <div className="topbar-menu" ref={menuRef}>
          <button
            className="menu-toggle"
            onClick={() => setMenuOpen((open) => !open)}
            aria-label={t("app.menu")}
            aria-expanded={menuOpen}
            aria-controls="topbar-actions"
          >
            {menuOpen ? <X size={20} strokeWidth={2} aria-hidden="true" /> : <Menu size={20} strokeWidth={2} aria-hidden="true" />}
          </button>
          <div id="topbar-actions" className={`topbar-actions ${menuOpen ? "open" : ""}`}>
            <button
              className="btn btn-ghost"
              onClick={() => {
                setMenuOpen(false);
                requestRouteChange();
              }}
            >
              {file ? t("app.changeRoute") : t("app.uploadGpx")}
            </button>
            {pois.length > 0 && (
              <button
                className={`btn btn-ghost ${!canSavePlans ? "btn-locked" : ""}`}
                onClick={() => {
                  setMenuOpen(false);
                  handleSaveClick();
                }}
                title={canSavePlans ? undefined : t("plans.premiumOnly")}
              >
                <Bookmark size={14} strokeWidth={2} aria-hidden="true" />
                {t("plans.saveButton")}
              </button>
            )}
            <button
              className={`btn btn-primary ${!user ? "btn-locked" : ""}`}
              onClick={() => {
                setMenuOpen(false);
                requestExport();
              }}
              disabled={pois.length === 0 || exporting}
              title={user ? undefined : t("app.signInToExport")}
            >
              {exporting ? t("app.exporting") : t("app.export")}
              {!user && (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="5" y="11" width="14" height="9" rx="2" />
                  <path d="M8 11V8a4 4 0 0 1 8 0v3" />
                </svg>
              )}
            </button>
            <AccountControl
              onRequestSignIn={() => {
                setMenuOpen(false);
                setSignInOpen(true);
              }}
              onOpenAccount={() => {
                setMenuOpen(false);
                setAccountOpen(true);
              }}
              onOpenPlans={
                canSavePlans
                  ? () => {
                      setMenuOpen(false);
                      setPlansOpen(true);
                    }
                  : undefined
              }
            />
          </div>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {notice && <div className="notice-banner">{notice}</div>}

      <div className="content-row">
        <div className="map-panel" ref={mapPanelRef}>
          {signInOpen && (
            <SignInDialog
              onClose={() => setSignInOpen(false)}
              recoveryMode={recoveryMode}
              onRecoveryDone={() => {
                clearRecoveryMode();
                setSignInOpen(false);
              }}
            />
          )}

          {accountOpen && (
            <AccountDialog
              onClose={() => setAccountOpen(false)}
              onRequestDelete={() => {
                setAccountOpen(false);
                setDeleteOpen(true);
              }}
            />
          )}
          {deleteOpen && <DeleteAccountDialog onClose={() => setDeleteOpen(false)} />}

          {saveOpen && (
            <SavePlanDialog
              defaultName={(searched?.categoryIds ?? [])
                .map((id) => t(`categories.${id}`))
                .concat(t("categories.radiusValue", { value: searched?.radiusM ?? radiusM }))
                .join(", ")}
              openPlanName={openPlan?.name ?? null}
              onSave={savePlan}
              onClose={() => setSaveOpen(false)}
            />
          )}

          {searchWarning && (
            <ConfirmDialog
              text={t("searchWarning.text", {
                categories: searchWarning
                  .map(({ categoryId, count }) => `${t(`categories.${categoryId}`)} (${count})`)
                  .join(", "),
              })}
              hint={t(canSavePlans ? "searchWarning.hint" : "searchWarning.hintFree")}
              confirmLabel={t("searchWarning.confirm")}
              cancelLabel={t("searchWarning.cancel")}
              onConfirm={() => {
                setSearchWarning(null);
                runSearch();
              }}
              onCancel={() => setSearchWarning(null)}
            />
          )}

          {exportName !== null && (
            <ExportNameDialog
              defaultName={exportName}
              onExport={(name) => {
                setExportName(null);
                handleExport(name);
              }}
              onClose={() => setExportName(null)}
            />
          )}

          {pointLimit && (
            <SplitExportDialog
              coursePoints={pointLimit.coursePoints}
              limit={pointLimit.limit}
              parts={pointLimit.parts}
              defaultName={pointLimit.courseName}
              onExportOne={() => {
                setPointLimit(null);
                handleExport(pointLimit.courseName, true);
              }}
              onSplit={handleSplitExport}
              onClose={() => setPointLimit(null)}
            />
          )}

          {routeChangePending && (
            <ConfirmDialog
              text={t(canSavePlans ? "changeRouteWarning.text" : "changeRouteWarning.textFree")}
              hint={t(canSavePlans ? "changeRouteWarning.hint" : "changeRouteWarning.hintFree")}
              confirmLabel={t("changeRouteWarning.confirm")}
              cancelLabel={t("changeRouteWarning.cancel")}
              onConfirm={() => {
                setRouteChangePending(false);
                fileInputRef.current?.click();
              }}
              onCancel={() => setRouteChangePending(false)}
            />
          )}

          {pendingTypeChange && (
            <ConfirmDialog
              text={t("typeChange.text", {
                name: pendingTypeChange.poi.name ?? t(`categories.${pendingTypeChange.poi.category_id}`),
                from: t(`categories.${typeOverrides[pendingTypeChange.poi.id] ?? pendingTypeChange.poi.category_id}`),
                to: t(`categories.${pendingTypeChange.typeId}`),
              })}
              hint={t("typeChange.hint")}
              confirmLabel={t("typeChange.confirm")}
              cancelLabel={t("typeChange.cancel")}
              onConfirm={() => {
                applyPointType(pendingTypeChange.poi.id, pendingTypeChange.typeId);
                setPendingTypeChange(null);
              }}
              onCancel={() => setPendingTypeChange(null)}
            />
          )}

          {pendingPlan && (
            <ConfirmDialog
              text={t("openPlanWarning.text")}
              confirmLabel={t("openPlanWarning.confirm")}
              cancelLabel={t("openPlanWarning.cancel")}
              onConfirm={() => {
                const plan = pendingPlan;
                setPendingPlan(null);
                handleOpenPlan(plan);
              }}
              onCancel={() => {
                setPendingPlan(null);
                setPlansOpen(true);
              }}
            />
          )}

          {plansOpen && (
            <PlansDialog onOpen={requestOpenPlan} onDeleted={handlePlanDeleted} onClose={() => setPlansOpen(false)} />
          )}

          {!file && !signInOpen && !accountOpen && !deleteOpen && !saveOpen && !plansOpen && !searchWarning && !pendingPlan && !routeChangePending && !pendingTypeChange && (
            <div className="map-empty">
              <div className="map-empty-card">
                <div className="icon">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ff8f6b" strokeWidth="1.8">
                    <path d="M12 15V3M7 8l5-5 5 5" />
                    <path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
                  </svg>
                </div>
                <p>{t("app.uploadPrompt")}</p>
                <button className="btn btn-primary" onClick={() => fileInputRef.current?.click()}>
                  {t("app.chooseFile")}
                </button>
              </div>
            </div>
          )}

          {file && (
            <div className={`controls-panel ${filtersOpen ? "" : "collapsed"} ${loading ? "busy" : ""}`}>
              <button
                className="controls-toggle"
                onClick={() => setFiltersOpen((open) => !open)}
                aria-expanded={filtersOpen}
                aria-label={t("app.filters")}
                title={filtersOpen ? t("app.filtersCollapse") : t("app.filtersExpand")}
              >
                <SlidersHorizontal size={16} strokeWidth={2} aria-hidden="true" />
                <span className="controls-toggle-label">{t("app.filters")}</span>
                <span className="controls-toggle-count">{selectedCategories.size}</span>
                <ChevronUp className="controls-toggle-fold" size={16} strokeWidth={2} aria-hidden="true" />
              </button>
              <div className="controls-body">
                <CategoryFilter
                  selected={selectedCategories}
                  onToggle={toggleCategory}
                  onToggleGroup={toggleCategoryGroup}
                  radiusM={radiusM}
                  onRadiusChange={setRadiusM}
                  defaults={
                    supabase && user
                      ? {
                          hasSaved: hasSavedDefaultCategories(user.user_metadata),
                          status: defaultStatus,
                          onSave: saveDefaultCategories,
                          onReset: resetDefaultCategories,
                        }
                      : undefined
                  }
                />
                <button
                  className="btn btn-primary"
                  onClick={requestSearch}
                  disabled={selectedCategories.size === 0 || loading}
                >
                  {loading ? t("app.searchingElapsed", { s: searchElapsedS }) : t("app.findPoints")}
                </button>
                {loading && (
                  <div className="search-progress" role="progressbar" aria-label={t("app.searching")}>
                    <div className="search-progress-bar" />
                  </div>
                )}
              </div>
            </div>
          )}

          <Suspense fallback={null}>
            <MapView
              route={route}
              pois={mapPois}
              excludedIds={excludedIds}
              hideExcluded={hideExcluded}
              onToggleHideExcluded={() => setHideExcluded((hidden) => !hidden)}
              waypoints={shownWaypoints}
              typeOverrides={typeOverrides}
              focusRequest={focusRequest}
              hoveredId={hoveredPoiId}
              selectedId={selectedPoiId}
              onSelectPoi={(poi) => setSelectedPoiId((current) => (current === poi.id ? null : poi.id))}
              onSelectWaypoint={(waypoint) => setSelectedPoiId((current) => (current === waypoint.id ? null : waypoint.id))}
            />
          </Suspense>
          {routingProgress && (
            <div className="routing-progress" role="status">
              <span>{t("app.routingProgress", routingProgress)}</span>
              <div className="routing-progress-track">
                <div
                  className="routing-progress-bar"
                  style={{ width: `${(100 * routingProgress.done) / routingProgress.total}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {poiList}
      </div>

      <LegalLinks />
    </div>
  );
}
