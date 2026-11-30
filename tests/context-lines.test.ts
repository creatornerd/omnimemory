// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { CONTEXT_FOOTER, CONTEXT_HEADER } from '../src/core';
import { memoriesIn, rangeText } from '../src/content/ui/veil';
import { toRgba } from '../src/content/ui/color';

describe('reading a sent block the way the page shows it', () => {
  it('keeps one line per paragraph, and words split across tags whole', () => {
    // Like Gemini: a paragraph per line, and a word broken up by a highlight.
    const message = document.createElement('div');
    message.innerHTML =
      `<p>${CONTEXT_HEADER}</p><p>- I pro<span>gram</span> VEX robots.</p>` +
      `<p>- I am vegetarian.</p><p>${CONTEXT_FOOTER}</p><p>hello</p>`;
    document.body.appendChild(message);
    const range = document.createRange();
    range.setStart(message.firstChild!.firstChild!, 0);
    const footer = message.children[3].firstChild as Text;
    range.setEnd(footer, footer.data.length);
    expect(memoriesIn(rangeText(range))).toEqual(['I program VEX robots.', 'I am vegetarian.']);
  });

  it('treats a line break as a new line', () => {
    const message = document.createElement('div');
    message.innerHTML = `${CONTEXT_HEADER}<br>- I live in Austin.<br>${CONTEXT_FOOTER}`;
    document.body.appendChild(message);
    const range = document.createRange();
    range.selectNodeContents(message);
    expect(memoriesIn(rangeText(range))).toEqual(['I live in Austin.']);
  });
});

describe('page colours', () => {
  it('reads rgb() and rgba() as written', () => {
    expect(toRgba('rgb(12, 34, 56)')).toEqual([12, 34, 56, 1]);
    expect(toRgba('rgba(31, 30, 29, 0.07)')).toEqual([31, 30, 29, 0.07]);
    expect(toRgba('rgb(12 34 56 / 50%)')).toEqual([12, 34, 56, 0.5]);
    expect(toRgba('transparent')).toEqual([0, 0, 0, 0]);
  });
});
