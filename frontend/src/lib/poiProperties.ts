import { isAlwaysOpen } from "./alwaysOpen";
import type { Poi } from "./api";
import { categoryById } from "./categories";
import { poiBadges } from "./poiBadges";

/** What can speak against a stop, to filter by. In the order they are listed
 * below their type in the filter menu; labels live under "properties.<name>" in the locales. */
const PROPERTIES = ["no_shop", "water_unchecked", "fee", "seasonal", "not_always_open", "hours_unknown"] as const;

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
    no_shop: poi.category_id === "fuel_station" && !badges.includes("shop"),
    water_unchecked: badges.includes("unchecked"),
    fee: badges.includes("fee"),
    seasonal: badges.includes("seasonal"),
    not_always_open: Boolean(poi.opening_hours || poi.hours_week) && !badges.includes("always_open"),
    hours_unknown: hoursUnknown(poi),
  };
  return PROPERTIES.filter((property) => has[property]);
}

/** Points of one type that share a property: what the filter hides at a time. */
export interface PropertyCount {
  key: string;
  typeId: string;
  property: PoiProperty;
  count: number;
}

export function propertyKey(typeId: string, property: PoiProperty): string {
  return `${typeId}/${property}`;
}

/** The properties present among the points of each type, with how many points
 * have each. Not being open around the clock only counts where others of the type
 * are: it would be said of nearly every shop otherwise. */
export function countProperties(pois: Poi[], typeOverrides: Record<string, string>): PropertyCount[] {
  const counts = new Map<string, PropertyCount>();
  const alwaysOpenTypes = new Set(
    pois.filter((poi) => !(poi.id in typeOverrides) && isAlwaysOpen(poi)).map((poi) => poi.category_id),
  );
  for (const poi of pois) {
    for (const property of poiProperties(poi, typeOverrides)) {
      if (property === "not_always_open" && !alwaysOpenTypes.has(poi.category_id)) continue;
      const key = propertyKey(poi.category_id, property);
      const entry = counts.get(key) ?? { key, typeId: poi.category_id, property, count: 0 };
      counts.set(key, { ...entry, count: entry.count + 1 });
    }
  }
  return [...counts.values()].sort((a, b) => PROPERTIES.indexOf(a.property) - PROPERTIES.indexOf(b.property));
}
