import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Eye, EyeOff } from 'lucide-react';
import type { SiteAdapter } from '../adapters';
import { Mark } from './Mark';
import { findBlocks, intersect, isDark, type Box, type ContextBlock } from './veil';
import styles from './veil.css?inline';

/** How often to look for blocks while the page is changing. */
const SCAN_MS = 700;
export const VEIL_TAG = 'omnimemory-veil';

/** Events from a card that the page shouldn't act on. */
const KEPT_IN = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'keydown', 'keyup'];

/** A card's place in the page: an empty box at the top-left of its home. */
interface Slot {
  host: HTMLElement;
  mount: HTMLElement;
}

interface Placed {
  key: string;
  kind: ContextBlock['kind'];
  memories: string[];
  background: string;
  mount: HTMLElement;
  /** Relative to the slot, which moves with the text. */
  top: number;
  left: number;
  width: number;
  height: number;
  /** How much is cut off at the top and bottom by boxes the slot is outside of. */
  cutTop: number;
  cutBottom: number;
  editing: boolean;
}

let shared: CSSStyleSheet | null | undefined;

function makeSlot(): Slot {
  const host = document.createElement(VEIL_TAG);
  host.style.cssText =
    'all: initial; display: block; position: absolute; top: 0; left: 0; width: 0; height: 0; margin: 0; padding: 0; border: 0;';
  // Closed, like the panel: page scripts can't read the memories on the card.
  const shadow = host.attachShadow({ mode: 'closed' });
  try {
    if (shared === undefined) {
      shared = new CSSStyleSheet();
      shared.replaceSync(styles);
    }
    shadow.adoptedStyleSheets = [shared as CSSStyleSheet];
  } catch {
    shared = null;
    const style = document.createElement('style');
    style.textContent = styles;
    shadow.appendChild(style);
  }
  const mount = document.createElement('div');
  shadow.appendChild(mount);
  for (const type of KEPT_IN) host.addEventListener(type, (event) => event.stopPropagation());
  return { host, mount };
}

const near = (a: number, b: number) => Math.round(a) === Math.round(b);

function samePlaced(a: Placed[], b: Placed[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, i) => {
      const other = b[i];
      return (
        item.key === other.key &&
        item.mount === other.mount &&
        item.editing === other.editing &&
        item.background === other.background &&
        item.memories.join('\n') === other.memories.join('\n') &&
        near(item.top, other.top) &&
        near(item.left, other.left) &&
        near(item.width, other.width) &&
        near(item.height, other.height) &&
        near(item.cutTop, other.cutTop) &&
        near(item.cutBottom, other.cutBottom)
      );
    })
  );
}

/** Colours for text drawn on the page's own background. */
function palette(background: string): CSSProperties {
  const dark = isDark(background);
  return {
    '--under': background || (dark ? '#1d1d1c' : '#ffffff'),
    '--v-ink': dark ? '#ecece9' : '#1b1b19',
    '--v-ink-2': dark ? '#a9a8a2' : '#6a6964',
    '--v-brand': dark ? '#8fa3f5' : '#3b5bdb',
    '--v-line': dark ? 'rgb(255 255 255 / 0.14)' : 'rgb(0 0 0 / 0.12)',
    // For the logo.
    '--brand': dark ? '#8fa3f5' : '#3b5bdb',
    '--logo-bg': dark ? '#fafaf8' : '#1b1b19',
    '--logo-ring': dark ? '#1b1b19' : '#fafaf8',
  } as CSSProperties;
}

const EVERYWHERE: Box = {
  top: -Infinity,
  left: -Infinity,
  right: Infinity,
  bottom: Infinity,
};

/**
 * Draws a tidy card over each OmniMemory context block, in the message box
 * and in sent messages. Only what you see changes: the chatbot still gets
 * the full text. "Show" reveals the text; putting the caret inside the
 * block (to edit it) does too.
 *
 * Each card lives next to its text in the page (in the same positioned box),
 * so the browser scrolls and clips it along with the text. It only needs
 * measuring again when the text itself moves within that box.
 */
