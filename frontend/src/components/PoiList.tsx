import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { Check, Clock, Eye, EyeOff, Funnel, Pencil } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { Poi } from "../lib/api";
import type { RouteWaypoint } from "../lib/gpxPreview";
import { ASSIGNABLE_TYPES, WAYPOINT_TYPE, pointTypeById } from "../lib/categories";
import { isStackedLayout } from "../lib/layout";
import { LIST_MOTION_MS, animateFrom, snapshotList, type ListSnapshot } from "../lib/listMotion";
import { poiBadges } from "../lib/poiBadges";
import { hoursUnknown, type PropertyCount } from "../lib/poiProperties";
import { buildHoursPanel } from "../lib/hoursChart";

export type WaypointOnRoute = RouteWaypoint & { alongM: number; offM: number };

type Row =
  | { kind: "poi"; poi: Poi; along: number }
  | { kind: "waypoint"; waypoint: WaypointOnRoute; along: number };

interface Props {
  pois: Poi[];
  // Waypoints the loaded file already had, listed among the found points in
  // route order as reference marks.
  waypoints: WaypointOnRoute[];
  onFocusWaypoint: (waypoint: WaypointOnRoute) => void;
  radiusM: number;
  // Types given by hand, by point or waypoint id, and the way to change them
  // (null restores the original type).
  typeOverrides: Record<string, string>;
  onChangeType: (id: string, typeId: string | null) => void;
  excludedIds: Set<string>;
  hideExcluded: boolean;
  onToggleHideExcluded: () => void;
  selectedId: string | null;
  onToggleExcluded: (id: string) => void;
  // Ticks (false) or unticks (true) several points at once.
  onSetExcluded: (ids: string[], excluded: boolean) => void;
  // Picks the point the list is positioned on without moving the map; null
  // clears it.
  onSelectCursor: (id: string | null) => void;
  onFocusPoi: (poi: Poi) => void;
  onHoverPoi: (id: string | null) => void;
  // The types present with their number of points, those hidden from the list,
  // and the way to hide or show one (null: all at once).
  typeCounts: { typeId: string; count: number }[];
  hiddenTypes: Set<string>;
  onToggleType: (typeId: string | null) => void;
  // The same for the properties of a type, such as a fee, by their key.
  propertyCounts: PropertyCount[];
  hiddenProperties: Set<string>;
  onToggleProperty: (key: string) => void;
  // The points that types and properties hide.
  filteredOutIds: Set<string>;
}

// Below this, two POIs read as "basically together" - not worth a gap marker
// of their own on top of the cards' own spacing.
const GAP_THRESHOLD_M = 300;
const GAP_MIN_PX = 20;
const GAP_MAX_PX = 72;
// Distance at which a gap has earned the full visual weight - a sparser
// touring route routinely has stretches well past this, and past it, more
// distance doesn't need to read as "even more of a gap": it's already
// unmistakably a long one.
const GAP_SCALE_MAX_M = 100_000;

function formatGap(gapM: number, t: TFunction): string {
  return gapM >= 1000
    ? t("poiList.gapKm", { km: (gapM / 1000).toFixed(1) })
    : t("poiList.gapM", { m: Math.round(gapM) });
}

// Log, not linear or sqrt, because the gaps worth marking span a huge range
// (300 m to well over 100 km) and a rider reads them as orders of magnitude,
// not raw meters: "noticeably further" should look the same whether it's 2km
// vs 1km or 40km vs 20km. A gentler curve saturates by ~10km, which on a
// sparse route crowds most real gaps up against the cap - they all end up
// reading as "big", with only noise-level pixel differences between a 15km
// and a 90km stretch.
function gapHeightPx(gapM: number): number {
  const t = Math.log(gapM / GAP_THRESHOLD_M) / Math.log(GAP_SCALE_MAX_M / GAP_THRESHOLD_M);
  const height = GAP_MIN_PX + (GAP_MAX_PX - GAP_MIN_PX) * Math.min(1, Math.max(0, t));
  // Whole dashes (11px each) with the 8px on either side that the line spans too,
  // so it runs on evenly into the cards.
  return Math.round((height + 16) / 11) * 11 - 16;
}

// The rows picked in the list (a click, then a click with shift for everything
// in between, or the arrow keys), and the row a range starts from. The row the
// list is positioned on, shown on the map, is the app's selectedId.
interface Selection {
  ids: Set<string>;
  anchor: string | null;
}
const NO_SELECTION: Selection = { ids: new Set(), anchor: null };

