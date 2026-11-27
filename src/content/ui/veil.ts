import { CONTEXT_FOOTER, CONTEXT_HEADER } from '../../core/context';
import type { SiteAdapter } from '../adapters';
import { isTextControl } from '../insert';

/**
 * Finding OmniMemory's context blocks on the page (in the message box and in
 * messages already sent) and where they are on screen, so a tidy card can be
 * drawn over them. The page's own text is never changed: the chatbot still
 * gets the full block.
 */

/** Enough of the header to recognise it, even if a site reformats the rest. */
const HEAD = CONTEXT_HEADER.slice(0, 30);
/** How far past the header to look for the footer. */
const MAX_NODES = 400;
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT']);

export interface Box {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface ContextBlock {
  key: string;
  /** In the message box (not sent yet), or in a message already sent. */
  kind: 'draft' | 'sent';
  memories: string[];
  /** The colour behind the text, used to cover it. */
  background: string;
  /** Where the block is on screen now; null once it's gone. */
  measure(): Box | null;
  /** The part of the screen it can be seen in (scrolling boxes, the viewport). */
  clip(): Box;
  /** The caret is inside the block, so the user is editing it. */
  editing(): boolean;
}

/** The memories listed between the header and the footer. */
export function memoriesIn(text: string): string[] {
  const start = text.indexOf(HEAD);
  if (start < 0) return [];
  const full = text.indexOf(CONTEXT_HEADER, start);
  const afterHeader = full === start ? start + CONTEXT_HEADER.length : text.indexOf(']', start) + 1;
  const end = text.indexOf(CONTEXT_FOOTER, afterHeader);
  return text
    .slice(afterHeader, end < 0 ? undefined : end)
    .split('\n')
    .map((line) => line.replace(/^\s*[-•*]\s*/, '').trim())
    .filter(Boolean);
}

function intersect(a: Box, b: Box): Box {
  return {
    top: Math.max(a.top, b.top),
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

const viewport = (): Box => ({ top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight });

/** Ancestors that cut off what's inside them (scrolling areas and the like). */
function clippers(el: Element): Element[] {
  const found: Element[] = [];
  for (let current: Element | null = el; current && current !== document.body; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (style.overflowY !== 'visible' || style.overflowX !== 'visible') found.push(current);
  }
  return found;
}

function visibleArea(elements: Element[]): Box {
  let box = viewport();
  for (const el of elements) {
    if (!el.isConnected) continue;
    const rect = el.getBoundingClientRect();
    box = intersect(box, rect);
  }
  return box;
}

function parseColor(value: string): [number, number, number, number] | null {
  const parts = value.match(/[\d.]+/g);
  if (!parts || parts.length < 3) return null;
  return [Number(parts[0]), Number(parts[1]), Number(parts[2]), parts.length > 3 ? Number(parts[3]) : 1];
}

/** The first solid background behind `el`. */
function backgroundOf(el: Element | null): string {
  for (let current = el; current; current = current.parentElement) {
    const color = parseColor(getComputedStyle(current).backgroundColor);
    if (color && color[3] >= 0.85) return `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
  }
  return '';
}

/** Light or dark, for text drawn on `background`. */
export function isDark(background: string): boolean {
  const color = parseColor(background);
  if (!color) return false;
  return (0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]) / 255 < 0.5;
}

function usable(node: Text, composer: Element | null, inComposer: boolean): boolean {
  const parent = node.parentElement;
  if (!parent || SKIP.has(parent.tagName)) return false;
  if (!inComposer && composer?.contains(parent)) return false;
  return true;
}

/** Blocks written in the page's text (a rich-text message box, or sent messages). */
function rangesIn(root: Node, composer: Element | null, inComposer: boolean): { range: Range; memories: string[] }[] {
  const found: { range: Range; memories: string[] }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  let from = 0;
  while (node) {
    const at = node.data.indexOf(HEAD, from);
    if (at < 0 || !usable(node, composer, inComposer)) {
      node = walker.nextNode() as Text | null;
      from = 0;
      continue;
    }
    // Look for the footer, in this text node or one of the next few.
    const pieces: string[] = [];
    const ahead = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    ahead.currentNode = node;
    let current: Text | null = node;
    let offset = at;
    let end: { node: Text; index: number } | null = null;
    for (let step = 0; current && step < MAX_NODES; step += 1) {
      const index = current.data.indexOf(CONTEXT_FOOTER, offset + (current === node ? HEAD.length : 0));
      if (index >= 0) {
        pieces.push(current.data.slice(offset, index + CONTEXT_FOOTER.length));
        end = { node: current, index: index + CONTEXT_FOOTER.length };
        break;
      }
      pieces.push(current.data.slice(offset));
      current = ahead.nextNode() as Text | null;
      offset = 0;
    }
    if (!end) {
      // No footer: not one of ours, or still being written.
      from = at + HEAD.length;
      continue;
    }
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(end.node, end.index);
    found.push({ range, memories: memoriesIn(pieces.join('\n')) });
    walker.currentNode = end.node;
    node = end.node;
    from = end.index;
  }
  return found;
}

function rangeBlock(
  key: string,
  kind: ContextBlock['kind'],
  range: Range,
  memories: string[],
  editing: () => boolean,
  cutAt: () => number | null,
): ContextBlock {
  const container = range.commonAncestorContainer;
  const element = container instanceof Element ? container : container.parentElement;
  const cut = element ? clippers(element) : [];
  return {
    key,
    kind,
    memories,
    background: backgroundOf(element),
    measure() {
      if (!range.startContainer.isConnected || !range.endContainer.isConnected || !element) return null;
      const text = range.getBoundingClientRect();
      if (text.height === 0) return null;
      // As wide as the text column, from the header's line to the footer's.
      const column = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const left = Math.min(text.left, column.left + parseFloat(style.paddingLeft));
      const right = Math.max(text.right, column.right - parseFloat(style.paddingRight));
      return { top: text.top - 1, bottom: text.bottom + 1, left: left - 2, right: right + 2 };
    },
    clip() {
      const box = visibleArea(cut);
      const limit = cutAt();
      return limit === null ? box : { ...box, bottom: Math.min(box.bottom, limit) };
    },
    editing,
  };
}

/** Where the block is in a text value: [start, end). */
function locate(value: string): [number, number] | null {
  const at = value.indexOf(HEAD);
  const end = at < 0 ? -1 : value.indexOf(CONTEXT_FOOTER, at);
  return at < 0 || end < 0 ? null : [at, end + CONTEXT_FOOTER.length];
}

/** A plain <textarea> message box: measured by laying its text out in a hidden copy. */
function textareaBlock(el: HTMLTextAreaElement | HTMLInputElement): ContextBlock | null {
  const found = locate(el.value);
  if (!found) return null;

  let cached: { width: number; value: string; top: number; bottom: number } | null = null;
  const layout = () => {
    const width = el.clientWidth;
    const value = el.value;
    if (cached && cached.width === width && cached.value === value) return cached;
    const where = locate(value);
    if (!where) return null;
    const style = getComputedStyle(el);
    const mirror = document.createElement('div');
    for (const prop of [
      'boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight',
      'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'textTransform', 'textIndent',
      'tabSize', 'wordSpacing', 'wordBreak',
    ] as const) {
      mirror.style[prop] = style[prop];
    }
    Object.assign(mirror.style, {
      position: 'absolute',
      visibility: 'hidden',
      top: '0',
      left: '-9999px',
      width: `${width}px`,
      whiteSpace: 'pre-wrap',
      overflowWrap: 'break-word',
      border: '0',
    });
    const first = document.createElement('span');
    const last = document.createElement('span');
    first.textContent = '\u200b';
    last.textContent = '\u200b';
    mirror.append(value.slice(0, where[0]), first, value.slice(where[0], where[1]), last);
    document.body.appendChild(mirror);
    cached = { width, value, top: first.offsetTop, bottom: last.offsetTop + last.offsetHeight };
    mirror.remove();
    return cached;
  };

  const cut = clippers(el);
  return {
    key: 'draft',
    kind: 'draft',
    memories: memoriesIn(el.value.slice(found[0], found[1])),
    background: backgroundOf(el),
    measure() {
      if (!el.isConnected) return null;
      const lines = layout();
      if (!lines) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const origin = rect.top + parseFloat(style.borderTopWidth) - el.scrollTop;
      return {
        top: origin + lines.top - 1,
        bottom: origin + lines.bottom + 1,
        left: rect.left + parseFloat(style.borderLeftWidth),
        right: rect.right - parseFloat(style.borderRightWidth),
      };
    },
    clip: () => visibleArea([el, ...cut]),
    editing() {
      const where = locate(el.value);
      if (document.activeElement !== el || !where) return false;
      const caret = el.selectionEnd ?? 0;
      return caret > where[0] && caret < where[1];
    },
  };
}

/** Every context block on the page right now. */
export function findBlocks(adapter: SiteAdapter): ContextBlock[] {
  const blocks: ContextBlock[] = [];
  const composer = adapter.findComposer();

  if (composer && isTextControl(composer)) {
    const block = textareaBlock(composer);
    if (block) blocks.push(block);
  } else if (composer) {
    rangesIn(composer, composer, true).forEach(({ range, memories }, index) => {
      blocks.push(
        rangeBlock(
          index === 0 ? 'draft' : `draft:${index}`,
          'draft',
          range,
          memories,
          () => {
            const selection = window.getSelection();
            const active = document.activeElement;
            if (!selection?.focusNode || !active || !(active === composer || composer.contains(active))) return false;
            try {
              return range.isPointInRange(selection.focusNode, selection.focusOffset);
            } catch {
              return false;
            }
          },
          () => null,
        ),
      );
    });
  }

  if (!document.body) return blocks;
  // Sent messages scroll behind the message box on most sites; stop the card there.
  const anchor = composer ? adapter.findAnchor(composer) : null;
  const seen = new Map<string, number>();
  for (const { range, memories } of rangesIn(document.body, composer, false)) {
    const id = memories.join('|').slice(0, 200);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    blocks.push(
      rangeBlock(`sent:${n}:${id}`, 'sent', range, memories, () => false, () => {
        if (!anchor?.isConnected) return null;
        return anchor.getBoundingClientRect().top - 4;
      }),
    );
  }
  return blocks;
}
