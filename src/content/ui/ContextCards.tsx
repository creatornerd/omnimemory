import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type { SiteAdapter } from '../adapters';
import { Mark } from './Mark';
import { findBlocks, isDark, type Box, type ContextBlock } from './veil';

/** How often to look for blocks while the page is changing. */
const SCAN_MS = 700;

interface Placed {
  key: string;
  kind: ContextBlock['kind'];
  memories: string[];
  background: string;
  box: Box;
  clip: Box;
  editing: boolean;
}

const sameBox = (a: Box, b: Box) =>
  Math.round(a.top) === Math.round(b.top) &&
  Math.round(a.left) === Math.round(b.left) &&
  Math.round(a.right) === Math.round(b.right) &&
  Math.round(a.bottom) === Math.round(b.bottom);

function samePlaced(a: Placed[], b: Placed[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, i) =>
        item.key === b[i].key &&
        item.editing === b[i].editing &&
        item.background === b[i].background &&
        item.memories.join('\n') === b[i].memories.join('\n') &&
        sameBox(item.box, b[i].box) &&
        sameBox(item.clip, b[i].clip),
    )
  );
}

/** Colours for text drawn on the page's own background. */
function palette(background: string): CSSProperties {
  const dark = isDark(background);
  return {
    '--under': background || 'var(--bg)',
    '--v-ink': dark ? '#ecece9' : '#1b1b19',
    '--v-ink-2': dark ? '#a9a8a2' : '#6a6964',
    '--v-brand': dark ? '#8fa3f5' : '#3b5bdb',
    '--v-line': dark ? 'rgb(255 255 255 / 0.14)' : 'rgb(0 0 0 / 0.12)',
  } as CSSProperties;
}

/**
 * Draws a tidy card over each OmniMemory context block, in the message box
 * and in sent messages. Only what you see changes: the chatbot still gets
 * the full text. "Show" reveals the text; putting the caret inside the
 * block (to edit it) does too.
 */
export function ContextCards({ adapter }: { adapter: SiteAdapter }) {
  const blocks = useRef<ContextBlock[]>([]);
  const [placed, setPlaced] = useState<Placed[]>([]);
  const [shown, setShown] = useState<Set<string>>(new Set());

  useEffect(() => {
    let frame = 0;
    let dirty = true;
    let typing: ReturnType<typeof setTimeout> | undefined;

    const measure = () => {
      frame = 0;
      const next: Placed[] = [];
      for (const block of blocks.current) {
        const box = block.measure();
        if (!box) continue;
        next.push({
          key: block.key,
          kind: block.kind,
          memories: block.memories,
          background: block.background,
          box,
          clip: block.clip(),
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
      schedule();
    };

    // Only search the page again once something on it has changed.
    const observer = new MutationObserver(() => {
      dirty = true;
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    const onInput = () => {
      clearTimeout(typing);
      typing = setTimeout(() => scan(true), 120);
      schedule();
    };

    scan(true);
    const timer = setInterval(() => scan(), SCAN_MS);
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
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

  return (
    <>
      {placed.map((item) => {
        const { box, clip } = item;
        const width = box.right - box.left;
        const height = box.bottom - box.top;
        const inset = {
          top: Math.max(0, clip.top - box.top),
          right: Math.max(0, box.right - clip.right),
          bottom: Math.max(0, box.bottom - clip.bottom),
          left: Math.max(0, clip.left - box.left),
        };
        if (inset.top + inset.bottom >= height - 2 || inset.left + inset.right >= width - 2) return null;
        if (item.editing) return null;

        const n = item.memories.length;
        const count = n === 1 ? '1 memory' : `${n} memories`;
        const title = item.kind === 'draft' ? `Adding ${count} from OmniMemory` : `${count} shared from OmniMemory`;
        const style: CSSProperties = {
          ...palette(item.background),
          top: box.top,
          left: box.left,
          width,
          height,
          clipPath: `inset(${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px)`,
        };

        if (shown.has(item.key)) {
          // The text is showing; a small button puts the card back.
          return (
            <div key={item.key} className="om-veil om-veil-open" style={style}>
              <button
                type="button"
                className="om-veil-hide"
                title="Show the card again"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => toggle(item.key)}
              >
                <EyeOff size={12} aria-hidden="true" /> Hide
              </button>
            </div>
          );
        }

        const lines = Math.max(0, Math.floor((height - 34) / 18));
        const listed = item.memories.slice(0, lines);
        const more = n - listed.length;
        return (
          <div key={item.key} className="om-veil" style={style}>
            <button
              type="button"
              className="om-veil-card"
              aria-label={`${title}: ${item.memories.join('; ')}. Show the full text.`}
              title="The chatbot gets the full text. Click to see it."
              onPointerDown={(event) => event.preventDefault()}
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
          </div>
        );
      })}
    </>
  );
}
