import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, rm, type FileHandle } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';
import { ensureDir } from './paths.js';
import { BlackboardError } from './errors.js';
import { log } from './logger.js';
import type { HttpClient } from '../client/http.js';
import type { BbFileDetail } from '../client/types.js';

export interface DownloadResult {
  /** Absolute path the bytes were written to. */
  path: string;
  fileName: string;
  bytes: number;
  mimeType: string;
  sha256: string;
  /** True when the downloaded bytes matched an existing local copy. */
  cached: boolean;
  /** The final URL after following Blackboard's redirect chain. */
  resolvedFrom: string;
}

/** Control chars plus the characters that are unsafe on any of the three platforms. */
const UNSAFE = /[\u0000-\u001f<>:"/\\|?*]/g;

/**
 * Makes an untrusted, server-supplied filename safe to write.
 *
 * Blackboard filenames come from instructors and can contain path separators,
 * control bytes, leading dots, and Windows reserved device names.
 */
export function safeFileName(input: string | undefined, fallback = 'download'): string {
  let name = (input ?? '').replace(UNSAFE, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, ''); // no hidden files, no traversal
  name = name.replace(/[. ]+$/, ''); // Windows strips these anyway
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) name = `_${name}`;
  if (!name) return fallback === 'download' ? 'download' : safeFileName(fallback);
  // Leave room for a revision suffix within the filesystem's 255-byte limit.
  if (Buffer.byteLength(name) > 200) {
    const ext = extname(name);
    const suffix = utf8Prefix(ext, 12);
    name = `${utf8Prefix(basename(name, ext), 200 - Buffer.byteLength(suffix))}${suffix}`;
  }
  return name;
}

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let length = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    length += character.length;
  }
  return value.slice(0, length);
}

/**
 * Resolves a Blackboard file reference to a URL that yields raw bytes.
 *
 * Blackboard serves files through a redirect chain:
 *   `/bbcswebdav/pid-.../xid-...`
 *     -> `alt-{tenant}.blackboard.com/bbcswebdav/...?one_hash=...&f_hash=...`
 *     -> Xythos presigned URL (the actual bytes)
 *
 * For PDFs the chain instead detours to `basic-doc-viewer.../documents?url=...`,
 * which returns a viewer page rather than the file. Forcing
 * `xythos-download=true` and dropping the inline-render flags keeps us on the
 * bytes path. The HTTP client follows the hops itself, re-attaching cookies per
 * host and refusing hosts outside the Blackboard allowlist.
 */
export function rawFileUrl(detail: BbFileDetail): string {
  const base = detail.permanentUrl ?? detail.viewerUrl;
  if (!base) {
    throw new BlackboardError('UNSUPPORTED', 'This file has no download URL.', {
      hint: 'The content item may be a link or an LTI placement rather than a stored file.',
    });
  }
  const [path, search = ''] = base.split('?');
  const params = new URLSearchParams(search);
  params.delete('render');
  params.delete('isInlineRender');
  params.set('xythos-download', 'true');
  return `${path}?${params.toString()}`;
}

export interface DownloadOptions {
  /** Directory to write into. Created if missing. */
  dir: string;
  fileName?: string;
  /** Refuse anything larger than this. */
  maxBytes: number;
  /** Expected size, when the caller already knows it: enables an early refusal. */
  expectedBytes?: number;
  /** Reuse an identical existing file instead of re-downloading. */
  reuseExisting?: boolean;
}

