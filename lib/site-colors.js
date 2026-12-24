// The colors a website is built from, ranked by how much of the page wears them. It reads the
// page's own stylesheets: a color counts once for every element it is really used on, so a
// framework's unused shades never show up. Greys, near-white and near-black are left out.
const FRAMEWORK_GREYS = new Set('0f172a 1e293b 334155 475569 64748b 94a3b8 020617 111827 1f2937 374151 4b5563 6b7280 9ca3af 030712 18181b 27272a 3f3f46 52525b 71717a 212529 343a40 495057 6c757d'.split(' ').map(hex => `#${hex}`));
const clamp = value => Math.max(0, Math.min(255, Math.round(value)));
const hexOf = rgb => `#${rgb.map(part => clamp(part).toString(16).padStart(2, '0')).join('')}`;
const number = (text, whole = 1) => text.endsWith('%') ? parseFloat(text) / 100 * whole : parseFloat(text);
function hslToRgb(h, s, l) {
  const a = s * Math.min(l, 1 - l), f = n => { const k = (n + h / 30) % 12; return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
  return [f(0), f(8), f(4)];
}
function oklchToRgb(l, c, h) {
  const a = c * Math.cos(h * Math.PI / 180), b = c * Math.sin(h * Math.PI / 180);
  const [L, M, S] = [l + 0.3963377774 * a + 0.2158037573 * b, l - 0.1055613458 * a - 0.0638541728 * b, l - 0.0894841775 * a - 1.291485548 * b].map(v => v ** 3);
  return [4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S, -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S, -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S]
    .map(v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
}
// Every color written in a value, as #rrggbb. A mostly see-through one is not the color seen.
export function colorsIn(value) {
  const found = [];
  for (const [text, hex, kind, args] of String(value).matchAll(/#([0-9a-f]{3,8})\b|\b(rgba?|hsla?|oklch)\(([^()]*)\)/gi)) {
    if (hex) {
      if (hex.length === 3 || hex.length === 4) { if (hex.length === 3 || parseInt(hex[3], 16) > 11) found.push(`#${[...hex.slice(0, 3)].map(c => c + c).join('')}`.toLowerCase()); }
      else if (hex.length === 6 || (hex.length === 8 && parseInt(hex.slice(6), 16) > 190)) found.push(`#${hex.slice(0, 6)}`.toLowerCase());
      continue;
    }
    const parts = args.split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3 || (parts[3] && number(parts[3]) < 0.75)) continue;
    const rgb = /^rgb/i.test(kind) ? parts.slice(0, 3).map(part => number(part, 255)) : /^hsl/i.test(kind) ? hslToRgb(((parseFloat(parts[0]) % 360) + 360) % 360, number(parts[1]), number(parts[2])) : oklchToRgb(number(parts[0]), number(parts[1], 0.4), parseFloat(parts[2]) || 0);
    if (rgb.every(Number.isFinite)) found.push(hexOf(rgb));
  }
  return found;
}
const hsl = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  const h = !d ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: d ? d / (1 - Math.abs(2 * l - 1)) : 0, l, chroma: d * 255 };
};
export const isBrandColor = hex => { const { l, chroma } = hsl(hex); return !FRAMEWORK_GREYS.has(hex) && chroma >= 24 && l > 0.07 && l < 0.82; };
const hueGap = (a, b) => { const gap = Math.abs(a - b) % 360; return Math.min(gap, 360 - gap); };

