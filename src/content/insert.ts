/**
 * Putting text into a chatbot's message box.
 *
 * Each site uses a different rich-text editor, and they change without
 * notice, so insertion is a chain of strategies. After each attempt we read
 * the composer back and check the text is really there; if no strategy can be
 * verified the caller falls back to copying to the clipboard.
 *
 * Nothing here ever submits the message.
 */

import { CONTEXT_FOOTER, CONTEXT_HEADER } from '../core/context';

export type InsertStrategy = 'paste' | 'execCommand' | 'beforeinput';

export function isTextControl(el: Element): el is HTMLTextAreaElement | HTMLInputElement {
  return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;
}

/** Current text of a composer, whatever kind of element it is. */
export function readComposerText(el: HTMLElement): string {
  if (isTextControl(el)) return el.value;
  return (el.innerText ?? el.textContent ?? '').replace(/ /g, ' ');
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const nextFrame = () => settle(60);

/**
 * The memory lines of a context block that aren't in `draft`'s block yet,
 * when `draft` already has one: new memories go into that block rather
 * than a second block above it. Null when there's no block to add to.
 */
export function linesToMerge(draft: string, text: string): string[] | null {
  if (!text.startsWith(CONTEXT_HEADER) || !text.endsWith(CONTEXT_FOOTER)) return null;
  const start = draft.indexOf(CONTEXT_HEADER);
  const end = start < 0 ? -1 : draft.indexOf(CONTEXT_FOOTER, start);
  if (end < 0) return null;
  const present = normalize(draft.slice(start, end));
  return text
    .slice(CONTEXT_HEADER.length, -CONTEXT_FOOTER.length)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !present.includes(normalize(line)));
}

/** The context block goes first, and what you typed follows on the very next line. */
export function withContext(draft: string, text: string): string {
  const typed = draft.replace(/^\s+/, '');
  return `${text}\n${typed}`;
}

/** <textarea>: set the value through the native setter so React/Vue notice. */
function setValue(el: HTMLTextAreaElement | HTMLInputElement, next: string, caret: number): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, next);
  else el.value = next;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.focus();
  el.setSelectionRange(caret, caret);
}

function insertIntoTextControl(el: HTMLTextAreaElement | HTMLInputElement, text: string): void {
  const merge = linesToMerge(el.value, text);
  if (merge) {
    if (merge.length === 0) return;
    const at = el.value.indexOf(CONTEXT_FOOTER, el.value.indexOf(CONTEXT_HEADER));
    const next = `${el.value.slice(0, at)}${merge.join('\n')}\n${el.value.slice(at)}`;
    setValue(el, next, next.length);
    return;
  }
  const next = withContext(el.value, text);
  setValue(el, next, next.length);
}

/** Where the first block's footer starts in a rich-text box. */
function findFooter(root: HTMLElement): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let header = false;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (node.data.includes(CONTEXT_HEADER.slice(0, 30))) header = true;
    const offset = node.data.indexOf(CONTEXT_FOOTER);
    if (header && offset >= 0) return { node, offset };
  }
  return null;
}

function caretAt(node: Text, offset: number): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaret(el: HTMLElement, where: 'start' | 'end'): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(where === 'start');
  selection.removeAllRanges();
  selection.addRange(range);
}

/** Synthetic paste: ProseMirror- and Lexical-style editors read clipboardData. */
function tryPaste(el: HTMLElement, text: string): boolean {
  try {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    // An editor that handled the paste itself cancels the native one.
    return event.defaultPrevented;
  } catch {
    return false;
  }
}

/** Deprecated but still the most widely honoured way to type into an editor. */
function tryExecCommand(text: string): boolean {
  try {
    return document.execCommand('insertText', false, text);
  } catch {
    return false;
  }
}

/** Editors built on the beforeinput event (e.g. Slate, newer Lexical). */
function tryBeforeInput(el: HTMLElement, text: string): boolean {
  try {
    const event = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: text,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  } catch {
    return false;
  }
}

export interface InsertOptions {
  /** A short string that must appear once more after insertion than before. */
  probe: string;
  /** Strategy order for rich-text composers. */
  strategies: readonly InsertStrategy[];
  /** Re-resolve the composer: sites sometimes replace the node while typing. */
  refind: () => HTMLElement | null;
}

/**
 * Insert `text` ahead of whatever the user has already typed.
 * Resolves true only when the text is verifiably in the composer.
 */
export async function insertText(el: HTMLElement, text: string, options: InsertOptions): Promise<boolean> {
  // Adding to a block that's already there: only its new lines go in, just
  // above its "[End of context]".
  const merge = linesToMerge(readComposerText(el), text);
  if (merge && merge.length === 0) return true; // all of them are in already
  const probe = normalize(merge ? merge[merge.length - 1] : options.probe);
  const read = () => normalize(readComposerText(options.refind() ?? el));
  const before = countOccurrences(read(), probe);
  const verified = () => countOccurrences(read(), probe) > before;

  if (isTextControl(el)) {
    insertIntoTextControl(el, text);
    await nextFrame();
    return verified();
  }

  if (!el.isContentEditable) return false;
  const hadDraft = normalize(readComposerText(el)).length > 0;
  const payload = merge ? `${merge.join('\n')}\n` : `${text}\n`;

  for (const strategy of options.strategies) {
    const target = options.refind() ?? el;
    // Editors keep their own copy of the selection. On focus they restore it
    // into the DOM a moment later, and they pick up DOM changes
    // asynchronously — so wait on both sides of moving the caret, or the
    // text lands wherever the caret used to be.
    target.focus();
    await settle(50);
    const footer = merge ? findFooter(target) : null;
    if (merge && !footer) return false;
    if (footer) caretAt(footer.node, footer.offset);
    else placeCaret(target, hadDraft ? 'start' : 'end');
    await settle(40);

    if (strategy === 'paste') tryPaste(target, payload);
    else if (strategy === 'execCommand') tryExecCommand(payload);
    else tryBeforeInput(target, payload);

    await nextFrame();
    if (verified()) {
      // Leave the caret after everything so the user can keep typing.
      const current = options.refind() ?? target;
      current.focus();
      placeCaret(current, 'end');
      return true;
    }
  }
  return false;
}
