/**
 * Reading the page's colours. Sites write them in any CSS format (rgb(),
 * oklch(), color(srgb …), lab() …), and getComputedStyle hands them back
 * unchanged, so they're drawn onto a 1×1 canvas and read back as RGB.
 */

export type Rgba = [r: number, g: number, b: number, a: number];

let pen: CanvasRenderingContext2D | null | undefined;
const known = new Map<string, Rgba | null>();

function fromRgbText(value: string): Rgba | null {
  const match = value.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+)(%?))?\s*\)$/);
  if (!match) return null;
  const alpha = match[4] === undefined ? 1 : Number(match[4]) / (match[5] ? 100 : 1);
  return [Number(match[1]), Number(match[2]), Number(match[3]), alpha];
}

/** Any CSS colour as [r, g, b, alpha], or null if it can't be read. */
export function toRgba(value: string): Rgba | null {
  const text = value.trim();
  if (!text || text === 'transparent') return text ? [0, 0, 0, 0] : null;
  const plain = fromRgbText(text);
  if (plain) return plain;
  if (known.has(text)) return known.get(text)!;

  if (pen === undefined) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      pen = canvas.getContext('2d', { willReadFrequently: true });
    } catch {
      pen = null;
    }
  }
  let found: Rgba | null = null;
  if (pen) {
    // An unreadable colour leaves the old fill style in place, so check it took.
    pen.fillStyle = '#010203';
    pen.fillStyle = text;
    if (pen.fillStyle !== '#010203' || /^#0*10203$/.test(text)) {
      pen.clearRect(0, 0, 1, 1);
      pen.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
      found = [r, g, b, a / 255];
    }
  }
  if (known.size > 200) known.clear();
  known.set(text, found);
  return found;
}

/** Light or dark, for text drawn on this colour. */
export function isDarkColor(value: string): boolean {
  const color = toRgba(value);
  if (!color) return false;
  return (0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]) / 255 < 0.5;
}
