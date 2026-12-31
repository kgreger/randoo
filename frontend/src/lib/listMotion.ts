// Motion for cards that drop out of a list: they shrink away into the
// background, then the rest springs up into the gap. Without it a card is gone
// in an instant, and it looks as if nothing had happened.

const LEAVE_MS = 260;
const LEAVE_EASING = "cubic-bezier(0.4, 0, 0.8, 0.5)";
// The spring that closes the gap, described as in SwiftUI: a duration (one
// swing without damping) and a bounce from 0 (none) to 1 (endless).
const SPRING_MS = 500;
const MAX_BOUNCE = 0.4;
// How far the rows shoot past their place, less than the gap between two cards.
// Without a limit a long way would swing by half a card.
const OVERSHOOT_PX = 6;
const FRAME_MS = 1000 / 60;

/** When a row has gone and the others are in place, give or take the last swing. */
export const LIST_MOTION_MS = LEAVE_MS + SPRING_MS;
const GHOST_CLASS = "leaving-ghost";

export interface ListSnapshot {
  tops: Map<Element, number>;
  leaving: { element: HTMLElement; ghost: HTMLElement; top: number }[];
  /** An earlier gap was still closing. */
  moving: boolean;
}

const closing = new WeakMap<Element, Animation>();

function rowsOf(list: HTMLElement): HTMLElement[] {
  return (Array.from(list.children) as HTMLElement[]).filter((row) => !row.classList.contains(GHOST_CLASS));
}

// Only what is on screen or close to it is worth moving: a list can hold
// hundreds of cards.
function nearScreen(rect: DOMRect): boolean {
  return rect.bottom > -window.innerHeight && rect.top < 2 * window.innerHeight;
}

/** A spring's way from `shift` pixels off to its place, as one keyframe per
 * frame: works everywhere, unlike linear() easings. */
function springUp(shift: number): { keyframes: Keyframe[]; duration: number } {
  const distance = Math.abs(shift);
  const overshoot = Math.log(Math.min(0.9, OVERSHOOT_PX / distance));
  const damping = Math.max(1 - MAX_BOUNCE, -overshoot / Math.hypot(Math.PI, overshoot));
  const speed = (2 * Math.PI) / SPRING_MS;
  const decay = damping * speed;
  const swing = speed * Math.sqrt(1 - damping * damping);
  // Over once less than a third of a pixel is left to see.
  const frames = Math.ceil(Math.max(SPRING_MS / 2, Math.log(distance * 3) / decay) / FRAME_MS);
  const keyframes = Array.from({ length: frames + 1 }, (_, i): Keyframe => {
    const t = i * FRAME_MS;
    const left = Math.exp(-decay * t) * (Math.cos(swing * t) + (decay / swing) * Math.sin(swing * t));
    return { transform: i === frames ? "none" : `translateY(${(shift * left).toFixed(2)}px)` };
  });
  return { keyframes, duration: frames * FRAME_MS };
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
    const motion = closing.get(row);
    if (motion?.playState === "running") snapshot.moving = true;
    motion?.cancel();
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
  const places = rows.map((row) => ({ row, rect: row.getBoundingClientRect() }));
  for (const { row, rect } of places) {
    const before = snapshot.tops.get(row);
    if (before === undefined || !nearScreen(rect)) continue;
    const shift = Math.max(-window.innerHeight, Math.min(window.innerHeight, before - (rect.top - origin)));
    if (Math.abs(shift) < 1) continue;
    const { keyframes, duration } = springUp(shift);
    // Held in place until the card is gone, so the gap is seen before it closes.
    // Not when cards go in quick succession: the gaps would add up and push the
    // next card out of sight.
    const delay = snapshot.moving ? 0 : LEAVE_MS;
    closing.set(row, row.animate(keyframes, { duration, delay, fill: "backwards" }));
  }
}
