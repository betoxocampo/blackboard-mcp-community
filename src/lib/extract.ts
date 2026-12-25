import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { log } from './logger.js';
import type { OfficeFormat } from './extract-office.js';

/**
 * Text extraction for downloaded course material.
 *
 * The governing constraint is context, not correctness: a 300-page lecture PDF
 * is perfectly extractable and completely useless if it arrives as one blob.
 * So every extractor returns a *window* over the document plus the metadata a
 * caller needs to ask for the next one.
 */

export interface ExtractResult {
  /** The extracted window. */
  text: string;
  /** How the file was parsed. */
  format: 'pdf' | 'html' | 'text' | OfficeFormat | 'unsupported';
  /** Total pages, for paginated formats. */
  totalPages?: number;
  /** Inclusive 1-based page range this window covers. */
  pageRange?: [number, number];
  /** Total characters in the whole document, before windowing. */
  totalChars: number;
  /** True when the document continues past this window. */
  truncated: boolean;
  /** Human-readable note about what the caller should do next. */
  note?: string;
}

export interface ExtractOptions {
  /** 1-based first page (PDF only). */
  fromPage?: number;
  /** Max pages to pull in one call (PDF only). */
  maxPages?: number;
  /** Hard character ceiling for the returned window. */
  maxChars?: number;
  /** Character offset in flat text or within the first requested PDF page. */
  charOffset?: number;
  /** MIME type, when the caller knows it more reliably than the extension. */
  mimeType?: string;
}

const DEFAULT_MAX_CHARS = 20_000;
const DEFAULT_MAX_PAGES = 15;
const MAX_PDF_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_BYTES = 12 * 1024 * 1024;

/** Extensions we can turn into text, keyed by how. */
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml',
  '.log', '.rtf', '.tex', '.bib', '.srt', '.vtt', '.ics',
  '.py', '.js', '.ts', '.java', '.c', '.h', '.cpp', '.cs', '.go', '.rs',
  '.rb', '.php', '.swift', '.kt', '.r', '.m', '.sql', '.sh',
]);

const HTML_EXTENSIONS = new Set(['.html', '.htm', '.xhtml']);

