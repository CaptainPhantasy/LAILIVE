import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';

const root = new URL('../tenants/legacy-ai/', import.meta.url);
const asset = rel => readFileSync(new URL(rel, root));

// Minimal ZIP directory reader, so the committed Office files and the workbook
// formulas are inspected as files rather than trusted by extension.
function zipEntries(bytes) {
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  assert.ok(eocd >= 0, 'a ZIP end-of-central-directory record');
  const count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n += 1) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50, 'a ZIP central-directory header');
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (method === 8 || method === 0) {
      assert.equal(bytes.readUInt32LE(localOffset), 0x04034b50, 'a ZIP local-file header');
      const localNameLength = bytes.readUInt16LE(localOffset + 26);
      const localExtraLength = bytes.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const data = bytes.subarray(start, start + compressedSize);
      entries.set(name, method === 8 ? inflateRawSync(data) : data);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const pdfs = [
  'templates/Legacy-AI-Invoice.pdf',
  'templates/Legacy-AI-Quote.pdf',
  'templates/Legacy-AI-Letter.pdf',
  'templates/Legacy-AI-Master.pdf',
  'document-kit/Legacy-AI-Document-Kit/Legacy-AI-Samples.pdf',
];
const packages = [
  ['templates/Legacy-AI-Blank-Invoice.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Blank-Letter.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Blank-Master.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Blank-Quote.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Invoice.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Letter.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Letterhead.dotx', 'word/document.xml'],
  ['templates/Legacy-AI-Master.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Quote.docx', 'word/document.xml'],
  ['templates/Legacy-AI-Calculator.xlsx', 'xl/workbook.xml'],
  ['templates/Legacy-AI-Deck.pptx', 'ppt/presentation.xml'],
  ['document-kit/Legacy-AI-Document-Kit/templates/Legacy-AI-Invoice.docx', 'word/document.xml'],
  ['document-kit/Legacy-AI-Document-Kit/templates/Legacy-AI-Letter.docx', 'word/document.xml'],
  ['document-kit/Legacy-AI-Document-Kit/templates/Legacy-AI-Letterhead.dotx', 'word/document.xml'],
  ['document-kit/Legacy-AI-Document-Kit/templates/Legacy-AI-Master.docx', 'word/document.xml'],
  ['document-kit/Legacy-AI-Document-Kit/templates/Legacy-AI-Quote.docx', 'word/document.xml'],
];

test('every tenant PDF template loads and has pages', async () => {
  for (const rel of pdfs) {
    const bytes = asset(rel);
    assert.ok(bytes.length > 1000, `${rel} is not empty`);
    const pdf = await PDFDocument.load(bytes);
    assert.ok(pdf.getPageCount() >= 1, `${rel} has at least one page`);
  }
});

test('every tenant Office template is a valid package with its document part', () => {
  for (const [rel, part] of packages) {
    const bytes = asset(rel);
    assert.ok(bytes.length > 1000, `${rel} is not empty`);
    const entries = zipEntries(bytes);
    assert.ok(entries.has(part), `${rel} contains ${part}`);
  }
});

test('the committed calculator keeps the corrected and rounded formulas', () => {
  const entries = zipEntries(asset('templates/Legacy-AI-Calculator.xlsx'));
  const sheets = [...entries.entries()].filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).map(([, data]) => data.toString('utf8')).join('');
  assert.match(sheets, /D20\+D21\+D22/, 'amount due is the invoice total plus payment and credit');
  assert.match(sheets, /ROUND\(/, 'line amounts round to cents before summing');
  assert.doesNotMatch(sheets, /D19\+D20\+D21/, 'the old tax-twice formula is gone');
  assert.match(sheets, /D18\+D19/, 'the quote and invoice totals still derive from subtotal plus tax');
});

test('the workbook and deck generators keep the corrected formulas', () => {
  const workbook = asset('tools/build_workbook.py').toString('utf8');
  assert.match(workbook, /Amount due \(USD\)", "=D20\+D21\+D22"/);
  assert.match(workbook, /D\{row\}.*=ROUND\(Inputs!B\{src\}\*Inputs!C\{src\},2\)/);
  assert.doesNotMatch(workbook, /=D19\+D20\+D21/);
});

test('the template data files parse and identify their document kind', () => {
  for (const [rel, kind] of [
    ['tools/quote.json', 'quote'],
    ['tools/invoice.json', 'invoice'],
    ['tools/letter.json', 'letter'],
    ['tools/brief.json', 'brief'],
    ['document-kit/Legacy-AI-Document-Kit/examples/quote.json', 'quote'],
    ['document-kit/Legacy-AI-Document-Kit/examples/invoice.json', 'invoice'],
    ['document-kit/Legacy-AI-Document-Kit/examples/letter.json', 'letter'],
    ['document-kit/Legacy-AI-Document-Kit/examples/brief.json', 'brief'],
  ]) {
    const data = JSON.parse(asset(rel).toString('utf8'));
    assert.equal(data.kind, kind, rel);
  }
});

test('the brand assets carry valid PNG and SVG content', () => {
  const png = asset('document-kit/Legacy-AI-Document-Kit/assets/legacy-ai-lockup.png');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const svg = asset('document-kit/Legacy-AI-Document-Kit/assets/legacy-ai-lockup.svg').toString('utf8');
  assert.match(svg, /<svg/);
  assert.match(svg, /<path/);
  assert.match(svg, /#244337/i);
});
