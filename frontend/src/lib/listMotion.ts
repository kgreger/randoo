// Motion for cards that drop out of a list: they shrink away into the
// background, the dashed line below them grows across the gap, then the rest
// springs up and closes it. Without it a card is gone in an instant, and it
// looks as if nothing had happened.

const LEAVE_MS = 180;
const LEAVE_EASING = "cubic-bezier(0.4, 0, 0.8, 0.5)";
// How long the dashed line takes to reach up to the card above the gap.
const LINE_MS = 140;
const LINE_EASING = "cubic-bezier(0.3, 0, 0.2, 1)";
// The spring that closes the gap, described as in SwiftUI: a duration (one
// swing without damping) and a bounce from 0 (none) to 1 (endless).
const SPRING_MS = 360;
const MAX_BOUNCE = 0.4;
// How far the rows shoot past their place, less than the gap between two cards.
// Without a limit a long way would swing by half a card.
const OVERSHOOT_PX = 6;
const FRAME_MS = 1000 / 60;

/** When a row has gone and the others are in place, give or take the last swing. */
export const LIST_MOTION_MS = LEAVE_MS + LINE_MS + SPRING_MS;
const GHOST_CLASS = "leaving-ghost";

export interface ListSnapshot {
  tops: Map<HTMLElement, number>;
  leaving: { element: HTMLElement; ghost: HTMLElement; top: number }[];
  /** An earlier gap was still closing. */
  moving: boolean;
}

const closing = new WeakMap<Element, Animation[]>();

function rowsOf(list: HTMLElement): HTMLElement[] {
  return (Array.from(list.children) as HTMLElement[]).filter((row) => !row.classList.contains(GHOST_CLASS));
}

function isMarker(row: HTMLElement): boolean {
  return row.classList.contains("poi-gap");
}

/** The line and the label of a gap marker, nothing for any other row. */
function lineParts(row: HTMLElement): HTMLElement[] {
  return isMarker(row) ? (Array.from(row.children) as HTMLElement[]) : [];
}

// Only what is on screen or close to it is worth moving: a list can hold
// hundreds of cards.
function nearScreen(rect: DOMRect): boolean {
  return rect.bottom > -window.innerHeight && rect.top < 2 * window.innerHeight;
}

/** A spring's way from `shift` pixels off to its place, as one value per
 * frame: works everywhere, unlike linear() easings. */
function springUp(shift: number): number[] {
  const distance = Math.abs(shift);
  if (distance < 1) return [0];
  const overshoot = Math.log(Math.min(0.9, OVERSHOOT_PX / distance));
  const damping = Math.max(1 - MAX_BOUNCE, -overshoot / Math.hypot(Math.PI, overshoot));
  const speed = (2 * Math.PI) / SPRING_MS;
  const decay = damping * speed;
  const swing = speed * Math.sqrt(1 - damping * damping);
  // Over once less than a third of a pixel is left to see.
  const frames = Math.ceil(Math.max(SPRING_MS / 2, Math.log(distance * 3) / decay) / FRAME_MS);
  return Array.from({ length: frames + 1 }, (_, i) => {
    const t = i * FRAME_MS;
    const left = Math.exp(-decay * t) * (Math.cos(swing * t) + (decay / swing) * Math.sin(swing * t));
    return i === frames ? 0 : shift * left;
  });
}

function play(element: HTMLElement, keyframes: Keyframe[], options: KeyframeAnimationOptions): void {
  closing.set(element, [...(closing.get(element) ?? []), element.animate(keyframes, options)]);
}

/** Moves the upper end of a marker's line, negative is up. The label stays at the
 * middle of the line. */
function stretch(marker: HTMLElement, tops: number[], options: KeyframeAnimationOptions): void {
  const [line, label] = lineParts(marker);
  play(line, tops.map((top) => ({ marginTop: `${top.toFixed(2)}px` })), options);
  play(label, tops.map((top) => ({ transform: `translateY(${(top / 2).toFixed(2)}px)` })), options);
}

/** The list as it is on screen right now, a running motion included. To be
 * taken before the rows change, naming the cards about to go. */
