/**
 * Finding room on the page for OmniMemory's small things (the "fits" chip,
 * the "Added" note) without covering anything of the site's: its buttons,
 * its text, the message box, or a layer it draws on top (a banner, a menu).
 */

export interface Spot {
  left: number;
  top: number;
  width: number;
  height: number;
}

const OURS = new Set(['omnimemory-root', 'omnimemory-veil']);
const INTERACTIVE =
  'button, a[href], input, textarea, select, label, [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="switch"], [contenteditable="true"]';
const MEDIA = new Set(['IMG', 'SVG', 'svg', 'CANVAS', 'VIDEO', 'PICTURE']);

/**
 * Part of a layer drawn over the page (a banner, a menu, a dialog), not the
 * message box's own. Sites also make whole columns sticky (ChatGPT's chat
 * is): those only count when raised or small.
 */
export function floatsOver(el: Element, composer: Element | null): boolean {
  for (let current: Element | null = el; current && current !== document.body; current = current.parentElement) {
    if (composer && current.contains(composer)) return false;
    const style = getComputedStyle(current);
    const raised = parseInt(style.zIndex, 10) > 0;
    if (style.position === 'fixed') return true;
    if (style.position === 'absolute' && raised) return true;
    if (style.position === 'sticky' && (raised || current.getBoundingClientRect().height < window.innerHeight * 0.4)) {
      return true;
    }
  }
  return false;
}

/** Something you'd read or click: text, a picture, a control. */
function isContent(el: Element): boolean {
  if (MEDIA.has(el.tagName)) return true;
  const control = el.closest(INTERACTIVE);
  if (control && control.getBoundingClientRect().width < 480) return true;
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) return true;
  }
  return false;
}

/** The page element under a point, skipping OmniMemory's own. */
function siteAt(x: number, y: number): Element | null {
  return document.elementsFromPoint(x, y).find((el) => !OURS.has(el.tagName.toLowerCase())) ?? null;
}

/** Would something drawn here cover the site's text, controls, message box or a layer on top? */
export function coversSite(spot: Spot, composer: Element | null, box: Element | null): boolean {
  if (spot.left < 4 || spot.top < 4 || spot.left + spot.width > window.innerWidth - 4) return true;
  if (spot.top + spot.height > window.innerHeight - 4) return true;
  const ys = [spot.top + 4, spot.top + spot.height / 2, spot.top + spot.height - 4];
  for (let x = spot.left + 4; x <= spot.left + spot.width - 4; x += 14) {
    for (const y of ys) {
      const hit = siteAt(x, y);
      if (!hit) continue;
      if (box?.contains(hit) || isContent(hit) || floatsOver(hit, composer)) return true;
    }
  }
  return false;
}

/**
 * Where to draw something `width` wide beside the Memory button: to its
 * left on the same line if that's free, else on the other side of the
 * message box, else just above the button; lined up with the button's right
 * edge. Null if none of those is free.
 */
export function besideButton(
  pill: { left: number; top: number; width: number; height: number },
  width: number,
  composer: Element | null,
  box: Element | null,
): { left: number; top: number } | null {
  const gap = 4;
  const candidates: Spot[] = [{ left: pill.left - gap - width, top: pill.top, width, height: pill.height }];
  if (box) {
    const rect = box.getBoundingClientRect();
    const below = pill.top >= rect.bottom - 1;
    candidates.push({
      left: pill.left + pill.width - width,
      top: below ? rect.top - pill.height - 6 : rect.bottom + 6,
      width,
      height: pill.height,
    });
  }
  // Last, just above the button.
  candidates.push({
    left: pill.left + pill.width - width,
    top: pill.top - pill.height - gap,
    width,
    height: pill.height,
  });
  const free = candidates.find((spot) => !coversSite(spot, composer, box));
  return free ? { left: free.left, top: free.top } : null;
}

let ruler: CanvasRenderingContext2D | null | undefined;

/** How wide a line of 12px text is, plus `padding` (for the "Added" note). */
export function textWidth(text: string, padding: number): number {
  if (ruler === undefined) {
    try {
      ruler = document.createElement('canvas').getContext('2d');
      if (ruler)
        ruler.font = "12px 'Geist Variable', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
    } catch {
      ruler = null;
    }
  }
  return Math.ceil((ruler ? ruler.measureText(text).width : text.length * 6.6) + padding);
}
