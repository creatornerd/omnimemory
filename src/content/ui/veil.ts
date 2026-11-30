import { CONTEXT_FOOTER, CONTEXT_HEADER } from '../../core/context';
import type { SiteAdapter } from '../adapters';
import { isTextControl } from '../insert';
import { isDarkColor, toRgba, type Rgba } from './color';

/**
 * Finding OmniMemory's context blocks on the page (in the message box and in
 * messages already sent) and where they are on screen, so a tidy card can be
 * drawn over them. The page's own text is never changed: the chatbot still
 * gets the full block. Each card is placed inside the same positioned box as
 * its text, so it scrolls with the text instead of chasing it.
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
  /** Where to put the card, so it moves with the text. */
  home: Element;
  /**
   * Put the card first inside `home`, taking no room, rather than last and
   * positioned against it: for text with no positioned box between it and
   * the area it scrolls in.
   */
  inFlow: boolean;
  /**
   * The highest z-index between the text and `home`. A box that holds the
   * text with a z-index of its own (ChatGPT's message box has 1) would
   * otherwise be drawn over the card.
   */
  lift: number | null;
  /** Boxes that cut off the text (scrolling areas and the like), innermost first. */
  clippers: Element[];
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

export function intersect(a: Box, b: Box): Box {
  return {
    top: Math.max(a.top, b.top),
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

/** Ancestors that cut off what's inside them (scrolling areas and the like). */
function clippers(el: Element): Element[] {
  const found: Element[] = [];
  for (let current: Element | null = el; current && current !== document.body; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (style.overflowY !== 'visible' || style.overflowX !== 'visible') found.push(current);
  }
  return found;
}

/** Boxes that absolutely positioned children are placed against. */
function positions(el: Element): boolean {
  const style = getComputedStyle(el);
  return (
    style.position !== 'static' ||
    style.transform !== 'none' ||
    style.filter !== 'none' ||
    style.perspective !== 'none' ||
    /layout|paint|strict|content/.test(style.contain) ||
    /transform|filter|perspective/.test(style.willChange)
  );
}

const scrolls = (style: CSSStyleDeclaration) => /auto|scroll|hidden/.test(style.overflowX + style.overflowY);

/**
 * The card's home, so the card moves (and is cut off) exactly as the text
 * does: the nearest positioned box around the text, if it's inside the area
 * the text scrolls in. Otherwise the nearest plain block around the text,
 * where the card goes in first, taking no room. Never inside an editable
 * area, where the editor would take the card for text.
 */
function homeFor(el: Element, avoid: Element | null): { home: Element; inFlow: boolean } {
  let block: Element | null = null;
  let current: Element | null = avoid?.contains(el) ? avoid.parentElement : el;
  for (
    ;
    current && current !== document.body && current !== document.documentElement;
    current = current.parentElement
  ) {
    if (current instanceof HTMLElement && current.isContentEditable) continue;
    const style = getComputedStyle(current);
    if (positions(current)) return { home: current, inFlow: false };
    if (!block && !avoid && /^(block|flow-root|list-item)$/.test(style.display)) block = current;
    if (scrolls(style) && block) return { home: block, inFlow: true };
  }
  return { home: document.body, inFlow: false };
}

function liftOver(el: Element, home: Element): number | null {
  let top: number | null = null;
  for (let current: Element | null = el; current && current !== home; current = current.parentElement) {
    const z = parseInt(getComputedStyle(current).zIndex, 10);
    if (!Number.isNaN(z)) top = Math.max(top ?? z, z);
  }
  return top;
}

/**
 * The colour you actually see behind `el`: see-through backgrounds (Claude's
 * message bubbles are one) are mixed over the solid one behind them.
 */
function backgroundOf(el: Element | null): string {
  const layers: Rgba[] = [];
  for (let current = el; current; current = current.parentElement) {
    const color = toRgba(getComputedStyle(current).backgroundColor);
    if (!color || color[3] === 0) continue;
    layers.push(color);
    if (color[3] >= 0.99) break;
  }
  if (layers.length === 0) return '';
  const bottom = layers[layers.length - 1];
  let [r, g, b] = bottom[3] >= 0.99 ? bottom : [255, 255, 255];
  for (let i = layers.length - (bottom[3] >= 0.99 ? 2 : 1); i >= 0; i -= 1) {
    const [lr, lg, lb, a] = layers[i];
    r = lr * a + r * (1 - a);
    g = lg * a + g * (1 - a);
    b = lb * a + b * (1 - a);
  }
  return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
}

/** The nearest box around `el` with a background of its own (a message bubble), if it's not the whole page. */
function bubbleOf(el: Element): Element | null {
  for (let current: Element | null = el; current && current !== document.body; current = current.parentElement) {
    const color = toRgba(getComputedStyle(current).backgroundColor);
    if (!color || color[3] === 0 || getComputedStyle(current).display.startsWith('inline')) continue;
    return current.getBoundingClientRect().width < window.innerWidth * 0.8 ? current : null;
  }
  return null;
}

const BLOCK_TAGS = /^(P|DIV|LI|UL|OL|H[1-6]|PRE|BLOCKQUOTE|SECTION|ARTICLE|TABLE|TR)$/;

/**
 * The text of a range with its lines where the page shows them: paragraphs
 * and line breaks become new lines, and words split across nodes (by
 * spellcheck marks, highlights and the like) stay whole.
 */
export function rangeText(range: Range): string {
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node as Text).data;
      return;
    }
    const tag = node instanceof Element ? node.tagName : '';
    if (SKIP.has(tag)) return;
    if (tag === 'BR') {
      out += '\n';
      return;
    }
    const block = BLOCK_TAGS.test(tag);
    if (block) out += '\n';
    node.childNodes.forEach(walk);
    if (block) out += '\n';
  };
  walk(range.cloneContents());
  return out;
}