export function snapshotList(list: HTMLElement, isLeaving: (row: HTMLElement) => boolean): ListSnapshot {
  const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
  const snapshot: ListSnapshot = { tops: new Map(), leaving: [], moving: false };
  for (const row of rowsOf(list)) {
    const rect = row.getBoundingClientRect();
    const top = rect.top - origin;
    snapshot.tops.set(row, top);
    if (!isLeaving(row) || !nearScreen(rect)) continue;
    const ghost = row.cloneNode(true) as HTMLElement;
    ghost.classList.add(GHOST_CLASS);
    // Only a picture of the card: nothing finds, reads out or focuses it.
    delete ghost.dataset.poiId;
    delete ghost.dataset.waypointId;
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    Object.assign(ghost.style, {
      top: `${top}px`,
      left: `${row.offsetLeft}px`,
      width: `${row.offsetWidth}px`,
      height: `${row.offsetHeight}px`,
    });
    snapshot.leaving.push({ element: row, ghost, top });
  }
  // Whatever still moves ends here: scrolling to a row must see its final
  // place, and the new motion starts from the places noted above.
  for (const row of snapshot.tops.keys()) {
    for (const element of [row, ...lineParts(row)]) {
      for (const motion of closing.get(element) ?? []) {
        if (motion.playState === "running") snapshot.moving = true;
        motion.cancel();
      }
      closing.delete(element);
    }
  }
  return snapshot;
}

/** Plays the way from the snapshot to the list as it is now. */
export function animateFrom(list: HTMLElement, snapshot: ListSnapshot): void {
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  for (const { element, ghost } of snapshot.leaving) {
    if (element.isConnected) continue;
    list.append(ghost);
    const gone = calm ? { opacity: 0 } : { opacity: 0, transform: "scale(0.6)", filter: "blur(3px)" };
    const here = calm ? { opacity: 1 } : { opacity: 1, transform: "scale(1)", filter: "blur(0)" };
    const animation = ghost.animate([here, gone], { duration: LEAVE_MS, easing: LEAVE_EASING, fill: "forwards" });
    animation.onfinish = animation.oncancel = () => ghost.remove();
  }
  if (calm) return;

  const rows = rowsOf(list);
  const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
  // Measured in one go, before anything moves again.
  const places = rows.map((row) => {
    const rect = row.getBoundingClientRect();
    const before = snapshot.tops.get(row);
    const way = before === undefined ? 0 : before - (rect.top - origin);
    return { row, rect, before, shift: Math.max(-window.innerHeight, Math.min(window.innerHeight, way)) };
  });
  // A marker belongs to the card below it and moves with it, also one that only
  // now appears or has changed its height.
  places.forEach((place, i) => {
    if (isMarker(place.row) && places[i + 1]) place.shift = places[i + 1].shift;
  });
  // How much farther a marker is from the card above it than it will be.
  const wayAbove = (i: number) => (isMarker(rows[i]) ? places[i].shift - (places[i - 1]?.shift ?? 0) : 0);

  // Held in place until the card is gone and the line has grown across the gap.
  // Not when cards go in quick succession: the gaps would add up and push the
  // next card out of sight.
  const leaveMs = snapshot.moving ? 0 : LEAVE_MS;
  const lineMs = !snapshot.moving && rows.some((_, i) => wayAbove(i) >= 1) ? LINE_MS : 0;
  const delay = leaveMs + lineMs;

  places.forEach(({ row, rect, before, shift }, i) => {
    if (!nearScreen(rect)) return;
    const path = springUp(shift);
    if (path.length > 1) {
      play(
        row,
        path.map((y) => ({ transform: `translateY(${y.toFixed(2)}px)` })),
        { duration: (path.length - 1) * FRAME_MS, delay, fill: "backwards" },
      );
    }

    if (wayAbove(i) < 1) return;
    // The upper end of the line stays at the card above while the lower one
    // comes up.
    const pathAbove = springUp(places[i - 1]?.shift ?? 0);
    const frames = Math.max(path.length, pathAbove.length);
    const tops = Array.from({ length: frames }, (_, f) => (pathAbove[f] ?? 0) - (path[f] ?? 0));
    stretch(row, tops, { duration: (frames - 1) * FRAME_MS, delay, fill: lineMs ? "none" : "backwards" });
    if (!lineMs) return;
    // Until then it is as long as it was, or not there yet.
    const start = before === undefined ? rect.height : before - (rect.top - origin + shift);
    const growing: KeyframeAnimationOptions = { duration: lineMs, delay: leaveMs, fill: "backwards" };
    stretch(row, [start, tops[0]], { ...growing, easing: LINE_EASING });
    if (before === undefined) play(lineParts(row)[1], [{ opacity: 0 }, { opacity: 1 }], growing);
  });
}
