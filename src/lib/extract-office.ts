import { createReadStream } from 'node:fs';
import { buffer } from 'node:stream/consumers';

export type OfficeFormat = 'docx' | 'pptx' | 'xlsx';
export interface OfficeExtractionRequest {
  filePath: string;
  format: OfficeFormat;
}

export type OfficeExtraction =
  | { status: 'ok'; text: string; hasWarnings: boolean }
  | { status: 'unavailable' | 'invalid' | 'limit' };

const MAX_INPUT_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000;
const OFFICE_MODULE = 'officeparser';

export async function extractOffice({ filePath, format }: OfficeExtractionRequest): Promise<OfficeExtraction> {
  // Read only the current local file, at most one byte past the size limit.
  const bytes = await buffer(createReadStream(filePath, { end: MAX_INPUT_BYTES }));
  if (bytes.length > MAX_INPUT_BYTES) return { status: 'limit' };
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) return { status: 'invalid' };

  let hasWarnings = false;
  const options = {
    fileType: format,
    extractAttachments: false,
    includeRawContent: false,
    ignoreComments: true,
    ignoreSlideMasters: true,
    ignorePageGeometry: true,
    ocr: false,
    abortSignal: AbortSignal.timeout(12_000),
    decompressionLimits: {
      maxUncompressedBytes: 32 * 1024 * 1024,
      maxZipEntries: 2_048,
      maxXmlElements: 150_000,
      maxTableCells: 40_000,
      maxRepeatedContent: MAX_TEXT_CHARS,
    },
    onWarning: (issue: { type: string }) => { hasWarnings ||= issue.type !== 'info'; },
  };

  // Keep TypeScript builds working when the optional package is not installed.
  const textOptions = {
    includeImages: false,
    onNode: (node: { type: string }): false | undefined => node.type === 'embed' ? false : undefined,
    textConfig: { preserveLayout: false },
  };
  const office: {
    parseOffice(input: Buffer, config: typeof options): Promise<{
      to(format: 'text', config: typeof textOptions): Promise<{ value: string }>;
    }>;
  } | undefined = await import(OFFICE_MODULE).catch(() => undefined);
  if (!office) return { status: 'unavailable' };

  try {
    const document = await office.parseOffice(bytes, options);
    const { value: text } = await document.to('text', textOptions);
    if (text.length > MAX_TEXT_CHARS) return { status: 'limit' };
    return { status: 'ok', text, hasWarnings };
  } catch (error) {
    const issue = (error as { officeIssue?: { code: string } } | undefined)?.officeIssue;
    if ((error as Error | undefined)?.name === 'AbortError' || issue?.code.endsWith('_LIMIT_EXCEEDED')) {
      return { status: 'limit' };
    }
    return { status: 'invalid' };
  }
}
