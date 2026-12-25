import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { digest, requireCondition, store } from '../lib/academic-store.js';
import { extractText } from '../lib/extract.js';
import { BlackboardError } from '../lib/errors.js';

export const chatFile = z.strictObject({
  file_id: z.string().min(1),
  download_url: z.string(),
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
});
const maxBytes = 24 * 1024 * 1024;
export async function limitedBytes(response: Response) {
  requireCondition(
    response.ok && response.body && Number(response.headers.get('content-length')) <= maxBytes,
    'Archivo inaccesible o mayor de 24 MiB.',
  );
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    requireCondition(size <= maxBytes, 'El archivo supera 24 MiB.');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

export async function receiveFile(file: z.infer<typeof chatFile>) {
  try {
    const url = new URL(file.download_url);
    requireCondition(
      url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.port &&
        /^(?:([a-z0-9-]+\.)*oaiusercontent\.com|files\.openai\.com|chatgpt\.com)$/.test(url.hostname),
      'Usa el archivo adjunto de ChatGPT.',
    );
    return await limitedBytes(await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) }));
  } catch {
    throw new BlackboardError(
      'BAD_INPUT',
      'Adjunta el PDF o DOCX exportado desde el chat. No uses un enlace de edición.',
    );
  }
}

export async function stage(owner: string, name: string, data: Buffer) {
  requireCondition(
    /^[\p{L}\p{N} _().-]{1,150}\.(pdf|docx)$/iu.test(name) && data.length <= maxBytes,
    'Se requiere un PDF o DOCX de hasta 24 MiB y nombre simple.',
  );
  const pdf = name.toLowerCase().endsWith('.pdf');
  requireCondition(
    data.length >= 5 &&
      (pdf
        ? data.subarray(0, 5).toString() === '%PDF-' && data.includes('%%EOF')
        : data.readUInt32LE(0) === 0x04034b50 &&
          data.includes('word/document.xml') &&
          !data.includes('vbaProject.bin')),
    'El contenido no coincide con el tipo de documento.',
  );
  const dir = await mkdtemp(join(tmpdir(), 'bb-preview-'));
  try {
    const path = join(dir, name);
    await writeFile(path, data, { mode: 0o600 });
    const excerpt = await extractText(path, { maxChars: 1500, maxPages: 2 });
    requireCondition(excerpt.format !== 'unsupported', 'No se pudo validar el documento.');
    const id = randomUUID();
    const expires = Date.now() + 3600000;
    const metadata = {
      documentId: id,
      name,
      size: data.length,
      sha256: digest(data),
      mime: pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      excerpt,
      expiresAt: new Date(expires).toISOString(),
    };
    store((db) => {
      const count = db.prepare('SELECT COUNT(*) AS n FROM documents').get();
      requireCondition(Number(count?.n) < 10, 'Hay diez documentos pendientes. Espera a que venzan.');
      db.prepare('INSERT INTO documents VALUES (?,?,?,?,?)').run(owner, id, JSON.stringify(metadata), data, expires);
    });
    return metadata;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function documentById(owner: string, id: string) {
  const row = store((db) => db.prepare('SELECT metadata,bytes FROM documents WHERE owner=? AND id=?').get(owner, id));
  requireCondition(
    row?.bytes instanceof Uint8Array && typeof row.metadata === 'string',
    'Documento inexistente o vencido.',
  );
  const metadata = JSON.parse(row.metadata) as Awaited<ReturnType<typeof stage>>;
  requireCondition(digest(row.bytes) === metadata.sha256, 'El archivo cambió.');
  return { metadata, bytes: Buffer.from(row.bytes) };
}
