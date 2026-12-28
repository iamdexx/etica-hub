/**
 * Model-agnostic vision & OCR document parser for Labs.
 *
 * Extracts structured text, tables, and figure summaries from a scientific
 * paper page (PNG/JPEG, or a single PDF page that already embeds a raster
 * image). Backed by NVIDIA NIM:
 *   - parse:  NVIDIA_PARSE_MODEL  (default nvidia/nemotron-3.5-parse)
 *   - OCR:    NVIDIA_OCR_MODEL    (default nvidia/nemotron-ocr-v2)
 *   - vision: NVIDIA_VISION_MODEL (default nvidia/nemotron-3.5-super-vl-120b-a12b)
 *
 * Auth uses NVIDIA_API_KEY (or the first NVIDIA_API_KEYS entry). This module
 * does not import the Labs chat client so it can be swapped independently.
 *
 * Hosted build.nvidia.com endpoints are for prototyping. Production should
 * point NVIDIA_PARSE_URL / NVIDIA_OCR_URL / NVIDIA_VISION_URL at a self-hosted
 * NIM or NVIDIA AI Enterprise.
 */

export const DEFAULT_PARSE_MODEL = 'nvidia/nemotron-3.5-parse';
export const DEFAULT_OCR_MODEL = 'nvidia/nemotron-ocr-v2';
export const DEFAULT_VISION_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

export const DEFAULT_PARSE_URL_PREFIX = 'https://ai.api.nvidia.com/v1/retrieval';
export const DEFAULT_OCR_URL_PREFIX = 'https://ai.api.nvidia.com/v1/cv';
export const DEFAULT_VISION_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';

/** Stay under typical serverless request caps while covering a 300 DPI page. */
export const MAX_DOCUMENT_BYTES = 3_500_000;
export const MIN_DOCUMENT_BYTES = 32;
/** Hosted OCR inline base64 cap from the NIM catalog examples. */
export const OCR_INLINE_BASE64_LIMIT = 180_000;

export const ALLOWED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'application/pdf',
] as const;

export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];
export type RasterMimeType = 'image/png' | 'image/jpeg';

export interface ParsedTable {
  caption?: string;
  markdown: string;
  headers: string[];
  rows: string[][];
}

export interface ParsedFigure {
  caption?: string;
  summary?: string;
}

export interface DocumentParseSuccess {
  ok: true;
  text: string;
  tables: ParsedTable[];
  figureSummary: string;
  figures: ParsedFigure[];
  mimeType: RasterMimeType;
  models: {
    parse?: string;
    ocr?: string;
    vision?: string;
  };
  finishReason?: string;
}

export interface DocumentParseFailure {
  ok: false;
  status: number;
  error: string;
  unavailable?: boolean;
}

export type DocumentParseResult = DocumentParseSuccess | DocumentParseFailure;

export interface DocumentPayloadInput {
  mimeType?: unknown;
  dataBase64?: unknown;
  bytes?: Uint8Array;
}

export interface ValidatedDocument {
  mimeType: AllowedMimeType;
  rasterMimeType: RasterMimeType;
  bytes: Uint8Array;
  filename: string;
}

export interface DocumentParserOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const PARSE_TIMEOUT_MS = 45_000;
const VISION_TIMEOUT_MS = 40_000;
const OCR_TIMEOUT_MS = 25_000;

const VISION_PROMPT = [
  'You are extracting structured content from one scientific paper page.',
  'Return ONLY a JSON object with keys:',
  '  "text": full readable page text in reading order,',
  '  "tables": array of { "caption": string, "headers": string[], "rows": string[][] },',
  '  "figureSummary": concise summary of every figure, plot, blot, or diagram on the page.',
  'If a field is absent, use an empty string or empty array. Do not wrap the JSON in markdown.',
].join(' ');

export function hasDocumentParserKey(): boolean {
  return readDocumentParserKey().length > 0;
}

export function readParseModel(): string {
  return readEnvSlug('NVIDIA_PARSE_MODEL', DEFAULT_PARSE_MODEL);
}

export function readOcrModel(): string {
  return readEnvSlug('NVIDIA_OCR_MODEL', DEFAULT_OCR_MODEL);
}

export function readVisionModel(): string {
  return readEnvSlug('NVIDIA_VISION_MODEL', DEFAULT_VISION_MODEL);
}

export function parseUrlForModel(model = readParseModel()): string {
  const override = (process.env.NVIDIA_PARSE_URL ?? '').trim();
  if (override) return override;
  return `${DEFAULT_PARSE_URL_PREFIX}/${trimSlashes(model)}/parse`;
}

