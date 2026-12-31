import type { Poi } from "./api";
import { categoryById } from "./categories";
import { poiBadges } from "./poiBadges";

/** What can speak against a stop, to filter by. In the order of the filter
 * menu; labels live under "properties.<name>" in the locales. */
const PROPERTIES = ["fuel_without_shop", "water_unchecked", "fee", "seasonal", "hours_unknown"] as const;

export type PoiProperty = (typeof PROPERTIES)[number];

/** Whether it matters when a place is open, but OpenStreetMap does not say. */
export function hoursUnknown(poi: Pick<Poi, "category_id" | "opening_hours" | "hours_week">): boolean {
  return !poi.opening_hours && !poi.hours_week && categoryById(poi.category_id)?.hours === true;
}

/** The properties of a point. One the rider gave a type by hand has none: it is
 * there for a reason of its own, like a control at a fuel station. */
export function poiProperties(poi: Poi, typeOverrides: Record<string, string>): PoiProperty[] {
  if (poi.id in typeOverrides) return [];
  const badges = poiBadges(poi);
  const has: Record<PoiProperty, boolean> = {
    fuel_without_shop: poi.category_id === "fuel_station" && !badges.includes("shop"),
    water_unchecked: badges.includes("unchecked"),
    fee: badges.includes("fee"),
    seasonal: badges.includes("seasonal"),
    hours_unknown: hoursUnknown(poi),
  };
  return PROPERTIES.filter((property) => has[property]);
}

/** The properties present among the points, with how many points have each. */
export function countProperties(
  pois: Poi[],
  typeOverrides: Record<string, string>,
): { property: PoiProperty; count: number }[] {
  const found = pois.flatMap((poi) => poiProperties(poi, typeOverrides));
  return PROPERTIES.map((property) => ({
    property,
    count: found.filter((candidate) => candidate === property).length,
  })).filter((entry) => entry.count > 0);
}
