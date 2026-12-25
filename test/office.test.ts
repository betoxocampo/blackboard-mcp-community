import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { extractText } from '../dist/lib/extract.js';

import { zipXml } from './doc-fixtures.ts';

const ooxml = 'http://schemas.openxmlformats.org';
const officeRels = `${ooxml}/officeDocument/2006/relationships`;
const relations = `${ooxml}/package/2006/relationships`;
const word = `${ooxml}/wordprocessingml/2006/main`;
const spreadsheet = `${ooxml}/spreadsheetml/2006/main`;
const slides = `${ooxml}/presentationml/2006/main`;
const drawing = `${ooxml}/drawingml/2006/main`;

test('extracts and windows locally stored Office material', async (t) => {
  try {
    createRequire(import.meta.url).resolve('officeparser');
  } catch {
    t.skip('Optional Office parser unavailable');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'blackboard-office-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const docx = join(dir, 'fixture.docx');
  writeFileSync(docx, zipXml({
    'word/document.xml': `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>Ética financiera.</w:t></w:r></w:p><w:p><w:r><w:t>Última oración.</w:t></w:r></w:p></w:body></w:document>`,
  }));
  const wordText = await extractText(docx);
  assert.equal(wordText.format, 'docx');
  assert.match(wordText.text, /Ética financiera\./);
  assert.match(wordText.text, /Última oración\./);
  const firstWindow = await extractText(docx, { maxChars: 8 });
  assert.equal(firstWindow.text.length, 8);
  assert.equal(firstWindow.truncated, true);
  assert.match(firstWindow.note ?? '', /charOffset=8/);
  const tail = await extractText(docx, { charOffset: 8 });
  assert.equal(firstWindow.text + tail.text, wordText.text);

  const pptx = join(dir, 'fixture.pptx');
  writeFileSync(pptx, zipXml({
    'ppt/presentation.xml': `<p:presentation xmlns:p="${slides}" xmlns:r="${officeRels}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="${relations}"><Relationship Id="rId1" Type="${officeRels}/slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="${slides}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:t>Riesgo de mercado</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }));
  const slideText = await extractText(pptx);
  assert.equal(slideText.format, 'pptx');
  assert.match(slideText.text, /Riesgo de mercado/);

  const xlsx = join(dir, 'fixture');
  writeFileSync(xlsx, zipXml({
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${officeRels}"><sheets><sheet name="Supuestos" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${relations}"><Relationship Id="rId1" Type="${officeRels}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${spreadsheet}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Tasa base</t></is></c><c r="B1"><f>1+1</f><v>7</v></c></row></sheetData></worksheet>`,
  }));
  const sheetText = await extractText(xlsx, { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  assert.equal(sheetText.format, 'xlsx');
  assert.match(sheetText.text, /Tasa base\s+7/);
});

test('limits the number of archive entries before returning Office text', async (t) => {
  try {
    createRequire(import.meta.url).resolve('officeparser');
  } catch {
    t.skip('Optional Office parser unavailable');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'blackboard-office-archive-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'archive.docx');
  const parts = Object.fromEntries(Array.from({ length: 2_049 }, (_, i) => [`word/part${i}.xml`, '<part/>']));
  writeFileSync(file, zipXml(parts));
  const result = await extractText(file);
  assert.equal(result.format, 'unsupported');
  assert.match(result.note ?? '', /limit/);
});

test('rejects malformed and oversized Office inputs with an explicit note', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'blackboard-office-limits-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'invalid.docx');
  writeFileSync(file, 'Not an Office file');
  const malformed = await extractText(file);
  assert.equal(malformed.format, 'unsupported');
  assert.match(malformed.note ?? '', /extraction failed/);

  truncateSync(file, 24 * 1024 * 1024 + 1);
  const oversized = await extractText(file);
  assert.equal(oversized.format, 'unsupported');
  assert.match(oversized.note ?? '', /limit/);
});
