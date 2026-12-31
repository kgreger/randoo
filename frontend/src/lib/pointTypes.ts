import type { Poi } from "./api";
import { ASSIGNABLE_TYPES, CATEGORIES, WAYPOINT_TYPE } from "./categories";

/** The type a found point shows as: the one the rider gave it, else its category. */
export function poiTypeId(poi: Poi, typeOverrides: Record<string, string>): string {
  return typeOverrides[poi.id] ?? poi.category_id;
}

/** Whether a found point always stays: a control point has to be passed, so it
 * can neither be unticked nor filtered out. The file's own waypoints are such
 * points too, whatever type they show as. */
export function isControlPoi(poi: Poi, typeOverrides: Record<string, string>): boolean {
  return poiTypeId(poi, typeOverrides) === "control";
}

const TYPE_ORDER = [...CATEGORIES, ...ASSIGNABLE_TYPES, WAYPOINT_TYPE].map((type) => type.id);

/** The types among the given ids with how many points have each, in the order
 * the types are listed everywhere else. */
export function countTypes(typeIds: string[]): { typeId: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const typeId of typeIds) counts.set(typeId, (counts.get(typeId) ?? 0) + 1);
  const rank = (typeId: string) => {
    const index = TYPE_ORDER.indexOf(typeId);
    return index === -1 ? TYPE_ORDER.length : index;
  };
  return [...counts]
    .map(([typeId, count]) => ({ typeId, count }))
    .sort((a, b) => rank(a.typeId) - rank(b.typeId));
}