const OFFICE_FORMATS = new Map<string, OfficeFormat>([
  ['.docx', 'docx'],
  ['.pptx', 'pptx'],
  ['.xlsx', 'xlsx'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
]);

/** Formats we can download without extracting. */
const KNOWN_BINARY: Record<string, string> = {
  '.doc': 'legacy Word document',
  '.ppt': 'legacy PowerPoint deck',
  '.xls': 'legacy Excel workbook',
  '.zip': 'ZIP archive',
  '.rar': 'RAR archive',
  '.7z': '7-Zip archive',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.svg': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.avi': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ipynb': 'Jupyter notebook',
};

type FileFormat = Exclude<ExtractResult['format'], 'unsupported'>;

interface FileExtractionRequest {
  task: 'blackboard-file-extraction';
  filePath: string;
  format: FileFormat;
  options: ExtractOptions & { maxChars: number };
}

function unavailable(note: string): ExtractResult {
  return { text: '', format: 'unsupported', totalChars: 0, truncated: false, note };
}

export async function extractText(
  filePath: string,
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  const ext = extname(filePath).toLowerCase();
  const mime = opts.mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  let format: FileFormat | undefined;
  if (ext === '.pdf' || mime === 'application/pdf') {
    format = 'pdf';
  } else {
    format = OFFICE_FORMATS.get(ext) ?? OFFICE_FORMATS.get(mime);
    if (!format && (HTML_EXTENSIONS.has(ext) || mime.includes('html'))) format = 'html';
    if (!format && (TEXT_EXTENSIONS.has(ext) || mime.startsWith('text/') || mime.includes('json'))) format = 'text';
  }

  if (format) return runExtraction({
    task: 'blackboard-file-extraction', filePath, format,
    options: { ...opts, maxChars: Math.max(1, opts.maxChars ?? DEFAULT_MAX_CHARS) },
  });

  const label = KNOWN_BINARY[ext];
  return unavailable(label
    ? `Cannot extract text from a ${label} (${ext}). The file is downloaded and available at the path above; open it locally.`
    : `Unrecognised file type "${ext || mime || 'unknown'}". The file is downloaded and available at the path above.`);
}

let extractionActive = false;

async function runExtraction(request: FileExtractionRequest): Promise<ExtractResult> {
  if (extractionActive) return unavailable('Another file is being read. Retry shortly or open the downloaded file locally.');

  extractionActive = true;
  let worker: Worker | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const activeWorker = new Worker(new URL(import.meta.url), {
      workerData: request,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 24, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    worker = activeWorker;
    activeWorker.stdout.resume();
    activeWorker.stderr.resume();
    return await new Promise<ExtractResult>((resolve) => {
      activeWorker.once('message', resolve);
      activeWorker.once('error', (error) => {
        const note = (error as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? 'Extraction reached its memory limit. Open the downloaded file locally.'
          : 'Extraction failed. Open the downloaded file locally.';
        resolve(unavailable(note));
      });
      activeWorker.once('exit', () => resolve(unavailable('Extraction stopped. Open the downloaded file locally.')));
      timeout = setTimeout(() => resolve(unavailable('Extraction reached its time limit. Open the downloaded file locally.')), 15_000);
    });
  } finally {
    clearTimeout(timeout);
    try {
      await worker?.terminate();
    } finally {
      extractionActive = false;
    }
  }
}

async function extractLocal({ filePath, format, options }: FileExtractionRequest): Promise<ExtractResult> {
  if (format === 'pdf' || format === 'html' || format === 'text') {
    const limit = format === 'pdf' ? MAX_PDF_BYTES : MAX_TEXT_BYTES;
    const bytes = await buffer(createReadStream(filePath, { end: limit }));
    if (bytes.length > limit) {
      return unavailable(`Extraction limits ${format.toUpperCase()} input to ${limit / 1024 ** 2} MiB. Open the downloaded file locally.`);
    }
    if (format === 'pdf') return extractPdf(bytes, options);
    const text = bytes.toString('utf8');
    return windowText(format === 'html' ? htmlToText(text) : text, format, options.maxChars, options.charOffset ?? 0);
  }

  const { extractOffice } = await import('./extract-office.js');
  const parsed = await extractOffice({ filePath, format });
  if (parsed.status === 'unavailable') {
    return unavailable('The optional Office parser is unavailable on this installation. Open the downloaded file locally.');
  }
  if (parsed.status === 'limit') {
    return unavailable('Office extraction reached a size, memory, or time limit. Open the downloaded file locally.');
  }
  if (parsed.status !== 'ok') {
    return unavailable('Office extraction failed. The file may be damaged, encrypted, or have a different format. Open the downloaded file locally.');
  }
  const window = windowText(parsed.text, format, options.maxChars, options.charOffset ?? 0);
  const notes = [window.note];
  if (parsed.hasWarnings) notes.push('The Office parser reported warnings. The extracted text may be incomplete.');
  if (!parsed.text.trim()) notes.push('No text was extracted. Embedded images and attachments are not read.');
  return { ...window, note: notes.filter(Boolean).join(' ') || undefined };
}

/**
 * PDF extraction, page-windowed.
 *
 * unpdf bundles a serverless build of pdf.js, so this needs no native module
 * and no system dependency.
 */
async function extractPdf(input: Buffer, opts: ExtractOptions & { maxChars: number }): Promise<ExtractResult> {
  const { extractText: unpdfExtract, getDocumentProxy } = await import('unpdf');
  const bytes = new Uint8Array(input);

  let pages: string[];
  let totalPages: number;
  try {
    const pdf = await getDocumentProxy(bytes, { useWorkerFetch: false, maxImageSize: 0 });
    try {
      const result = await unpdfExtract(pdf, { mergePages: false });
      pages = result.text;
      totalPages = result.totalPages;
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch {
    return unavailable('Could not parse this PDF. It may be encrypted or malformed. Open the downloaded file locally.');
  }

  const totalChars = pages.reduce((n, p) => n + p.length, 0);

  // A PDF with no text layer is almost always a scan. Say so, rather than
  // returning an empty string that looks like a bug.
  if (totalChars === 0) {
    return {
      text: '',
      format: 'pdf',
      totalPages,
      totalChars: 0,
      truncated: false,
      note: `This PDF has ${totalPages} page(s) but no extractable text layer, which means it is almost certainly a scan or an image export. Reading it requires OCR. If your institution has Blackboard Ally enabled, the course may offer an accessible/OCR'd alternative format.`,
    };
  }

  const from = Math.max(1, opts.fromPage ?? 1);
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const offset = Math.max(0, opts.charOffset ?? 0);
  if (from > totalPages) return {
    text: '', format: 'pdf', totalPages, totalChars, truncated: false,
    note: `Page ${from} is outside this PDF's ${totalPages} pages.`,
  };

  const chunks: string[] = [];
  let used = 0;
  let last = from - 1;
  let nextOffset: number | undefined;
  for (let p = from; p <= Math.min(totalPages, from + maxPages - 1); p += 1) {
    const page = (pages[p - 1] ?? '').trim();
    const body = p === from ? page.slice(offset) : page;
    const remaining = opts.maxChars - used;
    const heading = `${chunks.length > 0 ? '\n\n' : ''}--- page ${p} ---\n`;
    if (chunks.length > 0 && heading.length + body.length > remaining) break;
    const prefix = heading.length < remaining ? heading : '';
    const visible = body.slice(0, remaining - prefix.length);
    const block = `${prefix}${visible}`;
    chunks.push(block);
    used += block.length;
    last = p;
    if (visible.length < body.length) {
      nextOffset = offset + visible.length;
      break;
    }
  }

  const truncated = nextOffset !== undefined || last < totalPages;
  return {
    text: chunks.join(''),
    format: 'pdf',
    totalPages,
    pageRange: [from, Math.max(from, last)],
    totalChars,
    truncated,
    note: nextOffset !== undefined
      ? `Call again with fromPage=${last} and charOffset=${nextOffset} to continue this page.`
      : truncated
      ? `Showing pages ${from}-${last} of ${totalPages}. Call again with fromPage=${last + 1} for the next window.`
      : undefined,
  };
}

/** Applies a character window to a flat string. */
function windowText(
  full: string,
  format: 'html' | 'text' | OfficeFormat,
  maxChars: number,
  offset: number,
): ExtractResult {
  const slice = full.slice(offset, offset + maxChars);
  const end = offset + slice.length;
  const truncated = end < full.length;
  return {
    text: slice,
    format,
    totalChars: full.length,
    truncated,
    note: truncated
      ? `Showing characters ${offset}-${end} of ${full.length}. Call again with charOffset=${end} for the next window.`
      : undefined,
  };
}

/**
 * Converts Blackboard's `displayText` HTML into readable plain text.
 *
 * Deliberately regex-based rather than a DOM parser: the input is small
 * announcement/description fragments, and pulling in a parser for this would
 * add weight without improving the result. Structure that carries meaning
 * (paragraphs, list items, links, headings) is preserved as text.
 */
export function htmlToText(html: string): string {
  let out = html;

  // Drop content that never renders as prose.
  out = out.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  out = out.replace(/<!--[\s\S]*?-->/g, '');

  // Keep link targets, which often are the actual point of a Blackboard item.
  out = out.replace(
    /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const text = label.replace(/<[^>]+>/g, '').trim();
      if (!text) return ` ${href} `;
      if (text === href) return ` ${href} `;
      return ` ${text} (${href}) `;
    },
  );

  // Preserve embedded file references, which the file tools can then resolve.
  out = out.replace(
    /<(?:iframe|img|source|embed)\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi,
    (_m, src: string) => ` [embedded: ${src}] `,
  );

  // Turn block structure into line breaks.
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/(p|div|h[1-6]|tr|blockquote|section|article)>/gi, '\n\n');
  out = out.replace(/<li\b[^>]*>/gi, '\n  - ');
  out = out.replace(/<\/(td|th)>/gi, '\t');
  out = out.replace(/<h([1-6])\b[^>]*>/gi, '\n\n');

  // Everything else goes.
  out = out.replace(/<[^>]+>/g, '');

  out = decodeEntities(out);

  // Collapse the whitespace the tag removal leaves behind.
  out = out.replace(/[ \t]+/g, ' ');
  out = out.replace(/ *\n */g, '\n');
  out = out.replace(/\n{3,}/g, '\n\n');

  return out.trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-',
  mdash: '-', hellip: '...', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"',
  bull: '*', middot: '*', copy: '(c)', reg: '(R)', trade: '(TM)', deg: 'deg',
  eacute: 'e', egrave: 'e', agrave: 'a', ccedil: 'c', ntilde: 'n', uuml: 'u',
  ouml: 'o', auml: 'a', szlig: 'ss', euro: 'EUR', pound: 'GBP', aacute: 'a',
  iacute: 'i', oacute: 'o', uacute: 'u', Aacute: 'A', Eacute: 'E',
};

export function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeChar(parseInt(dec, 10)))
    .replace(/&([a-z]+\d?);/gi, (m, name: string) => NAMED_ENTITIES[name] ?? m);
}

function safeChar(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    log.debug(`Unrepresentable code point ${code}`);
    return '';
  }
}

/**
 * Pulls Blackboard file references out of an HTML body.
 *
 * Instructors routinely embed handouts inline rather than attaching them, so
 * these links are frequently the only route to the actual material. Only
 * same-instance `/bbcswebdav/` paths are returned; anything else could point
 * anywhere and must not be fetched with session cookies attached.
 */
export function extractEmbeddedFiles(html: string): Array<{ url: string; label?: string }> {
  const out: Array<{ url: string; label?: string }> = [];
  const seen = new Set<string>();
  const pattern = /\b(?:href|src)\s*=\s*(["'])(\/?bbcswebdav\/[^"']+)\1/gi;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(html)) !== null) {
    const raw = m[2];
    if (!raw) continue;
    const path = new URL(decodeEntities(raw), 'https://blackboard.invalid');
    if (!path.pathname.startsWith('/bbcswebdav/')) continue;
    const url = `${path.pathname}${path.search}`;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ url });
  }
  return out;
}

if (!isMainThread && workerData?.task === 'blackboard-file-extraction') {
  void extractLocal(workerData as FileExtractionRequest)
    .catch(() => unavailable('Extraction failed. Open the downloaded file locally.'))
    .then((result) => parentPort?.postMessage(result));
}
