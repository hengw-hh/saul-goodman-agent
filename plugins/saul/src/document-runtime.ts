import {
  buildContractTurnDigest,
  chunkContractPages,
  type ContractChunk,
  type ContractRiskTag,
} from './contract-chunker.js';
import {
  createOversizeRawDocument,
  parseDocumentBuffer,
  type DocumentFormat,
  type DocumentParseStatus,
} from './document-parser.js';

export interface ParsedContractResult {
  ok: boolean;
  status: DocumentParseStatus;
  format: DocumentFormat;
  displayName: string;
  docHash: string;
  bytes: number;
  pageCount: number;
  truncatedPages: boolean;
  meaningfulChars: number;
  chunks: ContractChunk[];
  outline: string[];
  riskTagsSummary: ContractRiskTag[];
  turnDigest: string;
  truncatedChunks: boolean;
  selectedChunkCount: number;
  userMessageZh: string;
  userMessageEn: string;
}

export interface ParseAndChunkContractInput {
  buffer: Uint8Array | Buffer;
  filename?: string;
  mimeType?: string;
  maxBytes?: number;
  maxPages?: number;
  timeoutMs?: number;
  digestMaxChars?: number;
  maxSelectedChunks?: number;
  _testDelayMs?: number;
}

/**
 * Standalone zero-OpenClaw-dependency PDF/DOCX contract parser & clause-aware chunker.
 * Bundled to `plugins/saul/dist/document-runtime.js` for dynamic import by Saul Web Console and offline eval/tools.
 */
export async function parseAndChunkContractBuffer(
  input: ParseAndChunkContractInput,
): Promise<ParsedContractResult> {
  const parsed = await parseDocumentBuffer({
    buffer: input.buffer,
    filename: input.filename,
    mimeType: input.mimeType,
    maxBytes: input.maxBytes,
    maxPages: input.maxPages,
    timeoutMs: input.timeoutMs,
    _testDelayMs: input._testDelayMs,
  });

  if (!parsed.ok) {
    return {
      ok: false,
      status: parsed.status,
      format: parsed.format,
      displayName: parsed.displayName,
      docHash: parsed.docHash,
      bytes: parsed.bytes,
      pageCount: parsed.pageCount,
      truncatedPages: parsed.truncatedPages,
      meaningfulChars: parsed.meaningfulChars,
      chunks: [],
      outline: [],
      riskTagsSummary: [],
      turnDigest: '',
      truncatedChunks: false,
      selectedChunkCount: 0,
      userMessageZh: parsed.userMessageZh,
      userMessageEn: parsed.userMessageEn,
    };
  }

  const chunks = chunkContractPages(parsed.pages);
  const digest = buildContractTurnDigest(chunks, {
    format: parsed.format,
    displayName: parsed.displayName,
    pageCount: parsed.pageCount,
    truncatedPages: parsed.truncatedPages,
    digestMaxChars: input.digestMaxChars,
    maxSelectedChunks: input.maxSelectedChunks,
  });

  return {
    ok: true,
    status: 'ok',
    format: parsed.format,
    displayName: parsed.displayName,
    docHash: parsed.docHash,
    bytes: parsed.bytes,
    pageCount: parsed.pageCount,
    truncatedPages: parsed.truncatedPages,
    meaningfulChars: parsed.meaningfulChars,
    chunks,
    outline: digest.outline,
    riskTagsSummary: digest.riskTagsSummary,
    turnDigest: digest.turnDigest,
    truncatedChunks: digest.truncatedChunks,
    selectedChunkCount: digest.selectedChunkCount,
    userMessageZh: parsed.userMessageZh,
    userMessageEn: parsed.userMessageEn,
  };
}

/** Zero-allocation oversize contract refusal result for stat-first file guards. */
export function createOversizeContractResult(input: {
  filename?: string;
  bytes: number;
  maxBytes?: number;
  format?: DocumentFormat;
}): ParsedContractResult {
  const raw = createOversizeRawDocument(input);
  return {
    ok: false,
    status: 'too_large',
    format: raw.format,
    displayName: raw.displayName,
    docHash: raw.docHash,
    bytes: raw.bytes,
    pageCount: 0,
    truncatedPages: false,
    meaningfulChars: 0,
    chunks: [],
    outline: [],
    riskTagsSummary: [],
    turnDigest: '',
    truncatedChunks: false,
    selectedChunkCount: 0,
    userMessageZh: raw.userMessageZh,
    userMessageEn: raw.userMessageEn,
  };
}

export {
  buildContractTurnDigest,
  chunkContractPages,
  DEFAULT_DIGEST_MAX_CHARS,
  detectContractRiskTags,
  DOCUMENT_FENCE_CLOSE,
  DOCUMENT_FENCE_OPEN,
  type ContractChunk,
  type ContractRiskTag,
} from './contract-chunker.js';
export {
  countMeaningfulChars,
  createOversizeRawDocument,
  DEFAULT_DOC_PARSE_TIMEOUT_MS,
  DEFAULT_MAX_DOC_BYTES,
  DEFAULT_MAX_PDF_PAGES,
  detectDocumentFormat,
  inspectDocxZipBounds,
  isLikelyScannedPdf,
  MAX_DOCX_UNCOMPRESSED_BYTES,
  MAX_EXTRACTED_CHARS,
  parseDocumentBuffer,
  sanitizeDisplayFilename,
  type DocumentFormat,
  type DocumentParseStatus,
  type ParsedRawDocument,
  type RawDocumentPage,
} from './document-parser.js';
