import { readFile } from 'node:fs/promises';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { wash } from './colors.js';

// PDF port of the Legacy AI v2 stationery (tenants/legacy-ai/tools/generate_v2.py
// over the kit's build_layout.py). Every measurement below comes from those two
// files: US Letter, a 6.94-inch text column, the 1.92-inch masthead lockup, the
// named Word styles (font, size, colour, line spacing, space before and after),
// the ruled ledger with a pale heading band, the totals summary and the two-line
// footer. The serif and sans faces are the ones the approved v2 PDFs were
// rendered with (Linux Libertine G for Georgia, Liberation Sans for Arial).
//
// Input is the normalized record from contract.js. This module draws; it does no
// arithmetic and makes no business decisions.

const IN = 72;
const hex = value => rgb(parseInt(value.slice(0, 2), 16) / 255, parseInt(value.slice(2, 4), 16) / 255, parseInt(value.slice(4, 6), 16) / 255);
const LEGACY = { forest: hex('244337'), ink: hex('1D2822'), muted: hex('4C5C51'), rule: hex('ABB7AC'), pale: hex('E9EDE6'), black: hex('000000') };
// A client company's own three colors in the same places. Body text stays near black, so the
// page reads the same whatever the colors are.
const clientColors = ({ primary, secondary, tertiary }) => ({ forest: hex(primary.slice(1)), ink: hex('1B2126'), muted: hex('505A62'), rule: hex('B4BCC2'), pale: hex(wash(primary, 0.08).slice(1)), black: hex('000000'), link: hex(tertiary.slice(1)), mark: hex(secondary.slice(1)) });
const PAGE = { width: 8.5 * IN, height: 11 * IN };
const CONTENT_WIDTH = 6.94 * IN;
const LEFT = ((8.5 - 6.94) / 2) * IN;
const RIGHT = LEFT + CONTENT_WIDTH;
const BODY_TOP = PAGE.height - 1.52 * IN;
const BODY_BOTTOM = 0.96 * IN;
const HEADER_TOP = PAGE.height - 0.50 * IN;
const FOOTER_BOTTOM = 0.40 * IN;
const LOGO_WIDTH = 1.92 * IN;
// A client's logo can be any shape: it fits inside this box, clear of the first line of text.
const LOGO_BOX = { width: 2.4 * IN, height: 0.82 * IN };
const twips = value => value / 20;

// Name: family, size, bold, colour, line multiple, space before, space after, keep with next.
const stylesFor = C => ({
  normal: ['sans', 11, false, C.ink, 1.24, 0, 6],
  title: ['serif', 37, false, C.ink, 1.03, 0, 3, true],
  heading: ['serif', 17, false, C.black, 1.12, 12, 4, true],
  subject: ['serif', 18, false, C.forest, 1.15, 0, 12, true],
  meta: ['sans', 10, false, C.ink, 1.17, 0, 2],
  label: ['sans', 8, true, C.muted, 1.10, 0, 4, true],
  ledger: ['sans', 10.5, false, C.ink, 1.11, 0, 0],
  detail: ['sans', 9.5, false, C.muted, 1.18, 3, 0],
  letter: ['serif', 12, false, C.ink, 1.34, 0, 9],
  footer: ['sans', 8.5, false, C.muted, 1.14, 0, 0],
});
const LABEL_TRACKING = twips(19);

let assets;
const loadAssets = () => assets ||= Promise.all([
  readFile(new URL('./fonts/LiberationSans-Regular.ttf', import.meta.url)),
  readFile(new URL('./fonts/LiberationSans-Bold.ttf', import.meta.url)),
  readFile(new URL('./fonts/LinLibertine-Regular.ttf', import.meta.url)),
  readFile(new URL('./assets/legacy-ai-lockup.png', import.meta.url)),
]).catch(error => { assets = null; throw error; });

// Default line height of each face, as a fraction of the font size (the
// ascent and descent a word processor uses for single spacing).
const METRICS = {
  // Liberation Sans carries a line gap that word processors add above the text.
  sans: { ascent: (1854 + 67) / 2048, descent: 434 / 2048 },
  serif: { ascent: 894 / 1000, descent: 246 / 1000 },
};

export class StationeryError extends Error {
  constructor(message) { super(message); this.name = 'StationeryError'; this.status = 400; }
}