export function ContextCards({ adapter }: { adapter: SiteAdapter }) {
  const blocks = useRef<ContextBlock[]>([]);
  const slots = useRef(new Map<string, Slot>());
  const [placed, setPlaced] = useState<Placed[]>([]);
  const [shown, setShown] = useState<Set<string>>(new Set());

  useEffect(() => {
    let frame = 0;
    let dirty = true;
    let typing: ReturnType<typeof setTimeout> | undefined;
    const homes = slots.current;

    const measure = () => {
      frame = 0;
      const next: Placed[] = [];
      for (const block of blocks.current) {
        const slot = homes.get(block.key);
        if (!slot || !block.home.isConnected) continue;
        // First time, or the site redrew the box the card was in.
        const { host } = slot;
        const inPlace = block.inFlow ? block.home.firstChild === host : host.parentNode === block.home;
        if (!inPlace) {
          host.style.position = block.inFlow ? 'relative' : 'absolute';
          // Above anything that holds the text with a z-index of its own. Last
          // in its box, the card wins a tie; first (in the flow), it needs one more.
          host.style.zIndex = block.lift === null ? '' : String(block.lift + (block.inFlow ? 1 : 0));
          if (block.inFlow) block.home.insertBefore(host, block.home.firstChild);
          else block.home.appendChild(host);
        }
        const raw = block.measure();
        if (!raw) continue;

        // Keep the card's sides inside everything that cuts off the text, so
        // its border is never sliced. Top and bottom are cut where the text is.
        let sides = EVERYWHERE;
        let cut = EVERYWHERE;
        for (const el of block.clippers) {
          if (!el.isConnected) continue;
          const rect = el.getBoundingClientRect();
          sides = intersect(sides, rect);
          // Boxes the card is inside already cut it off; only the others need doing by hand.
          if (!el.contains(host)) cut = intersect(cut, rect);
        }
        const left = Math.max(raw.left, sides.left);
        const right = Math.min(raw.right, sides.right);
        if (right - left < 24) continue;

        const origin = slot.host.getBoundingClientRect();
        next.push({
          key: block.key,
          kind: block.kind,
          memories: block.memories,
          background: block.background,
          mount: slot.mount,
          top: raw.top - origin.top,
          left: left - origin.left,
          width: right - left,
          height: raw.bottom - raw.top,
          cutTop: Math.max(0, cut.top - raw.top),
          cutBottom: Math.max(0, raw.bottom - cut.bottom),
          editing: block.editing(),
        });
      }
      setPlaced((current) => (samePlaced(current, next) ? current : next));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const scan = (force = false) => {
      if (!dirty && !force) return schedule();
      dirty = false;
      blocks.current = findBlocks(adapter);
      const keys = new Set<string>();
      for (const block of blocks.current) {
        keys.add(block.key);
        if (!homes.has(block.key)) homes.set(block.key, makeSlot());
      }
      for (const [key, slot] of homes) {
        if (keys.has(key)) continue;
        slot.host.remove();
        homes.delete(key);
      }
      schedule();
    };

    // Only search the page again once something on it has changed.
    const observer = new MutationObserver((records) => {
      // Our own cards going in or out don't count.
      const ours = (node: Node) => node.nodeName.toLowerCase() === VEIL_TAG;
      if (records.every((r) => r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].every(ours))) return;
      dirty = true;
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const onInput = () => {
      clearTimeout(typing);
      typing = setTimeout(() => scan(true), 120);
      schedule();
    };

    scan(true);
    const timer = setInterval(() => scan(), SCAN_MS);
    // Cards scroll with their text on their own; this only catches a message
    // box scrolling inside itself, and the rare card that can't sit with its text.
    window.addEventListener('scroll', schedule, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', schedule);
    document.addEventListener('input', onInput, true);
    document.addEventListener('selectionchange', schedule);
    return () => {
      observer.disconnect();
      clearInterval(timer);
      clearTimeout(typing);
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('selectionchange', schedule);
      for (const slot of homes.values()) slot.host.remove();
      homes.clear();
    };
  }, [adapter]);

  // Forget "show" for blocks that are gone (a sent message, an emptied box).
  useEffect(() => {
    setShown((current) => {
      const keys = new Set(placed.map((item) => item.key));
      const kept = [...current].filter((key) => keys.has(key));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [placed]);

  const toggle = (key: string) =>
    setShown((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // Keep the caret in the message box when a card is clicked.
  const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();

  return (
    <>
      {placed.map((item) => {
        const { height, cutTop, cutBottom } = item;
        // The part of the block that can be seen; the card is drawn whole inside it.
        const visible = height - cutTop - cutBottom;
        if (visible < 14 || item.editing) return null;

        const n = item.memories.length;
        const count = n === 1 ? '1 memory' : `${n} memories`;
        const title = item.kind === 'draft' ? `Adding ${count} from OmniMemory` : `${count} shared from OmniMemory`;
        const style: CSSProperties = {
          ...palette(item.background),
          top: item.top,
          left: item.left,
          width: item.width,
          height,
          paddingTop: cutTop + 2,
          paddingBottom: cutBottom + 2,
          clipPath: cutTop || cutBottom ? `inset(${cutTop}px -4px ${cutBottom}px -4px)` : undefined,
        };

        if (shown.has(item.key)) {
          // The text is showing; a small button puts the card back.
          return createPortal(
            <div className="om-veil om-veil-open" style={style}>
              <button
                type="button"
                className="om-veil-hide"
                style={{ bottom: cutBottom + 2 }}
                title="Show the card again"
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => toggle(item.key)}
              >
                <EyeOff size={12} aria-hidden="true" /> Hide
              </button>
            </div>,
            item.mount,
            item.key,
          );
        }

        // Header row 20px, each memory 19px, padding and border 15px.
        const lines = Math.max(0, Math.floor((visible - 4 - 35) / 19));
        const listed = item.memories.slice(0, lines);
        const more = n - listed.length;
        return createPortal(
          <div className="om-veil" style={style} onPointerDown={keepFocus} onMouseDown={keepFocus}>
            <button
              type="button"
              className="om-veil-card"
              aria-label={`${title}: ${item.memories.join('; ')}. Show the full text.`}
              title="The chatbot gets the full text. Click to see it."
              onClick={() => toggle(item.key)}
            >
              <span className="om-veil-head">
                <Mark size={16} />
                <span className="om-veil-title">{title}</span>
                {lines === 0 && n > 0 && <span className="om-veil-inline">{item.memories.join(' · ')}</span>}
                <span className="om-veil-show">
                  <Eye size={12} aria-hidden="true" /> Show
                </span>
              </span>
              {listed.map((memory, index) => (
                <span key={index} className="om-veil-line">
                  {index === listed.length - 1 && more > 0 ? `${memory} · and ${more} more` : memory}
                </span>
              ))}
            </button>
          </div>,
          item.mount,
          item.key,
        );
      })}
    </>
  );
}