async function storeFileBytes(file: FileHandle, body: Response['body'], limit: number) {
  const hash = createHash('sha256');
  let bytes = 0;
  if (!body) return { bytes, sha256: hash.digest('hex') };

  const reader = body.getReader();
  const deadline = AbortSignal.timeout(120_000);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  deadline.addEventListener('abort', cancel, { once: true });

  async function* chunks(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const { value, done } = await reader.read();
      if (deadline.aborted) throw new BlackboardError('NETWORK', 'Reading the file timed out.');
      if (done) return;
      bytes += value.byteLength;
      if (bytes > limit) throw new BlackboardError('BAD_INPUT', `File exceeds the ${fmtBytes(limit)} limit.`);
      hash.update(value);
      yield value;
    }
  }

  try {
    await file.writeFile(chunks());
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    deadline.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Only reuse regular, private files. In particular, never follow cache symlinks. */
async function matchesExisting(path: string, bytes: number, sha256: string): Promise<boolean> {
  let file: FileHandle | undefined;
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size !== bytes) return false;
    if (process.getuid && (entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0)) return false;

    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const current = await file.stat();
    if (!current.isFile() || current.ino !== entry.ino || current.dev !== entry.dev || current.size !== bytes) return false;
    const hash = createHash('sha256');
    if (bytes > 0) {
      for await (const chunk of file.createReadStream({ autoClose: false, end: bytes - 1 })) hash.update(chunk);
    }
    return hash.digest('hex') === sha256;
  } catch (error) {
    if (['EACCES', 'ENOENT', 'ELOOP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  } finally {
    await file?.close();
  }
}

/** Publishes fully written bytes without replacing an existing path. */
async function publishDownload(
  temp: string,
  opts: DownloadOptions,
  fileName: string,
  { bytes, sha256 }: { bytes: number; sha256: string },
): Promise<{ path: string; cached: boolean }> {
  const ext = extname(fileName);
  const stem = basename(fileName, ext);
  const revision = `${stem} (${sha256.slice(0, 12)})`;
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const name = attempt === 0 ? fileName : `${revision}${attempt > 1 ? ` (${attempt})` : ''}${ext}`;
    const path = join(opts.dir, name);
    try {
      await link(temp, path);
      return { path, cached: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (opts.reuseExisting !== false && await matchesExisting(path, bytes, sha256)) {
      return { path, cached: true };
    }
  }
  throw new BlackboardError('BAD_INPUT', 'Could not allocate a private filename for this download.');
}

/** Fetches a Blackboard file to disk, with a size ceiling and dedupe. */
export async function downloadToDisk(
  http: HttpClient,
  url: string,
  opts: DownloadOptions,
): Promise<DownloadResult> {
  if (opts.expectedBytes !== undefined && opts.expectedBytes > opts.maxBytes) {
    throw new BlackboardError(
      'BAD_INPUT',
      `File is ${fmtBytes(opts.expectedBytes)}, above the ${fmtBytes(opts.maxBytes)} limit.`,
      { hint: 'Raise maxDownloadBytes in your config, or set BLACKBOARD_MCP_MAX_DOWNLOAD_BYTES.' },
    );
  }

  ensureDir(opts.dir);
  if (!(await lstat(opts.dir)).isDirectory()) {
    throw new BlackboardError('BAD_INPUT', 'The download folder must be a local directory.');
  }

  // A HEAD first would double the round trips against a redirect chain, so we
  // check Content-Length on the GET before buffering the whole body.
  const res = await http.request({ path: url, timeoutMs: 120_000 });
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > opts.maxBytes) {
    await res.body.body?.cancel().catch(() => {});
    throw new BlackboardError(
      'BAD_INPUT',
      `File is ${fmtBytes(declared)}, above the ${fmtBytes(opts.maxBytes)} limit.`,
      { hint: 'Raise maxDownloadBytes in your config to fetch it anyway.' },
    );
  }

  const mimeType = (res.headers.get('content-type') ?? 'application/octet-stream')
    .split(';')[0]!
    .trim();
  const fileName = safeFileName(
    opts.fileName ?? fileNameFromHeaders(res.headers) ?? basename(new URL(res.url).pathname),
  );
  const temp = join(opts.dir, `.bb-fetch-${randomUUID()}.tmp`);
  let ownsTemp = false;
  try {
    const file = await open(temp, 'wx', 0o600);
    ownsTemp = true;
    const data = await storeFileBytes(file, res.body.body, opts.maxBytes).finally(() => file.close());
    const { path, cached } = await publishDownload(temp, opts, fileName, data);
    log.debug('Downloaded', { bytes: data.bytes, mimeType, cached });
    return {
      path,
      fileName: basename(path),
      ...data,
      mimeType,
      cached,
      resolvedFrom: res.url,
    };
  } finally {
    if (ownsTemp) await rm(temp, { force: true });
    if (!res.body.bodyUsed) void res.body.body?.cancel().catch(() => {});
  }
}

/** Reads a filename out of `Content-Disposition`, including the RFC 5987 form. */
export function fileNameFromHeaders(headers: Headers): string | undefined {
  const cd = headers.get('content-disposition');
  if (!cd) return undefined;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].replace(/^"|"$/g, ''));
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(cd);
  return plain?.[1];
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** Groups downloads by course so the download directory stays navigable. */
export function courseSubdir(root: string, courseLabel: string): string {
  return join(root, safeFileName(courseLabel, 'course').slice(0, 80));
}