// elements: [{ tag, id, classes: Set, style }]; css: the stylesheets' text joined.
export function siteColors(elements, css, { themeColor = '' } = {}) {
  const vars = new Map(), rules = [];
  for (const [, before, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = before.slice(before.lastIndexOf(';') + 1).trim();
    if (!selectors || selectors.startsWith('@')) continue;
    const declarations = body.split(';').map(line => { const at = line.indexOf(':'); return at < 0 ? null : [line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()]; }).filter(Boolean);
    if (/(^|[\s,])(:root|:host|html|body)\b/.test(selectors)) for (const [name, value] of declarations) if (name.startsWith('--') && !vars.has(name)) vars.set(name, value);
    rules.push([selectors, declarations]);
  }
  const resolve = (value, depth = 0) => depth > 5 || value.length > 2000 ? '' : value.replace(/var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/g, (_, name, spare = '') => resolve(vars.get(name) ?? spare, depth + 1));
  const byClass = new Map(), byTag = new Map(), add = (map, key, item) => { if (!map.has(key)) map.set(key, []); map.get(key).push(item); };
  for (const element of elements) { add(byTag, element.tag, element); for (const name of element.classes) add(byClass, name, element); }
  const pressed = element => element.tag === 'button' || element.tag === 'a' || /\b(btn|button|cta)\b/i.test([...element.classes].join(' '));
  const scores = new Map();
  // A site that names a color its brand, primary or accent has said which ones are its own.
  const NAMED = /(?:^|[-_.])(?:brand|primary|accent|secondary|cta|theme)(?:[-_.]|$)/i;
  const count = (name, value, wearers, selector = '') => {
    const part = name === 'background' || name === 'background-color' || name === 'background-image' ? 3 : name === '--tw-gradient-from' ? 2 : name === 'color' ? 0.5 : name === 'fill' || /^border(-\w+)?-color$|^border(-\w+)?$/.test(name) ? 0.4 : 0;
    if (!part || !wearers.length) return;
    const colors = colorsIn(resolve(value)).filter(isBrandColor), named = NAMED.test(selector) || [...value.matchAll(/var\(\s*--([\w-]+)/g)].some(([, variable]) => NAMED.test(variable)) ? 4 : 1;
    for (const color of colors) {
      const score = scores.get(color) || { color, total: 0, pressed: 0 };
      for (const element of wearers.slice(0, 60)) { 
        // The color of ordinary running text is ink, not a brand color.
        const weight = part === 0.5 ? (/^(a|h[1-3])$/.test(element.tag) ? 1 : named > 1 ? 0.5 : 0.1) : ['body', 'header', 'footer', 'section', 'main'].includes(element.tag) ? 3 : 1;
        score.total += part * weight * named / colors.length; if (part === 3 && pressed(element)) score.pressed += 1;
      }
      scores.set(color, score);
    }
  };
  for (const [selectors, declarations] of rules) {
    if (!declarations.some(([name]) => /^(background|color|fill|border|--tw-gradient-from)/.test(name))) continue;
    for (const selector of selectors.split(',')) {
      const last = selector.trim().split(/[\s>+~]+/).at(-1) || '';
      if (last.length > 200 || /(^|[^\\]):/.test(last) || /\[/.test(last.replace(/\\\[/g, ''))) continue;
      const names = [...last.matchAll(/\.((?:\\.|[\w-])+)/g)].map(([, name]) => name.replace(/\\/g, '')), tag = /^[a-z][a-z0-9]*/i.exec(last)?.[0].toLowerCase() || '', id = /#([\w-]+)/.exec(last)?.[1] || '';
      if (!names.length && !tag && !id) continue;
      const pool = names.length ? byClass.get(names[0]) || [] : tag ? byTag.get(tag) || [] : elements;
      const wearers = pool.filter(element => names.every(name => element.classes.has(name)) && (!tag || element.tag === tag) && (!id || element.id === id));
      if (wearers.length) for (const [name, value] of declarations) count(name, value, wearers, last);
    }
  }
  for (const element of elements) if (element.style) for (const line of element.style.split(';')) { const at = line.indexOf(':'); if (at > 0) count(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1), [element]); }
  const theme = colorsIn(themeColor).find(isBrandColor);
  if (theme) { const score = scores.get(theme) || { color: theme, total: 0, pressed: 0 }; score.total += 12; scores.set(theme, score); }

  // Shades of one color are one color: the most worn shade stands for its group.
  const groups = [];
  for (const score of [...scores.values()].sort((a, b) => b.total - a.total)) {
    const hue = hsl(score.color).h, group = groups.find(one => hueGap(one.hue, hue) <= 24);
    if (group) { group.total += score.total; group.pressed += score.pressed; group.shades.push(score); } else groups.push({ hue, total: score.total, pressed: score.pressed, shades: [score] });
  }
  groups.sort((a, b) => b.total - a.total);
  const [first] = groups;
  if (!first) return [];
  const others = groups.slice(1).filter(group => group.total >= first.total * 0.04);
  // The second color is the one buttons wear when that is not the first; it is how a site says "press here".
  const second = [...others].sort((a, b) => b.pressed - a.pressed)[0]?.pressed ? [...others].sort((a, b) => b.pressed - a.pressed)[0] : others[0];
  const picked = [first.shades[0].color, second?.shades[0].color].filter(Boolean);
  const third = others.find(group => group !== second && group.total >= first.total * 0.25)?.shades[0].color
    || first.shades.slice(1).find(shade => shade.total >= first.shades[0].total * 0.1 && Math.abs(hsl(shade.color).l - hsl(first.shades[0].color).l) >= 0.08)?.color;
  if (third) picked.push(third);
  return picked;
}