// `brand` dresses the page as a client company: { name, colors: { primary, secondary, tertiary },
// logo: { bytes, mime } or null, footer }. Without it the page is Legacy AI's own, unchanged.
export async function renderStationery(data, { brand, footer = brand ? brand.footer : DEFAULT_FOOTER, labelText } = {}) {
  const C = brand ? clientColors(brand.colors) : LEGACY, STYLES = stylesFor(C);
  const [sansBytes, sansBoldBytes, serifBytes, logoBytes] = await loadAssets();
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const faces = {
    sans: await pdf.embedFont(sansBytes, { subset: true }),
    sansBold: await pdf.embedFont(sansBoldBytes, { subset: true }),
    // The serif file is already reduced to Latin; pdf-lib's own subsetter
    // drops glyphs from it, so it is embedded whole.
    serif: await pdf.embedFont(serifBytes, { subset: false }),
  };
  const logo = !brand ? await pdf.embedPng(logoBytes) : brand.logo?.bytes ? await (brand.logo.mime === 'image/jpeg' ? pdf.embedJpg(brand.logo.bytes) : pdf.embedPng(brand.logo.bytes)) : null;
  const sets = Object.fromEntries(Object.entries(faces).map(([key, face]) => [key, new Set(face.getCharacterSet())]));
  pdf.setTitle(data.subject || data.title);
  pdf.setAuthor(brand ? brand.name : 'Legacy AI');
  pdf.setSubject(data.title);
  pdf.setCreator(brand ? brand.name : 'Legacy AI documents');
  pdf.setProducer(brand ? brand.name : 'Legacy AI');

  const faceFor = (family, bold) => family === 'serif' ? faces.serif : (bold ? faces.sansBold : faces.sans);
  const setFor = (family, bold) => family === 'serif' ? sets.serif : (bold ? sets.sansBold : sets.sans);
  const checkGlyphs = (text, family, bold) => {
    const set = setFor(family, bold);
    for (const char of text) {
      if (/\s/u.test(char)) continue;
      if (!set.has(char.codePointAt(0))) throw new StationeryError(`The character "${char}" cannot be printed in the branded document. Replace it and try again.`);
    }
  };

  const style = (name, overrides = {}) => {
    const [family, size, bold, color, multiple, before, after, keep = false] = STYLES[name];
    return { family, size, bold, color, multiple, before, after, keep, tracking: name === 'label' ? LABEL_TRACKING : 0, ...overrides };
  };
  const lineHeight = s => s.multiple * (METRICS[s.family].ascent + METRICS[s.family].descent) * s.size;
  const descent = s => METRICS[s.family].descent * s.size * s.multiple;
  const widthOf = (raw, s) => {
    const text = raw.replaceAll('\u0000', '');
    return faceFor(s.family, s.bold).widthOfTextAtSize(text, s.size) + s.tracking * Math.max(0, [...text].length - 1);
  };

  // Greedy word wrap that honours embedded line breaks and splits an overlong
  // word rather than letting it run off the page.
  const wrap = (text, s, width) => {
    const out = [];
    for (const raw of String(text).split('\n')) {
      // A hyphen is a break opportunity, as it is in Word: "one-page" may end a
      // line at "one-". Pieces that end in a hyphen join the next without a space.
      const words = raw.split(/ +/).filter(Boolean).flatMap(word => word.split(/(?<=-)(?=[^-])/).map((piece, index, all) => index < all.length - 1 ? piece + '\u0000' : piece));
      if (!words.length) { out.push(''); continue; }
      let line = '';
      for (let word of words) {
        if (widthOf(word, s) > width) {
          // Measure character by character once, so a very long run of text
          // without spaces still lays out in linear time.
          if (line) { out.push(line); line = ''; }
          let piece = '', pieceWidth = 0;
          for (const char of word.replaceAll('\u0000', '')) {
            const charWidth = widthOf(char, s) + (piece ? s.tracking : 0);
            if (piece && pieceWidth + charWidth > width) { out.push(piece); piece = ''; pieceWidth = 0; }
            pieceWidth += piece ? charWidth : widthOf(char, s);
            piece += char;
          }
          word = piece;
        }
        const join = line && !line.endsWith('\u0000') ? ' ' : '';
        const candidate = `${line}${join}${word}`;
        if (widthOf(candidate, s) <= width) line = candidate;
        else { out.push(line); line = word; }
      }
      out.push(line);
    }
    return out.map(line => line.replaceAll('\u0000', ''));
  };
  const drawText = (page, text, x, baseline, s) => {
    if (!text) return;
    checkGlyphs(text, s.family, s.bold);
    const font = faceFor(s.family, s.bold);
    if (!s.tracking) { page.drawText(text, { x, y: baseline, size: s.size, font, color: s.color }); return; }
    let cursor = x;
    for (const char of text) {
      page.drawText(char, { x: cursor, y: baseline, size: s.size, font, color: s.color });
      cursor += font.widthOfTextAtSize(char, s.size) + s.tracking;
    }
  };
  const drawAligned = (page, text, left, width, baseline, s, align) => {
    const x = align === 'right' ? left + width - widthOf(text, s) : align === 'center' ? left + (width - widthOf(text, s)) / 2 : left;
    drawText(page, text, x, baseline, s);
  };
  const hline = (page, x1, x2, y, thickness, color) => page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness, color });

  // ---- Page furniture: masthead and footer, repeated on every page.
  const pages = [];
  let page, y, lastAfter = 0;
  // A client's logo scaled into its box. A square or tall logo is small on a page, so the
  // company's name is set beside it; with no logo the name stands alone.
  let mark;
  const clientMark = () => {
    if (!brand) return null;
    if (mark) return mark;
    const scale = logo ? Math.min(LOGO_BOX.width / logo.width, LOGO_BOX.height / logo.height) : 0;
    const width = logo ? logo.width * scale : 0, height = logo ? logo.height * scale : 0;
    const beside = !logo || logo.width / logo.height < 1.8;
    const room = 3.6 * IN - (logo ? width + 12 : 0);
    let nameStyle = style('heading', { color: C.forest, size: 17, multiple: 1 }), lines = beside && brand.name ? wrap(brand.name, nameStyle, room) : [];
    while (lines.length > 2 && nameStyle.size > 9) { nameStyle = { ...nameStyle, size: nameStyle.size - 1 }; lines = wrap(brand.name, nameStyle, room); }
    return mark = { width, logoHeight: height, height: Math.max(height, lines.length * lineHeight(nameStyle)), lines, nameStyle };
  };
  const masthead = sheet => {
    const box = clientMark();
    const logoHeight = box ? box.height : LOGO_WIDTH * (logo.height / logo.width);
    const rightWidth = CONTENT_WIDTH - 3.80 * IN;
    // The header row is vertically centred; the reference block is two lines.
    const label = style('label', { after: 2 }), meta = style('meta');
    const refHeight = data.reference ? lineHeight(label) + 2 + lineHeight(meta) : 0;
    const rowHeight = Math.max(logoHeight, refHeight);
    const rowTop = HEADER_TOP;
    if (!box) sheet.drawImage(logo, { x: LEFT, y: rowTop - (rowHeight + logoHeight) / 2, width: LOGO_WIDTH, height: logoHeight });
    else {
      const foot = rowTop - (rowHeight + logoHeight) / 2;
      if (logo) sheet.drawImage(logo, { x: LEFT, y: foot + (box.height - box.logoHeight) / 2, width: box.width, height: box.logoHeight });
      if (box.lines.length) {
        const s = box.nameStyle; let top = foot + (box.height + box.lines.length * lineHeight(s)) / 2;
        for (const line of box.lines) { top -= lineHeight(s); drawText(sheet, line, LEFT + (logo ? box.width + 12 : 0), top + descent(s), s); }
      }
      // The company's second color, once, at the very top of the page.
      sheet.drawRectangle({ x: LEFT, y: PAGE.height - 0.26 * IN, width: 0.9 * IN, height: 3, color: C.mark });
    }
    if (data.reference) {
      const labels = { quote: 'Quote number', invoice: 'Invoice number', letter: 'Reference', brief: 'Reference' };
      let top = rowTop - (rowHeight - refHeight) / 2;
      drawAligned(sheet, (labels[data.kind] || 'Reference').toUpperCase(), RIGHT - rightWidth, rightWidth, top - lineHeight(label) + descent(label), label, 'right');
      top -= lineHeight(label) + 2;
      drawAligned(sheet, data.reference, RIGHT - rightWidth, rightWidth, top - lineHeight(meta) + descent(meta), meta, 'right');
    }
    // A one-point spacer paragraph 4pt below the row carries the masthead rule 2pt above it.
    hline(sheet, LEFT, RIGHT, rowTop - rowHeight - 7, 0.75, C.rule);
  };
  const drawFooter = (sheet, number) => {
    const f = style('footer');
    const second = FOOTER_BOTTOM + descent(f);
    const first = second + lineHeight(f) + 3;
    hline(sheet, LEFT, RIGHT, first + (lineHeight(f) - descent(f)) + 7, 0.75, C.rule);
    drawText(sheet, footer.website, LEFT, first, { ...f, bold: true, color: C.link || C.forest });
    drawAligned(sheet, `Page ${number}`, LEFT, CONTENT_WIDTH, first, f, 'right');
    // Both share one line; a long address is set smaller rather than run into the contact.
    let g = f;
    while (footer.place && widthOf(footer.contact, g) + widthOf(footer.place, g) + 14 > CONTENT_WIDTH && g.size > 5.5) g = { ...g, size: g.size - 0.25 };
    drawText(sheet, footer.contact, LEFT, second, g);
    drawAligned(sheet, footer.place, LEFT, CONTENT_WIDTH, second, g, 'right');
  };
  const newPage = () => {
    page = pdf.addPage([PAGE.width, PAGE.height]);
    pages.push(page);
    masthead(page);
    y = BODY_TOP; lastAfter = 0;
  };
  const room = () => y - BODY_BOTTOM;
  const ensure = height => { if (height > room() && y < BODY_TOP) newPage(); };

  // ---- Flow primitives.
  const paragraphHeight = (lines, s) => lines.length * lineHeight(s);
  const paragraph = (text, name, overrides = {}, { width = CONTENT_WIDTH, x = LEFT, align = 'left', keepNext = 0 } = {}) => {
    const s = style(name, overrides);
    const lines = wrap(text, s, width);
    // Paragraph spacing collapses to the larger of the previous paragraph's
    // space after and this one's space before, as the approved v2 PDFs show.
    const gap = Math.max(0, s.before - lastAfter);
    y -= y < BODY_TOP ? gap : 0;
    // Keep-with-next headings carry the next block's first lines with them.
    const need = (s.keep ? paragraphHeight(lines, s) + keepNext : lineHeight(s)) ;
    if (need > room()) { newPage(); }
    for (const line of lines) {
      if (lineHeight(s) > room()) newPage();
      y -= lineHeight(s);
      drawAligned(page, line, x, width, y + descent(s), s, align);
    }
    y -= s.after; lastAfter = s.after;
    return s;
  };
  const spacer = points => { y -= points; lastAfter = 0; };

  const smallLabelText = value => value.toUpperCase();

  // ---- Document blocks (build_layout.py / generate_v2.py).
  const recipientLines = (client, companyFirst) => {
    const primary = companyFirst ? [client.company, client.name] : [client.name, client.company];
    return [...primary, ...(client.address || [])].filter(Boolean);
  };

  const documentMeta = kind => {
    const details = [];
    if (data.date) details.push(['Issued', data.date]);
    if (data.until) details.push([kind === 'quote' ? 'Valid through' : 'Payment due', data.until]);
    const recipient = recipientLines(data.client, true);
    if (!recipient.length && !details.length) return;
    let groups, widths;
    if (recipient.length) {
      groups = [[kind === 'invoice' ? 'Bill to' : 'Prepared for', recipient], ...details.map(([k, v]) => [k, [v]])];
      widths = { 1: [CONTENT_WIDTH / IN], 2: [3.94, 3.0], 3: [3.42, 1.76, 1.76] }[groups.length];
    } else {
      groups = details.map(([k, v]) => [k, [v]]);
      widths = groups.length === 1 ? [CONTENT_WIDTH / IN] : [3.47, 3.47];
    }
    const label = style('label'), meta = style('meta');
    const cells = groups.map(([name, lines], index) => {
      const cellWidth = widths[index] * IN;
      const rendered = lines.map((line, row) => ({ lines: wrap(line, { ...meta, bold: row === 0 && ['Bill to', 'Prepared for'].includes(name) }, cellWidth), bold: row === 0 && ['Bill to', 'Prepared for'].includes(name) }));
      const height = lineHeight(label) + label.after + rendered.reduce((sum, entry) => sum + entry.lines.length * lineHeight(meta) + meta.after, 0);
      return { name, rendered, height, width: cellWidth };
    });
    const rowHeight = Math.max(...cells.map(cell => cell.height));
    ensure(rowHeight);
    const top = y;
    let x = LEFT;
    for (const cell of cells) {
      let cursor = top - lineHeight(label);
      drawText(page, smallLabelText(cell.name), x, cursor + descent(label), label);
      cursor -= label.after;
      for (const entry of cell.rendered) {
        for (const line of entry.lines) {
          cursor -= lineHeight(meta);
          drawText(page, line, x, cursor + descent(meta), { ...meta, bold: entry.bold });
        }
        cursor -= meta.after;
      }
      x += cell.width;
    }
    y = top - rowHeight;
    spacer(9);
  };

  const prose = (text, name = 'normal') => { if (text) paragraph(text, name); };
  const heading = (text, keepNext = 40) => paragraph(text, 'heading', {}, { keepNext });
  const sections = (blocks, bodyStyle = 'normal') => {
    for (const block of blocks) {
      if (block.heading) heading(block.heading);
      for (const body of block.body) prose(body, bodyStyle);
    }
  };
  const titledBlock = (title, paragraphs) => {
    if (!paragraphs?.length) return;
    heading(title);
    for (const text of paragraphs) prose(text);
  };

  const COLS = [3.35, 1.02, 1.17, 1.40].map(width => width * IN);
  const INSET = { top: twips(85), bottom: twips(85), side: twips(105) };
  const ledgerHeader = () => {
    const label = style('label', { color: C.forest, after: 0 });
    const height = INSET.top + lineHeight(label) + INSET.bottom;
    page.drawRectangle({ x: LEFT, y: y - height, width: CONTENT_WIDTH, height, color: C.pale });
    let x = LEFT;
    ['Work', 'Qty', 'Unit price', 'Amount'].forEach((name, index) => {
      drawAligned(page, smallLabelText(name), x + INSET.side, COLS[index] - 2 * INSET.side, y - INSET.top - lineHeight(label) + descent(label), label, index ? 'right' : 'left');
      x += COLS[index];
    });
    y -= height;
    hline(page, LEFT, RIGHT, y, 1, C.forest);
  };
  const ledger = () => {
    const text = style('ledger'), bold = style('ledger', { bold: true }), detail = style('detail');
    const headerHeight = INSET.top + lineHeight(style('label')) + INSET.bottom;
    // Ledger cells are single paragraphs: line breaks inside them become spaces.
    const flat = text => String(text ?? '').replace(/\s*\n\s*/g, ' ');
    const rows = data.items.map(item => {
      const descLines = wrap(flat(item.description), bold, COLS[0] - 2 * INSET.side);
      const detailLines = item.detail ? wrap(flat(item.detail), detail, COLS[0] - 2 * INSET.side) : [];
      const cellHeight = descLines.length * lineHeight(bold) + (detailLines.length ? detail.before + detailLines.length * lineHeight(detail) : 0);
      return { item, descLines, detailLines, height: INSET.top + cellHeight + INSET.bottom };
    });
    const usable = BODY_TOP - BODY_BOTTOM - headerHeight;
    if (rows.some(row => row.height > usable)) throw new StationeryError('A line item is too long to fit on one page. Shorten its description or detail.');
    ensure(headerHeight + (rows[0]?.height || 0));
    ledgerHeader();
    for (const row of rows) {
      // Rows never split; a row that starts a new page brings the headings with it.
      if (row.height > room()) { newPage(); ledgerHeader(); }
      const top = y;
      let cursor = top - INSET.top;
      for (const line of row.descLines) { cursor -= lineHeight(bold); drawText(page, line, LEFT + INSET.side, cursor + descent(bold), bold); }
      if (row.detailLines.length) {
        cursor -= detail.before;
        for (const line of row.detailLines) { cursor -= lineHeight(detail); drawText(page, line, LEFT + INSET.side, cursor + descent(detail), detail); }
      }
      // Figures sit on the vertical centre of the row.
      const middle = top - row.height / 2;
      const baseline = middle - lineHeight(text) / 2 + descent(text);
      let x = LEFT + COLS[0];
      [[row.item.qty, text], [row.item.unit_price, text], [row.item.amount, bold]].forEach(([value, s], index) => {
        // A long figure or unit shrinks to fit its column rather than crossing into the next.
        const cell = COLS[index + 1] - 2 * INSET.side;
        let fitted = s;
        while (widthOf(value, fitted) > cell && fitted.size > 5.5) fitted = { ...fitted, size: fitted.size - 0.5 };
        drawAligned(page, value, x + INSET.side, cell, baseline, fitted, 'right');
        x += COLS[index + 1];
      });
      y = top - row.height;
      hline(page, LEFT, RIGHT, y, 0.5, C.rule);
    }
    spacer(4);
  };

  const totals = () => {
    const widths = [5.50 * IN, 1.44 * IN];
    const inset = { top: twips(45), bottom: twips(45), side: twips(105) };
    const plain = style('ledger');
    const rowsSpec = data.totals.map((entry, index) => {
      const last = index === data.totals.length - 1;
      const label = last && data.currency ? `${entry.label} (${data.currency})` : entry.label;
      const labelStyle = last ? { ...plain, bold: true, color: C.forest, size: 11.5 } : plain;
      const amountStyle = last ? { ...plain, bold: true, color: C.forest, size: 15 } : plain;
      const before = last ? 4 : 0, after = last ? 1 : 0;
      const height = inset.top + before + Math.max(lineHeight(labelStyle), lineHeight(amountStyle)) + after + inset.bottom;
      return { label, amount: entry.amount, labelStyle, amountStyle, before, height, first: index === 0, last };
    });
    // The summary is kept together, as keep-with-next chains it in Word.
    ensure(rowsSpec.reduce((sum, row) => sum + row.height, 0));
    for (const row of rowsSpec) {
      if (row.first) hline(page, LEFT, RIGHT, y, 0.5, C.rule);
      if (row.last) hline(page, LEFT, RIGHT, y, 1, C.forest);
      const lineBox = Math.max(lineHeight(row.labelStyle), lineHeight(row.amountStyle));
      const bottom = y - inset.top - row.before - lineBox;
      drawAligned(page, row.label, LEFT + inset.side, widths[0] - 2 * inset.side, bottom + descent(row.amountStyle), row.labelStyle, 'right');
      drawAligned(page, row.amount, LEFT + widths[0] + inset.side, widths[1] - 2 * inset.side, bottom + descent(row.amountStyle), row.amountStyle, 'right');
      y -= row.height;
    }
    lastAfter = 0;
  };

  const signature = (signoff, bodyStyle) => {
    if (signoff.closing) paragraph(signoff.closing, bodyStyle, { before: 8, after: 7, keep: Boolean(signoff.name || signoff.role) }, { keepNext: 30 });
    if (signoff.name) paragraph(signoff.name, 'normal', { bold: true, after: 1, keep: Boolean(signoff.role) }, { keepNext: 15 });
    if (signoff.role) paragraph(signoff.role, 'meta');
  };

  const statusLabel = () => {
    const text = data.sample ? 'Illustrative sample' : labelText;
    if (text) paragraph(smallLabelText(text), 'label', { after: 7 });
  };

  const transaction = () => {
    paragraph(data.title, 'title', {}, { keepNext: 60 });
    if (data.subject) paragraph(data.subject, 'subject', {}, { keepNext: 40 });
    documentMeta(data.kind);
    prose(data.intro);
    sections(data.sections);
    if (data.items.length) ledger();
    if (data.totals.length) totals();
    titledBlock('Terms', data.terms);
    if (data.payment) titledBlock('How to pay', [data.payment]);
    if (data.next_step) titledBlock('Next step', [data.next_step]);
    signature(data.signoff, 'normal');
  };
  const letter = () => {
    if (data.date) paragraph(data.date, 'meta', { after: 14 });
    const lines = recipientLines(data.client, false);
    lines.forEach((line, index) => paragraph(line, 'meta', { bold: index === 0, after: index === lines.length - 1 ? 12 : 2 }));
    const title = data.subject || (data.title.toLowerCase() !== 'letter' ? data.title : '');
    if (title) paragraph(title, 'title', { size: 26, after: 13 }, { keepNext: 40 });
    if (data.salutation) paragraph(data.salutation, 'letter', { keep: true }, { keepNext: 20 });
    prose(data.intro, 'letter');
    sections(data.sections, 'letter');
    prose(data.next_step, 'letter');
    signature(data.signoff, 'letter');
  };
  const brief = () => {
    paragraph(data.title, 'title', {}, { keepNext: 60 });
    if (data.subject) paragraph(data.subject, 'subject', {}, { keepNext: 40 });
    documentMeta('brief');
    prose(data.intro);
    sections(data.sections);
    if (data.next_step) titledBlock('Next step', [data.next_step]);
    signature(data.signoff, 'normal');
  };
  const acceptance = () => {
    if (!data.acceptance) return;
    heading('Accepted');
    for (const line of data.acceptance) paragraph(line, 'meta');
  };

  newPage();
  statusLabel();
  ({ quote: transaction, invoice: transaction, letter, brief })[data.kind]();
  acceptance();
  pages.forEach((sheet, index) => drawFooter(sheet, index + 1));
  return pdf.save();
}

export const DEFAULT_FOOTER = {
  website: 'legacyai.space',
  contact: 'douglas@legacyai.space    ·    812-412-3454',
  place: 'Brown County, Indiana',
};