/** Light or dark, for text drawn on `background`. */
export const isDark = isDarkColor;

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
    // Look for the footer, in this text node or one of the next few. A
    // header that comes first means this block was never finished.
    const ahead = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    ahead.currentNode = node;
    let current: Text | null = node;
    let offset = at;
    let end: { node: Text; index: number } | null = null;
    for (let step = 0; current && step < MAX_NODES; step += 1) {
      const after = offset + (current === node ? HEAD.length : 0);
      const index = current.data.indexOf(CONTEXT_FOOTER, after);
      const again = current.data.indexOf(HEAD, after);
      if (again >= 0 && (index < 0 || again < index)) break;
      if (index >= 0) {
        end = { node: current, index: index + CONTEXT_FOOTER.length };
        break;
      }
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
    found.push({ range, memories: memoriesIn(rangeText(range)) });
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
  composer: Element | null,
): ContextBlock | null {
  const container = range.commonAncestorContainer;
  const element = container instanceof Element ? container : container.parentElement;
  if (!element) return null;
  const place = homeFor(element, kind === 'draft' ? composer : null);
  // The message bubble the block starts in (Claude's sits inside a wider row).
  const start = range.startContainer.parentElement ?? element;
  const bubble = bubbleOf(start);
  return {
    key,
    kind,
    memories,
    background: backgroundOf(start),
    ...place,
    lift: liftOver(element, place.home),
    clippers: clippers(element),
    measure() {
      if (!range.startContainer.isConnected || !range.endContainer.isConnected || !element) return null;
      const text = range.getBoundingClientRect();
      if (text.height === 0) return null;
      // As wide as the text column, from the header's line to the footer's.
      const column = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      let left = Math.min(text.left, column.left + parseFloat(style.paddingLeft));
      let right = Math.max(text.right, column.right - parseFloat(style.paddingRight));
      // Never wider than the bubble's inside, or it would cover the bubble's own edges.
      if (bubble?.isConnected) {
        const box = bubble.getBoundingClientRect();
        const look = getComputedStyle(bubble);
        left = Math.max(left, box.left + bubble.clientLeft + parseFloat(look.paddingLeft) - 2);
        right = Math.min(right, box.right - parseFloat(look.borderRightWidth) - parseFloat(look.paddingRight) + 2);
      }
      return { top: text.top - 1, bottom: text.bottom + 1, left, right };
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

  let cached: {
    width: number;
    value: string;
    top: number;
    bottom: number;
  } | null = null;
  const layout = () => {
    const width = el.clientWidth;
    const value = el.value;
    if (cached && cached.width === width && cached.value === value) return cached;
    const where = locate(value);
    if (!where) return null;
    const style = getComputedStyle(el);
    const mirror = document.createElement('div');
    for (const prop of [
      'boxSizing',
      'fontFamily',
      'fontSize',
      'fontWeight',
      'fontStyle',
      'letterSpacing',
      'lineHeight',
      'paddingTop',
      'paddingRight',
      'paddingBottom',
      'paddingLeft',
      'textTransform',
      'textIndent',
      'tabSize',
      'wordSpacing',
      'wordBreak',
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
    cached = {
      width,
      value,
      top: first.offsetTop,
      bottom: last.offsetTop + last.offsetHeight,
    };
    mirror.remove();
    return cached;
  };

  return {
    key: 'draft',
    kind: 'draft',
    memories: memoriesIn(el.value.slice(found[0], found[1])),
    background: backgroundOf(el),
    ...homeFor(el, el),
    lift: liftOver(el, homeFor(el, el).home),
    clippers: [el, ...clippers(el.parentElement ?? el)],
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
      const block = rangeBlock(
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
        composer,
      );
      if (block) blocks.push(block);
    });
  }

  if (!document.body) return blocks;
  const seen = new Map<string, number>();
  for (const { range, memories } of rangesIn(document.body, composer, false)) {
    const id = memories.join('|').slice(0, 200);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    const block = rangeBlock(`sent:${n}:${id}`, 'sent', range, memories, () => false, composer);
    if (block) blocks.push(block);
  }
  return blocks;
}
