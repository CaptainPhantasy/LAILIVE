// Color helpers for a company's own documents and emails. Every color a company picks is
// used as given wherever it can be read; where text sits on it or is set in it, it is
// darkened just enough to reach 4.5:1 against white (WCAG AA), never replaced.
export const isColor = value => /^#[0-9a-fA-F]{6}$/.test(String(value || ''));
const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = parts => `#${parts.map(part => Math.max(0, Math.min(255, Math.round(part))).toString(16).padStart(2, '0')).join('')}`;
export const luminance = hex => {
  const [r, g, b] = channels(hex).map(c => c / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

// The color as given, darkened until text in it reads on white, and white text reads on it.
export function readableAccent(hex, fallback = '#244337') {
  let color = isColor(hex) ? hex.toLowerCase() : fallback;
  for (let i = 0; i < 20 && contrast(color, '#ffffff') < 4.5; i += 1) color = toHex(channels(color).map(part => part * 0.88));
  return color;
}
// A pale wash of the color for bands behind dark text: `amount` of it, the rest white.
export const wash = (hex, amount = 0.1) => toHex(channels(hex).map(part => 255 - (255 - part) * amount));

// The three colors a company's pages use. Older records hold one color; the other two then
// follow the first, so nothing changes for a company that never picks them.
//   primary    headings, rules, the line that carries the total
//   secondary  the button the customer is meant to press
//   tertiary   links and small accents
export function palette({ brandColor, secondaryColor, tertiaryColor } = {}) {
  const primary = readableAccent(brandColor);
  const secondary = isColor(secondaryColor) ? readableAccent(secondaryColor) : primary;
  const tertiary = isColor(tertiaryColor) ? readableAccent(tertiaryColor) : primary;
  return { primary, secondary, tertiary };
}
