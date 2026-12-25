import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractText } from '../dist/lib/extract.js';

import { pdfWithText } from './doc-fixtures.ts';

test('PDF windows cap the first page and provide a continuation within it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-extract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'lecture.pdf');
  const paragraph = `${'Course material '.repeat(18)}Final sentence.`;
  writeFileSync(path, pdfWithText(paragraph));

  const first = await extractText(path, { maxChars: 100 });
  assert.equal(first.format, 'pdf');
  assert.equal(first.text.length, 100);
  assert.equal(first.truncated, true);
  assert.deepEqual(first.pageRange, [1, 1]);
  const next = /fromPage=1 and charOffset=(\d+)/.exec(first.note ?? '');
  assert.ok(next);
  const tail = await extractText(path, { fromPage: 1, charOffset: Number(next[1]) });
  const text = (s: string) => s.replace(/^--- page 1 ---\n/, '');
  assert.equal(tail.truncated, false);
  assert.equal(text(first.text) + text(tail.text), paragraph);
});

test('HTML and PDF extraction refuse oversized downloaded inputs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bb-extract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [extension, maxBytes] of [['html', 12 * 1024 ** 2], ['pdf', 24 * 1024 ** 2]] as const) {
    const path = join(dir, `oversized.${extension}`);
    writeFileSync(path, '');
    truncateSync(path, maxBytes + 1);
    const result = await extractText(path);
    assert.equal(result.format, 'unsupported');
    assert.match(result.note ?? '', /Extraction limits/);
  }
});