export function ocrUrlForModel(model = readOcrModel()): string {
  const override = (process.env.NVIDIA_OCR_URL ?? '').trim();
  if (override) return override;
  return `${DEFAULT_OCR_URL_PREFIX}/${trimSlashes(model)}`;
}

export function visionUrl(): string {
  const override = (process.env.NVIDIA_VISION_URL ?? '').trim();
  return override || DEFAULT_VISION_URL;
}

export function normalizeMimeType(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().split(';')[0]?.trim() ?? '';
}

export function isAllowedMimeType(value: unknown): value is AllowedMimeType {
  const mime = normalizeMimeType(value);
  return (ALLOWED_MIME_TYPES as readonly string[]).includes(mime);
}

export function sniffMimeType(bytes: Uint8Array): AllowedMimeType | null {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 5) {
    const header = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!);
    if (header === '%PDF-') return 'application/pdf';
  }
  return null;
}

export function decodeBase64Payload(value: unknown): Uint8Array | null {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  const dataUrl = raw.match(/^data:([^;,]+)?(;base64)?,(.*)$/i);
  if (dataUrl) {
    raw = dataUrl[3] ?? '';
  }
  raw = raw.replace(/\s+/g, '');
  if (!raw || raw.length % 4 === 1) return null;
  try {
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 0) return null;
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

export function validateDocumentPayload(
  input: DocumentPayloadInput,
): { ok: true; document: ValidatedDocument } | DocumentParseFailure {
  const declared = normalizeMimeType(input.mimeType);
  if (declared && !isAllowedMimeType(declared)) {
    return fail(415, `Unsupported MIME type "${declared}". Use image/png, image/jpeg, or application/pdf.`);
  }

  const bytes = input.bytes ?? decodeBase64Payload(input.dataBase64);
  if (!bytes) {
    return fail(400, 'A base64 document payload is required.');
  }
  if (bytes.byteLength < MIN_DOCUMENT_BYTES) {
    return fail(400, 'Document payload is empty or too small.');
  }
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    return fail(413, `Document payload exceeds the ${MAX_DOCUMENT_BYTES} byte limit.`);
  }

  const sniffed = sniffMimeType(bytes);
  const mime = sniffed ?? (declared ? (declared as AllowedMimeType) : '');
  if (!mime || !isAllowedMimeType(mime)) {
    return fail(415, 'Unsupported or unrecognized document type. Use PNG, JPEG, or a single PDF page.');
  }
  if (declared && sniffed && declared !== sniffed && !(declared === 'image/jpg' && sniffed === 'image/jpeg')) {
    return fail(415, `Declared MIME type "${declared}" does not match the file contents.`);
  }

  if (mime === 'application/pdf') {
    const pageCount = countPdfPages(bytes);
    if (pageCount > 1) {
      return fail(400, 'PDF payloads must contain a single page. Split the paper and retry.');
    }
    const extracted = extractRasterFromPdf(bytes);
    if (!extracted) {
      return fail(
        415,
        'PDF pages must be rendered to PNG or JPEG before parsing, unless the page already embeds a raster image.',
      );
    }
    return {
      ok: true,
      document: {
        mimeType: 'application/pdf',
        rasterMimeType: extracted.mimeType,
        bytes: extracted.bytes,
        filename: extracted.mimeType === 'image/png' ? 'page.png' : 'page.jpg',
      },
    };
  }

  const rasterMimeType: RasterMimeType = mime === 'image/png' ? 'image/png' : 'image/jpeg';
  return {
    ok: true,
    document: {
      mimeType: rasterMimeType,
      rasterMimeType,
      bytes,
      filename: rasterMimeType === 'image/png' ? 'page.png' : 'page.jpg',
    },
  };
}

export function countPdfPages(bytes: Uint8Array): number {
  const text = latin1(bytes);
  const matches = text.match(/\/Type\s*\/Page(?!s)\b/g);
  return matches?.length ?? 0;
}

export function extractRasterFromPdf(
  bytes: Uint8Array,
): { mimeType: RasterMimeType; bytes: Uint8Array } | null {
  const jpeg = extractDelimited(bytes, [0xff, 0xd8, 0xff], [0xff, 0xd9], true);
  const png = extractDelimited(
    bytes,
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82],
    true,
  );
  if (jpeg && png) return jpeg.bytes.byteLength >= png.bytes.byteLength ? jpeg : png;
  return jpeg ?? png;
}

