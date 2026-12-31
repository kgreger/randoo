import type { HoursSegment, Poi } from "./api";

const DAY_MINUTES = 1440;

/** Whether the segments leave no minute of the day out. An unknown state, an
 * open end or a comment ("by appointment") is no plain "open". */
function coversDay(segments: HoursSegment[]): boolean {
  let until = 0;
  for (const segment of [...segments].sort((a, b) => a.s - b.s)) {
    if (segment.u || segment.oe || segment.c || segment.s > until) break;
    until = Math.max(until, segment.e);
  }
  return until >= DAY_MINUTES;
}

/** Open around the clock on every day: from the parsed week where there is one,
 * else only when the value as mapped says so in its plainest forms. */
export function isAlwaysOpen(poi: Pick<Poi, "opening_hours" | "hours_week">): boolean {
  const week = poi.hours_week;
  if (week) {
    return (
      !week.seasonal &&
      week.days?.length === 7 &&
      week.days.every(coversDay) &&
      (!week.ph || coversDay(week.ph))
    );
  }
  return /^(24\/7|(Mo-Su )?00:00-24:00)$/.test(poi.opening_hours?.trim() ?? "");
}