export function PoiList({
  pois,
  waypoints,
  onFocusWaypoint,
  radiusM,
  typeOverrides,
  onChangeType,
  excludedIds,
  hideExcluded,
  onToggleHideExcluded,
  selectedId,
  onToggleExcluded,
  onSetExcluded,
  onSelectCursor,
  onFocusPoi,
  onHoverPoi,
  typeCounts,
  hiddenTypes,
  onToggleType,
  propertyCounts,
  hiddenProperties,
  onToggleProperty,
  filteredOutIds,
}: Props) {
  const { t } = useTranslation();
  // excludedIds also remembers points that are not in the current results.
  // The route's own start and end are not part of the selection, so they
  // are not counted.
  const selectableWaypoints = waypoints.filter((waypoint) => waypoint.fixedType === undefined);
  const totalCount = pois.length + selectableWaypoints.length;
  const includedCount =
    pois.filter((poi) => !excludedIds.has(poi.id)).length +
    selectableWaypoints.filter((waypoint) => !excludedIds.has(waypoint.id)).length;
  const [selection, setSelection] = useState<Selection>(NO_SELECTION);
  // Whether shift was held for the click on a checkbox: the change event that
  // follows does not say.
  const shiftOnCheckbox = useRef(false);
  const [typeMenu, setTypeMenu] = useState<TypeMenuTarget | null>(null);
  const [filterRect, setFilterRect] = useState<DOMRect | null>(null);
  const closeFilterMenu = useCallback(() => setFilterRect(null), []);
  const closeTypeMenu = useCallback(() => setTypeMenu(null), []);
  // The opening-hours popover of one point (clock chip on its card).
  const [hoursTarget, setHoursTarget] = useState<{ rect: DOMRect; poi: Poi } | null>(null);
  const closeHours = useCallback(() => setHoursTarget(null), []);
  // Found points and file waypoints in route order (the sort is stable, so
  // the found points keep their own order).
  const rows: Row[] = [
    ...pois.map((poi): Row => ({ kind: "poi", poi, along: poi.distance_along_route_m })),
    ...waypoints.map((waypoint): Row => ({ kind: "waypoint", waypoint, along: waypoint.alongM })),
  ].sort((a, b) => a.along - b.along);

  // Hidden points and those the filter leaves out drop out of the list, and the
  // gaps between the remaining stops are measured across them, counting what was
  // left out.
  const view: { row: Row; gapM: number; hiddenBetween: number }[] = [];
  let previousAlong: number | null = null;
  let hiddenSince = 0;
  for (const row of rows) {
    const id = row.kind === "poi" ? row.poi.id : row.waypoint.id;
    if ((hideExcluded && excludedIds.has(id)) || filteredOutIds.has(id)) {
      hiddenSince++;
      continue;
    }
    view.push({ row, gapM: previousAlong === null ? 0 : row.along - previousAlong, hiddenBetween: hiddenSince });
    previousAlong = row.along;
    hiddenSince = 0;
  }
  const nothingShown = rows.length > 0 && view.length === 0;
  const filtering = hiddenTypes.size > 0 || hiddenProperties.size > 0;
  const filteredOutTicked = [...filteredOutIds].filter((id) => !excludedIds.has(id));

  const picked = (id: string) => selection.ids.has(id) || id === selectedId;
  // Shift-clicking a row would otherwise select the text between the two.
  const keepTextUnselected = (e: ReactMouseEvent) => {
    if (e.shiftKey) e.preventDefault();
  };

  const rowId = (row: Row) => (row.kind === "poi" ? row.poi.id : row.waypoint.id);
  const visibleRows = view.map((entry) => entry.row);
  const visibleIds = visibleRows.map(rowId);
  // The route's start and end have no checkbox.
  const tickable = new Set(
    visibleRows.filter((row) => row.kind === "poi" || row.waypoint.fixedType === undefined).map(rowId),
  );

  // The visible rows from one to the other, in list order, whichever comes first.
  function idsBetween(fromId: string, toId: string): string[] {
    const from = visibleIds.indexOf(fromId);
    const to = visibleIds.indexOf(toId);
    if (from === -1 || to === -1) return [toId];
    return visibleIds.slice(Math.min(from, to), Math.max(from, to) + 1);
  }

  function focusRow(row: Row) {
    if (row.kind === "poi") onFocusPoi(row.poi);
    else onFocusWaypoint(row.waypoint);
  }

  function handleRowClick(e: ReactMouseEvent, row: Row) {
    const id = rowId(row);
    const anchor = selection.anchor !== null && visibleIds.includes(selection.anchor) ? selection.anchor : null;
    if (e.shiftKey && anchor !== null) {
      setSelection({ ids: new Set(idsBetween(anchor, id)), anchor });
      onSelectCursor(id);
    } else if (e.metaKey || e.ctrlKey) {
      const ids = new Set(selection.ids);
      if (ids.delete(id)) {
        setSelection({ ids, anchor: id });
        const remaining = [...ids];
        onSelectCursor(remaining[remaining.length - 1] ?? null);
      } else {
        ids.add(id);
        setSelection({ ids, anchor: id });
        onSelectCursor(id);
      }
    } else if (id === selectedId && selection.ids.size > 1) {
      // One of several picked rows: only this one stays.
      setSelection({ ids: new Set([id]), anchor: id });
    } else {
      // Clicking the picked row again clears it, see App's focusPoi.
      setSelection(id === selectedId ? NO_SELECTION : { ids: new Set([id]), anchor: id });
      focusRow(row);
    }
  }

  // With shift, a checkbox sets every row from the last one touched to this one
  // to the state it just got.
  function handleCheckboxChange(id: string, checked: boolean) {
    const anchor = selection.anchor !== null && visibleIds.includes(selection.anchor) ? selection.anchor : null;
    if (shiftOnCheckbox.current && anchor !== null) {
      const ids = idsBetween(anchor, id).filter((candidate) => tickable.has(candidate));
      if (!checked) prepareLeaving(ids);
      onSetExcluded(ids, !checked);
    } else {
      if (!checked) prepareLeaving([id]);
      onToggleExcluded(id);
    }
    setSelection((current) => ({ ...current, anchor: id }));
  }

  // The visible row an arrow key goes to. A picked row that has dropped out of
  // the list (unticked while those are hidden, or of a hidden type) still marks
  // the place to go on from; with nothing picked it starts at either end.
  function neighbourIndex(step: 1 | -1): number {
    const fromEnd = step === 1 ? 0 : visibleIds.length - 1;
    if (selectedId === null) return fromEnd;
    const current = visibleIds.indexOf(selectedId);
    if (current !== -1) return current + step;
    const allIds = rows.map(rowId);
    const place = allIds.indexOf(selectedId);
    if (place === -1) return fromEnd;
    const shown = new Set(visibleIds);
    for (let i = place + step; i >= 0 && i < allIds.length; i += step) {
      if (shown.has(allIds[i])) return visibleIds.indexOf(allIds[i]);
    }
    return -1;
  }

  // Rows that are about to drop out of the list hand the pick on to the next
  // point after them, or to the last one before them at the end of the list.
  function pickNextAfter(leavingIds: string[]) {
    const leaving = new Set(leavingIds);
    const last = Math.max(...leavingIds.map((id) => visibleIds.indexOf(id)));
    const stays = (row: Row) => tickable.has(rowId(row)) && !leaving.has(rowId(row));
    const next = visibleRows.slice(last + 1).find(stays) ?? visibleRows.slice(0, Math.max(last, 0)).reverse().find(stays);
    if (!next) {
      setSelection(NO_SELECTION);
      onSelectCursor(null);
      return;
    }
    const id = rowId(next);
    setSelection({ ids: new Set([id]), anchor: id });
    if (id !== selectedId) focusRow(next);
  }

  // Arrow keys move the pick up and down the visible rows (with shift they
  // extend it), ctrl or cmd and A pick all of them, the space bar ticks or
  // unticks the picked rows, escape drops the pick. A focused checkbox or button keeps the space bar for itself.
  function handleKeyDown(e: ReactKeyboardEvent) {
    if (e.key === "Escape") {
      setSelection(NO_SELECTION);
      onSelectCursor(null);
      return;
    }

    // Everything shown, except the route's start and end.
    if (e.key.toLowerCase() === "a" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const ids = visibleIds.filter((id) => tickable.has(id));
      setSelection({ ids: new Set(ids), anchor: ids[0] ?? null });
      return;
    }

    if (e.key === " ") {
      if ((e.target as HTMLElement).closest("input, button")) return;
      // Held down, the key would run through one point after the other.
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      const picked = selection.ids.size > 0 ? [...selection.ids] : selectedId ? [selectedId] : [];
      const ids = picked.filter((id) => tickable.has(id));
      if (ids.length === 0) return;
      e.preventDefault();
      // Everything ticked becomes unticked, anything else ticked.
      const exclude = ids.every((id) => !excludedIds.has(id));
      if (exclude) prepareLeaving(ids);
      onSetExcluded(ids, exclude);
      if (exclude && hideExcluded) pickNextAfter(ids);
      return;
    }

    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || visibleRows.length === 0) return;
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : -1;
    const index = neighbourIndex(step);
    if (index < 0 || index >= visibleRows.length) return;
    const row = visibleRows[index];
    const id = rowId(row);

    if (e.shiftKey) {
      const anchor =
        selection.anchor !== null && visibleIds.includes(selection.anchor) ? selection.anchor : (selectedId ?? id);
      setSelection({ ids: new Set(idsBetween(anchor, id)), anchor });
    } else {
      setSelection({ ids: new Set([id]), anchor: id });
    }
    // The map follows either way.
    focusRow(row);
  }
  const listRef = useRef<HTMLDivElement>(null);
  // The list as it was just before unticked rows dropped out of it.
  const beforeLeaving = useRef<ListSnapshot | null>(null);

  function prepareLeaving(ids: string[]) {
    if (!hideExcluded || !listRef.current) return;
    const leaving = new Set(ids);
    // The gap marker above a card goes with it.
    const cardOf = (row: HTMLElement) =>
      row.classList.contains("poi-gap") ? (row.nextElementSibling as HTMLElement | null) : row;
    beforeLeaving.current = snapshotList(listRef.current, (row) => leaving.has(cardOf(row)?.dataset.poiId ?? ""));
  }

  // A row picked on the map (or cleared) becomes the whole pick.
  useEffect(() => {
    setSelection((current) => {
      if (selectedId === null) return current.ids.size === 0 && current.anchor === null ? current : NO_SELECTION;
      return current.ids.has(selectedId) ? current : { ids: new Set([selectedId]), anchor: selectedId };
    });
  }, [selectedId]);

  // Clicking a marker on the map selects it here too (see MapView's
  // onSelectPoi) - scrolling it into view is what makes that selection
  // actually visible instead of happening off-screen in a long list. In the
  // stacked layout the map is what stays in view, so the page isn't moved.
  // A layout effect, so it aims at the row's final place and not at where the
  // motion below starts from.
  useLayoutEffect(() => {
    if (!selectedId || isStackedLayout()) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-poi-id="${CSS.escape(selectedId)}"]`);
    if (!el) return;
    const scroll = () => el.scrollIntoView({ behavior: "smooth", block: "center" });
    if (!beforeLeaving.current) {
      scroll();
      return;
    }
    // Picked because the row before it leaves: the list stays put until the gap
    // has closed, or the rows would already move up while the card fades.
    const timer = window.setTimeout(scroll, LIST_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [selectedId]);

  useLayoutEffect(() => {
    const snapshot = beforeLeaving.current;
    beforeLeaving.current = null;
    if (snapshot && listRef.current) animateFrom(listRef.current, snapshot);
  }, [excludedIds]);

  return (
    <div className="side-panel">
      <div className="side-panel-head">
        <h2>{t("poiList.title")}</h2>
        {totalCount > 0 && (
          <div className="side-panel-head-right">
            {(typeCounts.length > 1 || propertyCounts.length > 0) && (
              <button
                className={`poi-hide-toggle ${filtering ? "filtering" : ""}`}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setFilterRect((current) => (current ? null : rect));
                }}
                aria-pressed={filtering}
                aria-haspopup="menu"
                aria-expanded={filterRect !== null}
                title={t(filtering ? "poiList.filterActive" : "poiList.filter")}
                aria-label={t(filtering ? "poiList.filterActive" : "poiList.filter")}
              >
                <Funnel
                  size={15}
                  strokeWidth={2}
                  // Filled while something is hidden, an outline otherwise.
                  fill={filtering ? "currentColor" : "none"}
                  aria-hidden="true"
                />
              </button>
            )}
            <button
              className="poi-hide-toggle"
              onClick={onToggleHideExcluded}
              aria-pressed={hideExcluded}
              title={t(hideExcluded ? "poiList.showExcluded" : "poiList.hideExcluded")}
              aria-label={t(hideExcluded ? "poiList.showExcluded" : "poiList.hideExcluded")}
            >
              {hideExcluded ? <EyeOff size={15} strokeWidth={2} aria-hidden="true" /> : <Eye size={15} strokeWidth={2} aria-hidden="true" />}
            </button>
            <span className="count">
              {includedCount < totalCount
                ? t("poiList.count", { included: includedCount, total: totalCount })
                : totalCount}
            </span>
          </div>
        )}
      </div>
      <div className="poi-list" ref={listRef} tabIndex={0} onKeyDown={handleKeyDown}>
        {pois.length === 0 && waypoints.length === 0 && <div className="empty-state">{t("poiList.empty")}</div>}
        {nothingShown && <div className="empty-state">{t("poiList.allHidden")}</div>}
        {view.map(({ row, gapM, hiddenBetween }, i) => {
          const showGap = gapM >= GAP_THRESHOLD_M;
          const gapHeight = showGap ? gapHeightPx(gapM) : 0;
          // The line runs on through the cards, up to their symbols.
          const lines = `${showGap ? "line-above" : ""} ${view[i + 1]?.gapM >= GAP_THRESHOLD_M ? "line-below" : ""}`;
          const gap = showGap && (
            <div className="poi-gap" style={{ height: `${gapHeight}px` }}>
              <div className="poi-gap-line" />
              <span className="poi-gap-label">
                {formatGap(gapM, t)}
                {hiddenBetween > 0 && ` (${t("poiList.hiddenBetween", { count: hiddenBetween })})`}
              </span>
            </div>
          );

          if (row.kind === "waypoint") {
            const { waypoint } = row;
            const waypointExcluded = excludedIds.has(waypoint.id);
            // The route's own start and end are not in the file: always a control
            // point, no checkbox, no menu, and no distance from the start.
            const fixed = waypoint.fixedType !== undefined;
            const typeId = typeOverrides[waypoint.id] ?? waypoint.fixedType ?? WAYPOINT_TYPE.id;
            const typeLabel = t(`categories.${typeId}`);
            return (
              <Fragment key={waypoint.id}>
                {gap}
                <div
                  className={`poi-card waypoint-card ${lines} ${waypointExcluded ? "excluded" : ""} ${picked(waypoint.id) ? "selected" : ""}`}
                  data-waypoint-id={waypoint.id}
                  data-poi-id={waypoint.id}
                  onMouseDown={keepTextUnselected}
                  onClick={(e) => handleRowClick(e, row)}
                  onMouseEnter={() => onHoverPoi(waypoint.id)}
                  onMouseLeave={() => onHoverPoi(null)}
                >
                  {fixed ? (
                    <span className="poi-card-check-spacer" aria-hidden="true" />
                  ) : (
                    <label className="poi-card-check-wrap" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        className="poi-card-check"
                        checked={!waypointExcluded}
                        onClick={(e) => (shiftOnCheckbox.current = e.shiftKey)}
                        onChange={(e) => handleCheckboxChange(waypoint.id, e.target.checked)}
                      />
                    </label>
                  )}
                  <TypeBadge
                    editable={!fixed}
                    typeId={typeId}
                    label={typeLabel}
                    onOpen={(rect) =>
                      setTypeMenu({
                        rect,
                        id: waypoint.id,
                        name: waypoint.name ?? typeLabel,
                        originalTypeId: WAYPOINT_TYPE.id,
                        overrideId: typeOverrides[waypoint.id] ?? null,
                      })
                    }
                  />
                  <div className="poi-card-body">
                    <div className="name">{waypoint.name ?? typeLabel}</div>
                    <div className="meta">
                      {waypoint.id !== "route:start" && `${t("poiList.metaKm", { km: (waypoint.alongM / 1000).toFixed(1) })}, `}
                      {fixed || waypoint.id in typeOverrides ? typeLabel : t("poiList.waypointFromFile")}
                    </div>
                  </div>
                </div>
              </Fragment>
            );
          }

          const poi = row.poi;
          const excluded = excludedIds.has(poi.id);
          const typeId = typeOverrides[poi.id] ?? poi.category_id;
          const typeLabel = pointTypeById(typeId) ? t(`categories.${typeId}`) : poi.category_id;
          // How far out this POI sits within the search radius itself, not
          // just its raw distance - a bar reads at a glance, a number needs
          // the radius held in your head to mean anything.
          const fillPct = Math.min(100, (poi.distance_to_route_m / radiusM) * 100);

          return (
            <Fragment key={poi.id}>
              {gap}
              <div
                className={`poi-card ${lines} ${excluded ? "excluded" : ""} ${picked(poi.id) ? "selected" : ""}`}
                data-poi-id={poi.id}
                // Clicking the card focuses it on the map - the checkbox
                // below stops this from firing so ticking it doesn't also
                // recenter. With shift or ctrl it picks several rows instead.
                onMouseDown={keepTextUnselected}
                onClick={(e) => handleRowClick(e, row)}
                onMouseEnter={() => onHoverPoi(poi.id)}
                onMouseLeave={() => onHoverPoi(null)}
              >
                <label className="poi-card-check-wrap" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    className="poi-card-check"
                    checked={!excluded}
                    onClick={(e) => (shiftOnCheckbox.current = e.shiftKey)}
                    onChange={(e) => handleCheckboxChange(poi.id, e.target.checked)}
                  />
                </label>
                <TypeBadge
                  typeId={typeId}
                  label={typeLabel}
                  onOpen={(rect) =>
                    setTypeMenu({
                      rect,
                      id: poi.id,
                      name: poi.name ?? typeLabel,
                      originalTypeId: poi.category_id,
                      overrideId: typeOverrides[poi.id] ?? null,
                    })
                  }
                />
                <div className="poi-card-body">
                  <div className="name">{poi.name ?? typeLabel}</div>
                  <div className="meta">
                    {t("poiList.metaKm", { km: (poi.distance_along_route_m / 1000).toFixed(1) })},{" "}
                    {t("poiList.metaDistance", { distance: Math.round(poi.distance_to_route_m) })}
                    {poi.id in typeOverrides && ` · ${typeLabel}`}
                  </div>
                  <PoiExtras poi={poi} onOpenHours={(rect) => setHoursTarget({ rect, poi })} />
                  <div
                    className="distance-bar"
                    title={t("poiList.distanceBarTitle", {
                      distance: Math.round(poi.distance_to_route_m),
                      radius: radiusM,
                    })}
                  >
                    <div className="distance-bar-fill" style={{ width: `${fillPct}%` }} />
                  </div>
                </div>
              </div>
            </Fragment>
          );
        })}
        {pois.length === 0 && waypoints.length > 0 && <div className="empty-state">{t("poiList.empty")}</div>}
      </div>
      {filterRect && (
        <FilterMenu
          rect={filterRect}
          typeCounts={typeCounts}
          hiddenTypes={hiddenTypes}
          onToggleType={onToggleType}
          propertyCounts={propertyCounts}
          hiddenProperties={hiddenProperties}
          onToggleProperty={onToggleProperty}
          hiddenTickedCount={filteredOutTicked.length}
          onUntickHidden={() => onSetExcluded(filteredOutTicked, true)}
          onClose={closeFilterMenu}
        />
      )}
      {hoursTarget && <HoursPopover target={hoursTarget} onClose={closeHours} />}
      {typeMenu && (
        <TypeMenu
          target={typeMenu}
          onChoose={(typeId) => {
            onChangeType(typeMenu.id, typeId);
            setTypeMenu(null);
          }}
          onClose={closeTypeMenu}
        />
      )}
    </div>
  );
}

// The types present among the points, each with its properties below it, to show
// or hide in the list and on the map, and one entry for all of them. What is
// hidden still goes into the export, so the last entry unticks it. Stays open
// while in use.
function FilterMenu({
  rect,
  typeCounts,
  hiddenTypes,
  onToggleType,
  propertyCounts,
  hiddenProperties,
  onToggleProperty,
  hiddenTickedCount,
  onUntickHidden,
  onClose,
}: {
  rect: DOMRect;
  typeCounts: { typeId: string; count: number }[];
  hiddenTypes: Set<string>;
  onToggleType: (typeId: string | null) => void;
  propertyCounts: PropertyCount[];
  hiddenProperties: Set<string>;
  onToggleProperty: (key: string) => void;
  hiddenTickedCount: number;
  onUntickHidden: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handlePointerDown(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) onClose();
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
    };
  }, [onClose]);

  const width = 260;
  const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
  const allShown = hiddenTypes.size === 0 && hiddenProperties.size === 0;
  // On the side of the button with more room (below, unless that is tight), and
  // never taller than that room: the menu scrolls instead.
  const roomBelow = window.innerHeight - rect.bottom - 14;
  const roomAbove = rect.top - 14;
  const place =
    roomBelow >= 280 || roomBelow >= roomAbove
      ? { top: rect.bottom + 6, maxHeight: roomBelow }
      : { bottom: window.innerHeight - rect.top + 6, maxHeight: roomAbove };

  return createPortal(
    <div className="type-menu" ref={menuRef} role="menu" style={{ left, width, ...place }}>
      <button className="type-menu-item" role="menuitemcheckbox" aria-checked={allShown} onClick={() => onToggleType(null)}>
        <span className="type-menu-all">{t("poiList.filterAll")}</span>
        {allShown && <Check size={14} strokeWidth={2.4} aria-hidden="true" />}
      </button>
      {typeCounts.map(({ typeId, count }) => {
        const Icon = pointTypeById(typeId)?.icon;
        const shown = !hiddenTypes.has(typeId);
        return (
          <Fragment key={typeId}>
            <button
              className="type-menu-item"
              role="menuitemcheckbox"
              aria-checked={shown}
              onClick={() => onToggleType(typeId)}
            >
              {Icon && <Icon size={15} strokeWidth={2} aria-hidden="true" />}
              <span>{t(`categories.${typeId}`)}</span>
              <span className="type-menu-count">{count}</span>
              <span className="type-menu-check">{shown && <Check size={14} strokeWidth={2.4} aria-hidden="true" />}</span>
            </button>
            {propertyCounts
              .filter((entry) => entry.typeId === typeId)
              .map((entry) => (
                <button
                  key={entry.key}
                  className="type-menu-item type-menu-property"
                  role="menuitemcheckbox"
                  aria-checked={shown && !hiddenProperties.has(entry.key)}
                  aria-label={`${t(`categories.${typeId}`)}, ${t(`properties.${entry.property}`)}, ${entry.count}`}
                  // Nothing left to choose while the whole type is hidden.
                  disabled={!shown}
                  onClick={() => onToggleProperty(entry.key)}
                >
                  <span>{t(`properties.${entry.property}`)}</span>
                  <span className="type-menu-count">{entry.count}</span>
                  <span className="type-menu-check">
                    {shown && !hiddenProperties.has(entry.key) && <Check size={14} strokeWidth={2.4} aria-hidden="true" />}
                  </span>
                </button>
              ))}
          </Fragment>
        );
      })}
      {hiddenTickedCount > 0 && (
        <button className="type-menu-item type-menu-untick" role="menuitem" title={t("poiList.untickHiddenHint")} onClick={onUntickHidden}>
          <span>{t("poiList.untickHidden", { count: hiddenTickedCount })}</span>
        </button>
      )}
    </div>,
    document.body,
  );
}

interface TypeMenuTarget {
  rect: DOMRect;
  id: string;
  name: string;
  originalTypeId: string;
  overrideId: string | null;
}

// The point's symbol, which doubles as the way to change its type: a pencil
// shows on hover (and always on touch screens, see styles.css).
function TypeBadge({
  typeId,
  label,
  editable = true,
  onOpen,
}: {
  typeId: string;
  label: string;
  editable?: boolean;
  onOpen: (rect: DOMRect) => void;
}) {
  const { t } = useTranslation();
  const Icon = pointTypeById(typeId)?.icon;
  if (!editable) {
    return (
      <div className={`badge badge-type-${typeId}`} title={label}>
        {Icon ? <Icon size={17} strokeWidth={2} aria-hidden="true" /> : label.slice(0, 2)}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={`badge badge-editable badge-type-${typeId}`}
      title={`${label} · ${t("poiList.changeType")}`}
      aria-label={`${label}, ${t("poiList.changeType")}`}
      aria-haspopup="menu"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(e.currentTarget.getBoundingClientRect());
      }}
    >
      {Icon ? <Icon size={17} strokeWidth={2} aria-hidden="true" /> : label.slice(0, 2)}
      <span className="badge-pencil" aria-hidden="true">
        <Pencil size={9} strokeWidth={2.4} />
      </span>
    </button>
  );
}

// A small menu next to the symbol: the types a rider can assign, and the
// original type to go back to. Drawn in the page body so the list's own
// scrolling cannot clip it.
function TypeMenu({
  target,
  onChoose,
  onClose,
}: {
  target: TypeMenuTarget;
  onChoose: (typeId: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handlePointerDown(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) onClose();
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    // Scroll events do not bubble, so listen in the capture phase to also catch
    // the list and the page scrolling away from under the menu.
    window.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  const width = 230;
  const left = Math.max(8, Math.min(target.rect.left, window.innerWidth - width - 8));
  const below = target.rect.bottom + 6;
  const top = below + 150 > window.innerHeight ? Math.max(8, target.rect.top - 150) : below;
  const originalLabel = t(`categories.${target.originalTypeId}`);

  return createPortal(
    <div className="type-menu" ref={menuRef} role="menu" style={{ left, top, width }}>
      <div className="type-menu-title">{target.name}</div>
      {ASSIGNABLE_TYPES.map((type) => {
        const Icon = type.icon;
        return (
          <button key={type.id} className="type-menu-item" role="menuitem" onClick={() => onChoose(type.id)}>
            <Icon size={15} strokeWidth={2} aria-hidden="true" />
            <span>{t(`categories.${type.id}`)}</span>
            {target.overrideId === type.id && <Check size={14} strokeWidth={2.4} aria-hidden="true" />}
          </button>
        );
      })}
      <button className="type-menu-item" role="menuitem" onClick={() => onChoose(null)}>
        {(() => {
          const Icon = pointTypeById(target.originalTypeId)?.icon;
          return Icon ? <Icon size={15} strokeWidth={2} aria-hidden="true" /> : null;
        })()}
        <span>{t("poiList.originalType", { type: originalLabel })}</span>
        {target.overrideId === null && <Check size={14} strokeWidth={2.4} aria-hidden="true" />}
      </button>
    </div>,
    document.body,
  );
}

// The opening hours of one point next to its clock chip: the week chart when
// the data build parsed them, the value as mapped (wrapped) when it did not or
// when the search came from the free tier, which never has a parsed week.
function HoursPopover({ target, onClose }: { target: { rect: DOMRect; poi: Poi }; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const popoverRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(target.rect.bottom + 6);

  useEffect(() => {
    function handlePointerDown(e: MouseEvent) {
      if (!popoverRef.current?.contains(e.target as Node)) onClose();
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    function handleScroll(e: Event) {
      if (!popoverRef.current?.contains(e.target as Node)) onClose();
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [onClose]);

  // Filled before the position is measured below, which needs its height.
  useLayoutEffect(() => {
    const panel = buildHoursPanel(target.poi, t, i18n.language);
    bodyRef.current?.replaceChildren(...(panel ? [panel] : []));
  }, [target.poi, t, i18n.language]);

  // Below the chip, or above it when the popover would run off the screen
  // (known only once it is drawn).
  useLayoutEffect(() => {
    const height = popoverRef.current?.offsetHeight ?? 0;
    const below = target.rect.bottom + 6;
    setTop(below + height > window.innerHeight - 8 ? Math.max(8, target.rect.top - height - 6) : below);
  }, [target.rect, target.poi, i18n.language]);

  const width = Math.min(360, window.innerWidth - 16);
  const left = Math.max(8, Math.min(target.rect.left, window.innerWidth - width - 8));

  return createPortal(
    <div
      className="hours-popover"
      ref={popoverRef}
      role="dialog"
      aria-label={t("hours.title")}
      style={{ left, top, width }}
    >
      <div className="hours-popover-title">{target.poi.name ?? t(`categories.${target.poi.category_id}`)}</div>
      <div ref={bodyRef} />
    </div>,
    document.body,
  );
}

// Short notes under a point's name: badges for what the few tags say (a fuel
// station with a shop, a toilet that costs money, a spring nobody has checked)
// and its opening hours exactly as mapped, which may be out of date.
function PoiExtras({ poi, onOpenHours }: { poi: Poi; onOpenHours: (rect: DOMRect) => void }) {
  const { t } = useTranslation();
  const badges = poiBadges(poi);
  const hasHours = Boolean(poi.opening_hours || poi.hours_week);
  const unknown = hoursUnknown(poi);
  if (badges.length === 0 && !hasHours && !unknown) return null;
  return (
    <div className="poi-extras">
      {badges.map((badge) => (
        <span key={badge} className={`poi-badge poi-badge-${badge}`}>
          {t(`badges.${badge}`)}
        </span>
      ))}
      {hasHours && (
        <button
          type="button"
          className="poi-hours poi-hours-button"
          title={t("poiList.showHours")}
          aria-haspopup="dialog"
          onClick={(e) => {
            e.stopPropagation();
            onOpenHours(e.currentTarget.getBoundingClientRect());
          }}
        >
          <Clock size={11} strokeWidth={2} aria-hidden="true" />
          <span className="poi-hours-text">{t("poiList.hoursChip")}</span>
        </button>
      )}
      {unknown && (
        <span className="poi-hours poi-hours-unknown" title={t("poiList.hoursUnknownHint")}>
          <Clock size={11} strokeWidth={2} aria-hidden="true" />
          <span className="poi-hours-text">{t("poiList.hoursUnknown")}</span>
        </span>
      )}
    </div>
  );
}
