import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';

export type DocumentFormat = 'pdf' | 'docx' | 'unsupported';

export type DocumentParseStatus =
  | 'ok'
  | 'scanned_pdf'
  | 'encrypted_pdf'
  | 'corrupted'
  | 'empty'
  | 'too_large'
  | 'timeout'
  | 'unsupported_format';

export interface RawDocumentPage {
  pageNumber: number;
  text: string;
  meaningfulChars: number;
}

export interface ParsedRawDocument {
  ok: boolean;
  status: DocumentParseStatus;
  format: DocumentFormat;
  displayName: string;
  docHash: string;
  bytes: number;
  pageCount: number;
  truncatedPages: boolean;
  meaningfulChars: number;
  pages: RawDocumentPage[];
  textTruncated: boolean;
  userMessageZh: string;
  userMessageEn: string;
}

export interface ParseDocumentOptions {
  buffer: Uint8Array | Buffer;
  filename?: string;
  mimeType?: string;
  maxBytes?: number;
  maxPages?: number;
  timeoutMs?: number;
  /** Internal test hook to simulate slow/hanging parsers deterministically. */
  _testDelayMs?: number;
}

export const DEFAULT_MAX_DOC_BYTES = 10 * 1024 * 1024;
export const MIN_MAX_DOC_BYTES = 262_144;
export const MAX_MAX_DOC_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 50;
export const MIN_MAX_PDF_PAGES = 1;
export const MAX_MAX_PDF_PAGES = 100;
export const DEFAULT_DOC_PARSE_TIMEOUT_MS = 15_000;
export const MIN_DOC_PARSE_TIMEOUT_MS = 1_000;
export const MAX_DOC_PARSE_TIMEOUT_MS = 30_000;
export const MAX_EXTRACTED_CHARS = 300_000;
export const MAX_DOCX_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
export const MAX_DOCX_ZIP_ENTRIES = 2_048;

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CDH_SIG = 0x02014b50;

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const DOCX_MIME_RE = /^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document$/iu;
const LEGACY_DOC_MIME_RE = /^application\/msword$/iu;
const PDF_MIME_RE = /^application\/pdf$/iu;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** Return a safe display basename stripped of paths, control characters, and angle/bracket spoofing. */
export function sanitizeDisplayFilename(raw?: string, fallback = 'document'): string {
  const str = String(raw ?? '').trim();
  if (!str) return fallback;
  // Normalize Windows & POSIX separators before extracting basename so local paths never survive.
  const unixLike = str.replace(/\\/gu, '/');
  const base = basename(unixLike)
    .replace(/[\u0000-\u001f\u007f<>[\]{}|`]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base.slice(0, 80);
}

export function countMeaningfulChars(text: string): number {
  const matches = String(text ?? '').match(/[\p{L}\p{N}]/gu);
  return matches ? matches.length : 0;
}

export function isLikelyScannedPdf(pages: RawDocumentPage[]): boolean {
  if (pages.length === 0) return false;
  const totalMeaningful = pages.reduce((sum, p) => sum + p.meaningfulChars, 0);
  if (totalMeaningful < 40) return true;
  const avgPerPage = totalMeaningful / pages.length;
  const pagesWithText = pages.filter((p) => p.meaningfulChars >= 25).length;
  return avgPerPage < 30 && pagesWithText / pages.length < 0.35;
}

function hasPdfMagic(buf: Buffer): boolean {
  const head = buf.subarray(0, Math.min(buf.length, 1024));
  return head.indexOf(PDF_MAGIC) >= 0;
}

function hasOle2Magic(buf: Buffer): boolean {
  return buf.length >= OLE2_MAGIC.length && buf.subarray(0, OLE2_MAGIC.length).equals(OLE2_MAGIC);
}

function hasZipMagic(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  return (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  );
}

/**
 * Inspect ZIP Central Directory uncompressed sizes BEFORE invoking `mammoth` to stop DOCX ZIP bombs
 * without allocating decompressed XML buffers in memory.
 */
export function inspectDocxZipBounds(
  buf: Buffer,
  maxUncompressedBytes = MAX_DOCX_UNCOMPRESSED_BYTES,
): { ok: true; totalUncompressedBytes: number; entryCount: number } | { ok: false; status: 'too_large' | 'corrupted' } {
  if (buf.length < 22) return { ok: false, status: 'corrupted' };
  const minOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return { ok: false, status: 'corrupted' };

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount === 0 || entryCount > MAX_DOCX_ZIP_ENTRIES) {
    return { ok: false, status: entryCount > MAX_DOCX_ZIP_ENTRIES ? 'too_large' : 'corrupted' };
  }
  if (cdOffset + cdSize > buf.length || cdOffset >= eocdOffset) {
    return { ok: false, status: 'corrupted' };
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let parsedEntries = 0;
  while (cursor + 46 <= cdOffset + cdSize && parsedEntries < entryCount) {
    if (buf.readUInt32LE(cursor) !== ZIP_CDH_SIG) {
      return { ok: false, status: 'corrupted' };
    }
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);

    // Reject ZIP64 overflow sentinels (0xFFFFFFFF) or excessive uncompressed size/ratio.
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      return { ok: false, status: 'too_large' };
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxUncompressedBytes) {
      return { ok: false, status: 'too_large' };
    }
    if (uncompressedSize > 2 * 1024 * 1024 && compressedSize > 0 && uncompressedSize / compressedSize > 100) {
      return { ok: false, status: 'too_large' };
    }

    cursor += 46 + nameLen + extraLen + commentLen;
    parsedEntries += 1;
  }

  if (parsedEntries === 0) return { ok: false, status: 'corrupted' };
  return { ok: true, totalUncompressedBytes: totalUncompressed, entryCount: parsedEntries };
}

/** Zero-allocation oversize refusal helper (preserves real file byte size & safe metadata hash). */
export function createOversizeRawDocument(input: {
  filename?: string;
  bytes: number;
  maxBytes?: number;
  format?: DocumentFormat;
}): ParsedRawDocument {
  const maxBytes = clampInt(input.maxBytes, DEFAULT_MAX_DOC_BYTES, MIN_MAX_DOC_BYTES, MAX_MAX_DOC_BYTES);
  const displayName = sanitizeDisplayFilename(input.filename);
  const safeBytes = Math.max(0, Math.round(Number.isFinite(input.bytes) ? input.bytes : 0));
  const docHash = createHash('sha256')
    .update(`oversize:${safeBytes}:${displayName}`)
    .digest('hex')
    .slice(0, 12);
  const msgs = buildStatusMessages('too_large', { maxBytes });
  return {
    ok: false,
    status: 'too_large',
    format: input.format ?? 'unsupported',
    displayName,
    docHash,
    bytes: safeBytes,
    pageCount: 0,
    truncatedPages: false,
    meaningfulChars: 0,
    pages: [],
    textTruncated: false,
    userMessageZh: msgs.zh,
    userMessageEn: msgs.en,
  };
}

export interface DetectedFormat {
  format: DocumentFormat;
  legacyDoc?: boolean;
  mismatch?: boolean;
}

/** Validate document format using magic bytes first; never trust extension or MIME alone. */
export function detectDocumentFormat(
  buffer: Uint8Array | Buffer,
  filename?: string,
  mimeType?: string,
): DetectedFormat {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const cleanMime = String(mimeType ?? '').split(';')[0]!.trim().toLowerCase();
  const cleanName = sanitizeDisplayFilename(filename, '').toLowerCase();

  if (hasOle2Magic(buf)) {
    return { format: 'unsupported', legacyDoc: true };
  }
  if (hasPdfMagic(buf)) {
    return { format: 'pdf' };
  }
  if (hasZipMagic(buf)) {
    const hintsDocx =
      DOCX_MIME_RE.test(cleanMime) ||
      cleanName.endsWith('.docx') ||
      !cleanMime ||
      cleanMime === 'application/octet-stream' ||
      cleanMime === 'application/zip';
    if (hintsDocx) {
      return { format: 'docx' };
    }
    return { format: 'unsupported', mismatch: true };
  }

  if (LEGACY_DOC_MIME_RE.test(cleanMime) || cleanName.endsWith('.doc')) {
    return { format: 'unsupported', legacyDoc: true };
  }
  if (PDF_MIME_RE.test(cleanMime) || cleanName.endsWith('.pdf')) {
    return { format: 'pdf', mismatch: true };
  }
  if (DOCX_MIME_RE.test(cleanMime) || cleanName.endsWith('.docx')) {
    return { format: 'docx', mismatch: true };
  }
  return { format: 'unsupported' };
}

function normalizeExtractedText(raw: string): string {
  return String(raw ?? '')
    .replace(/\u0000/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function isEncryptedPdfError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    name === 'PasswordException' ||
    /password|encrypted|need a password|incorrect password/iu.test(msg)
  );
}

async function runWithTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error('document_parse_timeout');
      err.name = 'DocumentParseTimeoutError';
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([task, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function buildStatusMessages(status: DocumentParseStatus, opts: {
  legacyDoc?: boolean;
  pageCount?: number;
  maxPages?: number;
  truncatedPages?: boolean;
  maxBytes?: number;
} = {}): { zh: string; en: string } {
  switch (status) {
    case 'ok':
      if (opts.truncatedPages) {
        return {
          zh: `文档已解析（共 ${opts.pageCount ?? 0} 页，已按上限截取前 ${opts.maxPages ?? DEFAULT_MAX_PDF_PAGES} 页并按条款分块）。`,
          en: `Document parsed (${opts.pageCount ?? 0} pages total; capped to the first ${opts.maxPages ?? DEFAULT_MAX_PDF_PAGES} pages and split by clauses).`,
        };
      }
      return {
        zh: '文档已成功解析并完成合同条款分块。',
        en: 'Document parsed and segmented into contract clauses.',
      };
    case 'scanned_pdf':
      return {
        zh: '这份 PDF 检测为扫描件/纯图片版（缺少可选文字层），无法直接提取合同文本。请把最关键的条款页截图发给我（自动走 saul-vision 识图审阅），或转换为带文字层的 OCR PDF 后再发。',
        en: 'This PDF appears to be a scanned image without an embedded text layer. Send screenshots of the key clause pages for saul-vision review, or upload a searchable OCR PDF instead.',
      };
    case 'encrypted_pdf':
      return {
        zh: '这份 PDF 带有密码加密保护，无法直接读取。请先解除密码保护后再发送。',
        en: 'This PDF is password-protected and cannot be read directly. Please remove the password lock and resend it.',
      };
    case 'corrupted':
      return {
        zh: '文档文件似乎已损坏或格式不完整，无法正常解析。请确认文件能正常打开后重新导出为标准 PDF 或 DOCX。',
        en: 'The uploaded file appears corrupted or malformed and could not be parsed. Please re-export a clean PDF or DOCX copy and try again.',
      };
    case 'empty':
      return {
        zh: '文档中没有检测到可提取的文字内容（可能是空白文件）。请检查后再发送。',
        en: 'No readable text was found in this document (it appears blank). Please check the file and try again.',
      };
    case 'too_large': {
      const mb = Math.max(1, Math.round((opts.maxBytes ?? DEFAULT_MAX_DOC_BYTES) / (1024 * 1024)));
      return {
        zh: `文件体积超过 ${mb} MB 上限，无法直接解析。请拆分关键章节或压缩后再发。`,
        en: `This file exceeds the ${mb} MB limit. Split out the key sections or compress it before resending.`,
      };
    }
    case 'timeout':
      return {
        zh: '文档解析耗时超出安全上限，已中止处理。建议拆分为更小页数或直接截取重点条款页发送。',
        en: 'Document parsing timed out for safety. Try splitting it into fewer pages or sending screenshots of the key clauses.',
      };
    case 'unsupported_format':
      if (opts.legacyDoc) {
        return {
          zh: '暂不支持旧版 .doc 二进制格式，请在 Word/WPS 中「另存为 .docx 或 .pdf」后再发送。',
          en: 'Legacy binary .doc files are not supported. Please save the file as .docx or .pdf and send it again.',
        };
      }
      return {
        zh: '仅支持标准 PDF（.pdf）和 Word（.docx）文档，请确认文件格式后再发。',
        en: 'Only standard PDF (.pdf) and Word (.docx) documents are supported. Please check the format and resend.',
      };
  }
}

/**
 * Pure-JS PDF (`unpdf`) & DOCX (`mammoth`) parser with magic-byte validation,
 * size/page/character/timeout hard limits, scanned-PDF detection, and graceful degradation.
 */
export async function parseDocumentBuffer(options: ParseDocumentOptions): Promise<ParsedRawDocument> {
  const rawBuf = Buffer.isBuffer(options.buffer)
    ? options.buffer
    : Buffer.from(options.buffer.buffer, options.buffer.byteOffset, options.buffer.byteLength);
  const maxBytes = clampInt(options.maxBytes, DEFAULT_MAX_DOC_BYTES, MIN_MAX_DOC_BYTES, MAX_MAX_DOC_BYTES);
  const maxPages = clampInt(options.maxPages, DEFAULT_MAX_PDF_PAGES, MIN_MAX_PDF_PAGES, MAX_MAX_PDF_PAGES);
  const timeoutMs = clampInt(
    options.timeoutMs,
    DEFAULT_DOC_PARSE_TIMEOUT_MS,
    MIN_DOC_PARSE_TIMEOUT_MS,
    MAX_DOC_PARSE_TIMEOUT_MS,
  );
  const displayName = sanitizeDisplayFilename(options.filename);
  const docHash = createHash('sha256').update(rawBuf).digest('hex').slice(0, 12);
  const bytes = rawBuf.length;

  const makeFailure = (
    status: DocumentParseStatus,
    format: DocumentFormat,
    extra: {
      legacyDoc?: boolean;
      pageCount?: number;
      truncatedPages?: boolean;
      meaningfulChars?: number;
      pages?: RawDocumentPage[];
    } = {},
  ): ParsedRawDocument => {
    const msgs = buildStatusMessages(status, {
      legacyDoc: extra.legacyDoc,
      pageCount: extra.pageCount,
      maxPages,
      truncatedPages: extra.truncatedPages,
      maxBytes,
    });
    return {
      ok: false,
      status,
      format,
      displayName,
      docHash,
      bytes,
      pageCount: extra.pageCount ?? 0,
      truncatedPages: extra.truncatedPages ?? false,
      meaningfulChars: extra.meaningfulChars ?? 0,
      pages: extra.pages ?? [],
      textTruncated: false,
      userMessageZh: msgs.zh,
      userMessageEn: msgs.en,
    };
  };

  if (bytes === 0) {
    return makeFailure('empty', 'unsupported');
  }
  if (bytes > maxBytes) {
    return makeFailure('too_large', 'unsupported');
  }

  const detected = detectDocumentFormat(rawBuf, options.filename, options.mimeType);
  if (detected.format === 'unsupported') {
    return makeFailure('unsupported_format', 'unsupported', { legacyDoc: detected.legacyDoc });
  }
  if (detected.mismatch) {
    return makeFailure('corrupted', detected.format);
  }

  const runExtraction = async (): Promise<ParsedRawDocument> => {
    if (options._testDelayMs && options._testDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options._testDelayMs));
    }

    if (detected.format === 'pdf') {
      let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
      try {
        pdf = await getDocumentProxy(new Uint8Array(rawBuf));
        const totalPages = Number(pdf.numPages ?? 0);
        if (!Number.isFinite(totalPages) || totalPages <= 0) {
          return makeFailure('empty', 'pdf');
        }
        const pagesToRead = Math.min(totalPages, maxPages);
        const truncatedPages = totalPages > maxPages;
        const pageNumbers = Array.from({ length: pagesToRead }, (_, i) => i + 1);
        const extracted = await extractText(pdf, { mergePages: false, pages: pageNumbers });
        const rawPageTexts = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? '')];

        let remainingChars = MAX_EXTRACTED_CHARS;
        let textTruncated = false;
        const pages: RawDocumentPage[] = [];

        for (let i = 0; i < pagesToRead; i += 1) {
          let pageText = normalizeExtractedText(rawPageTexts[i] ?? '');
          if (pageText.length > remainingChars) {
            pageText = pageText.slice(0, remainingChars);
            textTruncated = true;
          }
          remainingChars = Math.max(0, remainingChars - pageText.length);
          pages.push({
            pageNumber: i + 1,
            text: pageText,
            meaningfulChars: countMeaningfulChars(pageText),
          });
        }

        const meaningfulChars = pages.reduce((sum, p) => sum + p.meaningfulChars, 0);
        if (isLikelyScannedPdf(pages)) {
          return makeFailure('scanned_pdf', 'pdf', {
            pageCount: totalPages,
            truncatedPages,
            meaningfulChars,
            pages,
          });
        }

        const msgs = buildStatusMessages('ok', { pageCount: totalPages, maxPages, truncatedPages });
        return {
          ok: true,
          status: 'ok',
          format: 'pdf',
          displayName,
          docHash,
          bytes,
          pageCount: totalPages,
          truncatedPages,
          meaningfulChars,
          pages,
          textTruncated,
          userMessageZh: msgs.zh,
          userMessageEn: msgs.en,
        };
      } catch (error) {
        if (isEncryptedPdfError(error)) {
          return makeFailure('encrypted_pdf', 'pdf');
        }
        return makeFailure('corrupted', 'pdf');
      } finally {
        const closable = pdf as { destroy?: () => Promise<void>; cleanup?: () => Promise<void> } | undefined;
        if (typeof closable?.destroy === 'function') {
          await closable.destroy().catch(() => undefined);
        } else if (typeof closable?.cleanup === 'function') {
          await closable.cleanup().catch(() => undefined);
        }
      }
    }

    // DOCX extraction via mammoth (pure JS) — pre-validate ZIP Central Directory bounds first to block ZIP bombs.
    const zipBounds = inspectDocxZipBounds(rawBuf);
    if (!zipBounds.ok) {
      return makeFailure(zipBounds.status, 'docx');
    }

    try {
      const result = await mammoth.extractRawText({ buffer: rawBuf });
      let text = normalizeExtractedText(result?.value ?? '');
      let textTruncated = false;
      if (text.length > MAX_EXTRACTED_CHARS) {
        text = text.slice(0, MAX_EXTRACTED_CHARS);
        textTruncated = true;
      }
      const meaningfulChars = countMeaningfulChars(text);
      if (meaningfulChars === 0) {
        return makeFailure('empty', 'docx');
      }
      const pages: RawDocumentPage[] = [{ pageNumber: 1, text, meaningfulChars }];
      const msgs = buildStatusMessages('ok', { pageCount: 1, maxPages, truncatedPages: false });
      return {
        ok: true,
        status: 'ok',
        format: 'docx',
        displayName,
        docHash,
        bytes,
        pageCount: 1,
        truncatedPages: false,
        meaningfulChars,
        pages,
        textTruncated,
        userMessageZh: msgs.zh,
        userMessageEn: msgs.en,
      };
    } catch {
      return makeFailure('corrupted', 'docx');
    }
  };

  try {
    return await runWithTimeout(runExtraction(), timeoutMs);
  } catch (error) {
    if (error instanceof Error && error.name === 'DocumentParseTimeoutError') {
      return makeFailure('timeout', detected.format);
    }
    return makeFailure('corrupted', detected.format);
  }
}