export function stripParseControlTokens(content: string): string {
  return content
    .replace(/<(?:x|y)_[0-9.]+>/g, '')
    .replace(/<class_[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractTablesFromText(content: string): ParsedTable[] {
  const tables: ParsedTable[] = [];
  const latex = content.matchAll(/\\begin\{tabular\}[\s\S]*?\\end\{tabular\}/g);
  for (const match of latex) {
    const parsed = parseLatexTabular(match[0]!);
    if (parsed) tables.push(parsed);
  }
  const markdown = content.matchAll(/(?:^|\n)(\|[^\n]+\|\n\|[-:| ]+\|\n(?:\|[^\n]+\|\n?)*)/g);
  for (const match of markdown) {
    const parsed = parseMarkdownTable(match[1]!);
    if (parsed) tables.push(parsed);
  }
  return tables;
}

export function extractFiguresFromParse(content: string): ParsedFigure[] {
  const figures: ParsedFigure[] = [];
  const blocks = content.split(/\n{2,}/);
  let pendingCaption: string | undefined;
  for (const block of blocks) {
    const caption = block.match(/([\s\S]*?)<class_Caption>/);
    if (caption) {
      pendingCaption = stripParseControlTokens(caption[1] ?? '') || pendingCaption;
    }
    if (/<class_(?:Picture|Figure)>/.test(block)) {
      figures.push({ caption: pendingCaption });
      pendingCaption = undefined;
    }
  }
  return figures;
}

export function normalizeParseResponse(payload: unknown): {
  raw: string;
  text: string;
  tables: ParsedTable[];
  figures: ParsedFigure[];
  finishReason?: string;
} {
  const record = asRecord(payload);
  const raw = typeof record?.content === 'string' ? record.content : '';
  const finishReason = typeof record?.finish_reason === 'string' ? record.finish_reason : undefined;
  return {
    raw,
    text: stripParseControlTokens(raw),
    tables: extractTablesFromText(raw),
    figures: extractFiguresFromParse(raw),
    finishReason,
  };
}

export function normalizeOcrResponse(payload: unknown): string {
  const record = asRecord(payload);
  const data = Array.isArray(record?.data) ? record.data : [];
  const lines: string[] = [];
  for (const page of data) {
    const detections = asRecord(page)?.text_detections;
    if (!Array.isArray(detections)) continue;
    for (const det of detections) {
      const text = asRecord(asRecord(det)?.text_prediction)?.text;
      if (typeof text === 'string' && text.trim()) lines.push(text.trim());
    }
  }
  return lines.join('\n').trim();
}

export function normalizeVisionResponse(payload: unknown): {
  text: string;
  tables: ParsedTable[];
  figureSummary: string;
} {
  const record = asRecord(payload);
  const choices = Array.isArray(record?.choices) ? record.choices : [];
  const message = asRecord(asRecord(choices[0])?.message);
  const content = flattenMessageContent(message?.content);
  const parsed = parseJsonObject(content);
  if (parsed) {
    return {
      text: typeof parsed.text === 'string' ? parsed.text.trim() : '',
      tables: normalizeVisionTables(parsed.tables),
      figureSummary: typeof parsed.figureSummary === 'string' ? parsed.figureSummary.trim() : '',
    };
  }
  return {
    text: content.trim(),
    tables: extractTablesFromText(content),
    figureSummary: '',
  };
}

export async function parseDocument(
  input: DocumentPayloadInput,
  opts: DocumentParserOptions = {},
): Promise<DocumentParseResult> {
  const validated = validateDocumentPayload(input);
  if (!validated.ok) return validated;

  const apiKey = readDocumentParserKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      unavailable: true,
      error: 'Document parser is unavailable because NVIDIA_API_KEY is not configured.',
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const document = validated.document;
  const parseModel = readParseModel();
  const ocrModel = readOcrModel();
  const visionModel = readVisionModel();

  const [parseOutcome, visionOutcome] = await Promise.all([
    invokeParse(document, apiKey, parseModel, fetchImpl, opts),
    invokeVision(document, apiKey, visionModel, fetchImpl, opts),
  ]);

  let ocrText = '';
  let usedOcr = false;
  const parseText = parseOutcome.ok ? parseOutcome.value.text : '';
  const visionText = visionOutcome.ok ? visionOutcome.value.text : '';
  if (!parseText && !visionText) {
    const ocrOutcome = await invokeOcr(document, apiKey, ocrModel, fetchImpl, opts);
    if (ocrOutcome.ok) {
      ocrText = ocrOutcome.value;
      usedOcr = Boolean(ocrText);
    }
  }

  const text = parseText || visionText || ocrText;
  const tables = (parseOutcome.ok && parseOutcome.value.tables.length > 0)
    ? parseOutcome.value.tables
    : (visionOutcome.ok ? visionOutcome.value.tables : []);
  const figures = parseOutcome.ok ? parseOutcome.value.figures : [];
  const figureSummary = (visionOutcome.ok && visionOutcome.value.figureSummary)
    || figures.map((f) => f.caption).filter(Boolean).join(' ')
    || '';

  if (!text && tables.length === 0 && !figureSummary) {
    const detail = firstError(parseOutcome, visionOutcome);
    return fail(502, detail || 'Document parser returned no extractable content.');
  }

  return {
    ok: true,
    text,
    tables,
    figureSummary,
    figures: figures.map((figure) => ({
      ...figure,
      summary: figureSummary || figure.summary,
    })),
    mimeType: document.rasterMimeType,
    models: {
      parse: parseOutcome.ok ? parseModel : undefined,
      vision: visionOutcome.ok ? visionModel : undefined,
      ocr: usedOcr ? ocrModel : undefined,
    },
    finishReason: parseOutcome.ok ? parseOutcome.value.finishReason : undefined,
  };
}

function readDocumentParserKey(): string {
  const single = (process.env.NVIDIA_API_KEY ?? '').trim();
  if (single) return single;
  const multi = process.env.NVIDIA_API_KEYS ?? '';
  for (const piece of multi.split(',')) {
    const key = piece.trim();
    if (key) return key;
  }
  return '';
}

function readEnvSlug(name: string, fallback: string): string {
  const value = (process.env[name] ?? '').trim();
  return value || fallback;
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function fail(status: number, error: string): DocumentParseFailure {
  return { ok: false, status, error };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('latin1');
}

function extractDelimited(
  bytes: Uint8Array,
  startSig: number[],
  endSig: number[],
  includeEnd: boolean,
): { mimeType: RasterMimeType; bytes: Uint8Array } | null {
  const start = indexOfSignature(bytes, startSig, 0);
  if (start < 0) return null;
  const endAt = indexOfSignature(bytes, endSig, start + startSig.length);
  if (endAt < 0) return null;
  const end = includeEnd ? endAt + endSig.length : endAt;
  const slice = bytes.subarray(start, end);
  if (slice.byteLength < MIN_DOCUMENT_BYTES) return null;
  const mimeType: RasterMimeType = startSig[0] === 0x89 ? 'image/png' : 'image/jpeg';
  return { mimeType, bytes: slice };
}

function indexOfSignature(bytes: Uint8Array, sig: number[], from: number): number {
  outer: for (let i = from; i <= bytes.length - sig.length; i++) {
    for (let j = 0; j < sig.length; j++) {
      if (bytes[i + j] !== sig[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function parseLatexTabular(block: string): ParsedTable | null {
  const body = block
    .replace(/\\begin\{tabular\}\{[^}]*\}/, '')
    .replace(/\\end\{tabular\}/, '')
    .trim();
  const rows = body
    .split(/\\\\/)
    .map((row) => row.replace(/\\hline/g, '').trim())
    .filter(Boolean)
    .map((row) => row.split('&').map((cell) => cell.trim()));
  if (rows.length === 0) return null;
  const headers = rows[0] ?? [];
  const data = rows.slice(1);
  return {
    markdown: toMarkdownTable(headers, data),
    headers,
    rows: data,
  };
}

function parseMarkdownTable(block: string): ParsedTable | null {
  const lines = block.trim().split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const split = (line: string) => line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
  const headers = split(lines[0]!);
  const rows = lines.slice(2).map(split);
  return {
    markdown: toMarkdownTable(headers, rows),
    headers,
    rows,
  };
}

function toMarkdownTable(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

function flattenMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      const record = asRecord(part);
      return typeof record?.text === 'string' ? record.text : '';
    })
    .join('\n')
    .trim();
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return asRecord(parsed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      return asRecord(JSON.parse(trimmed.slice(start, end + 1)));
    } catch {
      return null;
    }
  }
}

function normalizeVisionTables(value: unknown): ParsedTable[] {
  if (!Array.isArray(value)) return [];
  const tables: ParsedTable[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const headers = Array.isArray(record.headers)
      ? record.headers.map((h) => String(h ?? '').trim())
      : [];
    const rows = Array.isArray(record.rows)
      ? record.rows
        .filter((row) => Array.isArray(row))
        .map((row) => (row as unknown[]).map((cell) => String(cell ?? '').trim()))
      : [];
    if (headers.length === 0 && rows.length === 0) continue;
    tables.push({
      caption: typeof record.caption === 'string' ? record.caption.trim() : undefined,
      markdown: typeof record.markdown === 'string' && record.markdown.trim()
        ? record.markdown.trim()
        : toMarkdownTable(headers, rows),
      headers,
      rows,
    });
  }
  return tables;
}

function dataUrlFor(document: ValidatedDocument): string {
  return `data:${document.rasterMimeType};base64,${Buffer.from(document.bytes).toString('base64')}`;
}

function redactSecrets(detail: string): string {
  return detail
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/nvapi-[A-Za-z0-9_-]+/g, '[redacted]')
    .slice(0, 240);
}

async function readErrorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return redactSecrets(text);
}

function composeTimeout(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onExternal = () => ctrl.abort();
  if (external) {
    if (external.aborted) ctrl.abort();
    else external.addEventListener('abort', onExternal, { once: true });
  }
  return {
    signal: ctrl.signal,
    clear: () => {
      clearTimeout(timer);
      if (external) external.removeEventListener('abort', onExternal);
    },
  };
}

async function invokeParse(
  document: ValidatedDocument,
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch,
  opts: DocumentParserOptions,
): Promise<{ ok: true; value: ReturnType<typeof normalizeParseResponse> } | DocumentParseFailure> {
  const timeout = composeTimeout(opts.timeoutMs ?? PARSE_TIMEOUT_MS, opts.signal);
  try {
    const form = new FormData();
    const blob = new Blob([Buffer.from(document.bytes)], { type: document.rasterMimeType });
    form.append('document', blob, document.filename);
    form.append(
      'options',
      new Blob([JSON.stringify({ decoding: { max_output_tokens: 9000 } })], { type: 'application/json' }),
    );
    const res = await fetchImpl(parseUrlForModel(model), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      body: form,
      signal: timeout.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      return fail(res.status >= 400 ? res.status : 502, `Parse model failed (${res.status}): ${await readErrorDetail(res)}`);
    }
    const payload = await res.json().catch(() => ({}));
    return { ok: true, value: normalizeParseResponse(payload) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(502, `Parse model request failed: ${redactSecrets(message)}`);
  } finally {
    timeout.clear();
  }
}

async function invokeOcr(
  document: ValidatedDocument,
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch,
  opts: DocumentParserOptions,
): Promise<{ ok: true; value: string } | DocumentParseFailure> {
  const dataUrl = dataUrlFor(document);
  if (dataUrl.length > OCR_INLINE_BASE64_LIMIT) {
    return fail(413, 'OCR skipped because the page image exceeds the inline size limit.');
  }
  const timeout = composeTimeout(opts.timeoutMs ?? OCR_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchImpl(ocrUrlForModel(model), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        input: [{ type: 'image_url', url: dataUrl }],
        merge_levels: ['paragraph'],
      }),
      signal: timeout.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      return fail(res.status >= 400 ? res.status : 502, `OCR model failed (${res.status}): ${await readErrorDetail(res)}`);
    }
    const payload = await res.json().catch(() => ({}));
    return { ok: true, value: normalizeOcrResponse(payload) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(502, `OCR model request failed: ${redactSecrets(message)}`);
  } finally {
    timeout.clear();
  }
}

async function invokeVision(
  document: ValidatedDocument,
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch,
  opts: DocumentParserOptions,
): Promise<{ ok: true; value: ReturnType<typeof normalizeVisionResponse> } | DocumentParseFailure> {
  const timeout = composeTimeout(opts.timeoutMs ?? VISION_TIMEOUT_MS, opts.signal);
  try {
    const res = await fetchImpl(visionUrl(), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 2048,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: VISION_PROMPT },
              { type: 'image_url', image_url: { url: dataUrlFor(document) } },
            ],
          },
        ],
      }),
      signal: timeout.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      return fail(res.status >= 400 ? res.status : 502, `Vision model failed (${res.status}): ${await readErrorDetail(res)}`);
    }
    const payload = await res.json().catch(() => ({}));
    return { ok: true, value: normalizeVisionResponse(payload) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail(502, `Vision model request failed: ${redactSecrets(message)}`);
  } finally {
    timeout.clear();
  }
}

function firstError(
  ...outcomes: Array<{ ok: true } | DocumentParseFailure>
): string {
  for (const outcome of outcomes) {
    if (!outcome.ok) return outcome.error;
  }
  return '';
}
