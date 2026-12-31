// Motion for cards that drop out of a list: they shrink away into the
// background, the dashed line next to them grows across the gap, then the rest
// springs up and closes it. Without it a card is gone in an instant, and it
// looks as if nothing had happened.

const LEAVE_MS = 180;
const LEAVE_EASING = "cubic-bezier(0.4, 0, 0.8, 0.5)";
// How long the dashed line takes to grow across the gap.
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
// A dash of the line and the space after it, as in .poi-gap-line.
const DASH_PX = 11;

/** When a row has gone and the others are in place, give or take the last swing. */
export const LIST_MOTION_MS = LEAVE_MS + LINE_MS + SPRING_MS;
const GHOST_CLASS = "leaving-ghost";
const BRIDGE_CLASS = "gap-bridge";

export interface ListSnapshot {
  /** In the order of the list. */
  rows: { row: HTMLElement; top: number; lineHeight: number; label: string }[];
  leaving: { element: HTMLElement; ghost: HTMLElement }[];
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

function box(parent: HTMLElement, className: string, top: number, height: number): HTMLElement {
  const element = document.createElement("div");
  element.className = className;
  element.style.top = `${top}px`;
  element.style.height = `${height}px`;
  parent.append(element);
  return element;
}

function slide(ways: number[]): Keyframe[] {
  return ways.map((y) => ({ transform: `translateY(${y.toFixed(2)}px)` }));
}

interface Gap {
  marker: HTMLElement;
  /** Its line in the list, once everything is in place. */
  top: number;
  height: number;
  /** How much longer the line is until the gap closes. */
  extra: number;
  /** The markers above and below the cards that left. */
  upper?: { lineHeight: number; label: string };
  lower?: { lineHeight: number; label: string };
  above?: HTMLElement;
  below?: HTMLElement;
  /** The ways of the cards above and below. */
  pathAbove: number[];
  pathBelow: number[];
}

/** Draws the line across a gap in place of the marker's own one. Everything
 * moves by transforms, as the cards do: any other property would lag behind them
 * and the line would stick out into the card above. */
function bridgeGap(list: HTMLElement, gap: Gap, leaveMs: number, lineMs: number): void {
  const { marker, height, extra, upper, lower, pathAbove, pathBelow } = gap;
  const [line, label] = lineParts(marker);
  const left = list.getBoundingClientRect().left + list.clientLeft;
  const length = height + extra;
  const delay = leaveMs + lineMs;
  const frames = Math.max(pathAbove.length, pathBelow.length);
  const closing: KeyframeAnimationOptions = { duration: (frames - 1) * FRAME_MS, delay, fill: "both" };
  const growing: KeyframeAnimationOptions = { duration: lineMs, delay: leaveMs, easing: LINE_EASING, fill: "both" };
  // What is left of the extra length, frame by frame.
  const rest = Array.from({ length: frames }, (_, f) => (pathBelow[f] ?? 0) - (pathAbove[f] ?? 0));

  // Cuts off whatever goes beyond the card above.
  const bridge = box(list, `${GHOST_CLASS} ${BRIDGE_CLASS}`, gap.top, length);
  bridge.setAttribute("aria-hidden", "true");
  const end = bridge.animate(slide(Array.from({ length: frames }, (_, f) => pathAbove[f] ?? 0)), closing);
  end.onfinish = end.oncancel = () => bridge.remove();

  // The upper line grows down, the lower one up, two of them meet halfway: a
  // whole number of dashes from the lower end, so that they fit together.
  const half = Math.round(length / 2 / DASH_PX) * DASH_PX;
  const meet = upper ? (lower ? length - half : length) : 0;
  const parts = [
    { top: 0, size: meet, from: (upper?.lineHeight ?? 0) - meet },
    { top: meet, size: length - meet, from: length - meet - (lower?.lineHeight ?? 0) },
  ];
  for (const { top, size, from } of parts) {
    if (size <= 0) continue;
    const part = box(bridge, "gap-bridge-part", top, size);
    part.style.left = `${line.getBoundingClientRect().left - left}px`;
    const dashes = box(part, "poi-gap-line", 0, size);
    part.animate(slide(rest.map((y) => y - extra)), closing);
    if (lineMs) dashes.animate(slide([from, 0]), growing);
  }
  play(line, [{ opacity: 0 }, { opacity: 0 }], { duration: delay + (frames - 1) * FRAME_MS });

  // The label stays at the middle of the line.
  play(label, slide(rest.map((y) => -y / 2)), { ...closing, fill: lineMs ? "none" : "backwards" });
  if (!lineMs) return;
  const middle = -extra / 2;
  const atUpper = ((upper?.lineHeight ?? 0) - height) / 2 - extra;
  const atLower = (height - (lower?.lineHeight ?? 0)) / 2;
  const from = upper && lower ? middle : upper ? atUpper : atLower;
  play(label, slide([from, middle]), { ...growing, fill: "backwards" });
  if (!upper === !lower) {
    play(label, [{ opacity: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 1 }], { ...growing, fill: "backwards" });
  }
  // The ends of the line within the cards, where there were none.
  const ending = { ...growing, easing: "linear", fill: "backwards" } as const;
  const ends = [{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }];
  if (!upper && gap.above) play(gap.above, ends, { ...ending, pseudoElement: "::after" });
  if (!lower && gap.below) play(gap.below, ends, { ...ending, pseudoElement: "::before" });
  if (!upper || !lower) return;
  // Two labels run into each other and become the new one.
  for (const [text, start] of [[upper.label, atUpper], [lower.label, atLower]] as const) {
    const old = box(bridge, "poi-gap-label", 0, label.offsetHeight);
    old.textContent = text;
    old.style.left = `${label.getBoundingClientRect().left - left}px`;
    old.style.top = `${length - (height + label.offsetHeight) / 2}px`;
    old.animate(slide([start, middle]), growing);
    old.animate([{ opacity: 1 }, { opacity: 0, offset: 0.7 }, { opacity: 0 }], growing);
  }
}

/** The list as it is on screen right now, a running motion included. To be
 * taken before the rows change, naming the cards about to go. */
export function snapshotList(list: HTMLElement, isLeaving: (row: HTMLElement) => boolean): ListSnapshot {
  const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
  const snapshot: ListSnapshot = { rows: [], leaving: [], moving: false };
  for (const row of rowsOf(list)) {
    const rect = row.getBoundingClientRect();
    const top = rect.top - origin;
    const [line, label] = lineParts(row);
    snapshot.rows.push({ row, top, lineHeight: line?.getBoundingClientRect().height ?? 0, label: label?.textContent ?? "" });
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
    snapshot.leaving.push({ element: row, ghost });
  }
  // Whatever still moves ends here: scrolling to a row must see its final
  // place, and the new motion starts from the places noted above.
  list.querySelectorAll(`.${BRIDGE_CLASS}`).forEach((bridge) => bridge.remove());
  for (const { row } of snapshot.rows) {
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

  // Line ends that stay and grow instead of leaving with their card.
  const staying = new Set<HTMLElement>();

  const rows = rowsOf(list);
  const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
  const old = new Map(snapshot.rows.map((entry, i) => [entry.row, { ...entry, i }]));
  // Measured in one go, before anything moves again.
  const places = rows.map((row) => {
    const rect = row.getBoundingClientRect();
    const before = old.get(row);
    const way = before === undefined ? 0 : before.top - (rect.top - origin);
    return { row, rect, before, shift: Math.max(-window.innerHeight, Math.min(window.innerHeight, way)) };
  });
  // A marker belongs to the card below it and moves with it, also one that only
  // now appears or has changed its height.
  places.forEach((place, i) => {
    if (isMarker(place.row) && places[i + 1]) place.shift = places[i + 1].shift;
  });

  const gaps: Gap[] = [];
  places.forEach(({ row, rect, before, shift }, i) => {
    if (calm || !isMarker(row) || !nearScreen(rect)) return;
    const above = places[i - 1];
    const extra = shift - (above?.shift ?? 0);
    if (extra < 1) return;
    const upper = snapshot.rows[(above?.before?.i ?? -1) + 1];
    const hasUpper = upper !== undefined && upper.row !== row && isMarker(upper.row);
    if (hasUpper) staying.add(upper.row);
    const line = lineParts(row)[0].getBoundingClientRect();
    gaps.push({
      marker: row,
      top: line.top - origin,
      height: line.height,
      extra,
      upper: hasUpper ? upper : undefined,
      lower: before,
      above: above?.row,
      below: places[i + 1]?.row,
      pathAbove: springUp(above?.shift ?? 0),
      pathBelow: springUp(shift),
    });
  });

  for (const { element, ghost } of snapshot.leaving) {
    if (element.isConnected || staying.has(element)) continue;
    list.append(ghost);
    const gone = calm ? { opacity: 0 } : { opacity: 0, transform: "scale(0.6)", filter: "blur(3px)" };
    const here = calm ? { opacity: 1 } : { opacity: 1, transform: "scale(1)", filter: "blur(0)" };
    const animation = ghost.animate([here, gone], { duration: LEAVE_MS, easing: LEAVE_EASING, fill: "forwards" });
    animation.onfinish = animation.oncancel = () => ghost.remove();
  }
  if (calm) return;

  // Held in place until the card is gone and the line has grown across the gap.
  // Not when cards go in quick succession: the gaps would add up and push the
  // next card out of sight.
  const leaveMs = snapshot.moving ? 0 : LEAVE_MS;
  const lineMs = !snapshot.moving && gaps.length > 0 ? LINE_MS : 0;

  for (const gap of gaps) bridgeGap(list, gap, leaveMs, lineMs);
  for (const { row, rect, shift } of places) {
    const path = springUp(shift);
    if (path.length < 2 || !nearScreen(rect)) continue;
    play(row, slide(path), { duration: (path.length - 1) * FRAME_MS, delay: leaveMs + lineMs, fill: "backwards" });
  }
}
