// Motion for cards that drop out of a list: they shrink away into the
// background while the rest closes the gap with a slight bounce. Without it a
// card is gone in an instant, and it looks as if nothing had happened.

const LEAVE_MS = 380;
const CLOSE_MS = 520;
// The card is seen going before the others move in.
const CLOSE_DELAY_MS = 110;
const LEAVE_EASING = "cubic-bezier(0.4, 0, 0.8, 0.5)";
// Past 1 on the way: overshoots a little and settles.
const CLOSE_EASING = "cubic-bezier(0.3, 1.4, 0.5, 1)";
const GHOST_CLASS = "leaving-ghost";

export interface ListSnapshot {
  tops: Map<Element, number>;
  leaving: { element: HTMLElement; ghost: HTMLElement; top: number }[];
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

/** The list as it is on screen right now, a running motion included. To be
 * taken before the rows change, naming the cards about to go. */
export function snapshotList(list: HTMLElement, isLeaving: (row: HTMLElement) => boolean): ListSnapshot {
  const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
  const snapshot: ListSnapshot = { tops: new Map(), leaving: [] };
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
  for (const row of snapshot.tops.keys()) closing.get(row)?.cancel();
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
    closing.set(
      row,
      row.animate([{ transform: `translateY(${shift}px)` }, { transform: "none" }], {
        duration: CLOSE_MS,
        delay: CLOSE_DELAY_MS,
        easing: CLOSE_EASING,
        fill: "backwards",
      }),
    );
  }
}
