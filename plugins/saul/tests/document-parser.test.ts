import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  countMeaningfulChars,
  detectDocumentFormat,
  inspectDocxZipBounds,
  isLikelyScannedPdf,
  MAX_EXTRACTED_CHARS,
  parseDocumentBuffer,
  sanitizeDisplayFilename,
} from '../src/document-parser.js';

/** Build a minimal standards-compliant PDF 1.4 buffer with selectable ASCII text lines per page. */
function buildMinimalPdf(pageTexts: string[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const fontId = 3;

  // 1: Catalog, 2: Pages, 3: Helvetica Font
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(''); // placeholder for Pages object 2
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  let nextId = 4;
  for (const rawText of pageTexts) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageIds.push(pageId);

    const lines = rawText.split(/\r?\n/u).filter(Boolean);
    const commands: string[] = ['BT', '/F1 12 Tf', '50 750 Td'];
    for (let i = 0; i < lines.length; i += 1) {
      const escaped = lines[i]!.replace(/\\/gu, '\\\\').replace(/\(/gu, '\\(').replace(/\)/gu, '\\)');
      if (i > 0) commands.push('0 -16 Td');
      commands.push(`(${escaped}) Tj`);
    }
    commands.push('ET');
    const stream = lines.length > 0 ? `${commands.join('\n')}\n` : '';

    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`;

  const header = '%PDF-1.4\n';
  let body = header;
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'utf8');
}

/** Build a minimal uncompressed ZIP archive (STORE method) representing a valid `.docx` OOXML file. */
function buildMinimalDocx(paragraphs: string[]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  const escapeXml = (s: string) =>
    s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

  const docXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '<w:body>',
    ...paragraphs.map((p) => `<w:p><w:r><w:t>${escapeXml(p)}</w:t></w:r></w:p>`),
    '</w:body></w:document>',
  ].join('');

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '</Types>',
  ].join('');

  const relsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '</Relationships>',
  ].join('');

  const files: Array<{ name: string; data: Buffer }> = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
  ];

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, f.data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(f.data.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + f.data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test('parseDocumentBuffer extracts real text-layer PDF and real DOCX buffers accurately', async () => {
  const pdfBuf = buildMinimalPdf([
    'Article 1 Auto-Renewal\nThis annual subscription automatically renews unless cancelled 60 days prior by certified mail.',
    'Article 2 Liquidated Damages\nClient shall pay liquidated damages equal to 200% of total contract value for late payment.',
  ]);
  const pdfRes = await parseDocumentBuffer({
    buffer: pdfBuf,
    filename: 'C:\\Users\\secret\\client-lease.pdf',
    mimeType: 'application/pdf',
  });
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.status, 'ok');
  assert.equal(pdfRes.format, 'pdf');
  assert.equal(pdfRes.pageCount, 2);
  assert.equal(pdfRes.displayName, 'client-lease.pdf', 'local Windows path must be stripped to basename');
  assert.match(pdfRes.docHash, /^[0-9a-f]{12}$/u);
  assert.match(pdfRes.pages[0]?.text ?? '', /automatically renews/i);
  assert.match(pdfRes.pages[1]?.text ?? '', /200%/);

  const docxBuf = buildMinimalDocx([
    '第一条 自动续费条款',
    '本协议到期前60天如未以书面挂号信通知取消，将自动续约12个月且不予退费。',
    '第二条 违约责任',
    '乙方逾期支付超过3个工作日，需支付合同总额200%的违约金。',
  ]);
  const docxRes = await parseDocumentBuffer({
    buffer: docxBuf,
    filename: '/home/node/private/service-agreement.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(docxRes.ok, true);
  assert.equal(docxRes.status, 'ok');
  assert.equal(docxRes.format, 'docx');
  assert.equal(docxRes.displayName, 'service-agreement.docx');
  assert.match(docxRes.pages[0]?.text ?? '', /自动续约12个月/);
  assert.match(docxRes.pages[0]?.text ?? '', /200%的违约金/);
});

test('parseDocumentBuffer detects scanned PDF, legacy .doc, corrupted, empty, oversize, page truncation, and timeout', async () => {
  // 1. Scanned PDF (valid 2-page PDF with 0 selectable text)
  const scannedPdf = buildMinimalPdf(['', '']);
  const scannedRes = await parseDocumentBuffer({
    buffer: scannedPdf,
    filename: 'scanned-contract.pdf',
    mimeType: 'application/pdf',
  });
  assert.equal(scannedRes.ok, false);
  assert.equal(scannedRes.status, 'scanned_pdf');
  assert.equal(scannedRes.pageCount, 2);
  assert.match(scannedRes.userMessageZh, /扫描件/);
  assert.match(scannedRes.userMessageZh, /截图/);

  // 2. Legacy binary .doc (OLE2 magic bytes)
  const legacyDoc = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
  const legacyRes = await parseDocumentBuffer({ buffer: legacyDoc, filename: 'old.doc' });
  assert.equal(legacyRes.ok, false);
  assert.equal(legacyRes.status, 'unsupported_format');
  assert.match(legacyRes.userMessageZh, /\.docx/);

  // 3. Corrupted / spoofed PDF
  const fakePdf = Buffer.from('NOT A REAL PDF FILE CONTENT', 'utf8');
  const fakeRes = await parseDocumentBuffer({ buffer: fakePdf, filename: 'spoof.pdf', mimeType: 'application/pdf' });
  assert.equal(fakeRes.ok, false);
  assert.equal(fakeRes.status, 'corrupted');

  // 4. Empty DOCX (valid OOXML with whitespace only)
  const blankDocx = buildMinimalDocx(['   ', '']);
  const blankRes = await parseDocumentBuffer({ buffer: blankDocx, filename: 'blank.docx' });
  assert.equal(blankRes.ok, false);
  assert.equal(blankRes.status, 'empty');

  // 5. Oversize rejection
  const bigBuf = Buffer.alloc(300_000, 0x41);
  const bigRes = await parseDocumentBuffer({ buffer: bigBuf, filename: 'huge.pdf', maxBytes: 262_144 });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.status, 'too_large');

  // 6. Page truncation cap
  const multiPagePdf = buildMinimalPdf([
    'Article 1 Clause text on page one with enough meaningful characters to pass text density check.',
    'Article 2 Clause text on page two with enough meaningful characters to pass text density check.',
    'Article 3 Clause text on page three with enough meaningful characters to pass text density check.',
  ]);
  const capRes = await parseDocumentBuffer({ buffer: multiPagePdf, filename: 'multi.pdf', maxPages: 2 });
  assert.equal(capRes.ok, true);
  assert.equal(capRes.pageCount, 3);
  assert.equal(capRes.truncatedPages, true);
  assert.equal(capRes.pages.length, 2);

  // 7. Parse timeout graceful degradation
  const timeoutRes = await parseDocumentBuffer({
    buffer: multiPagePdf,
    filename: 'slow.pdf',
    timeoutMs: 1_000,
    _testDelayMs: 1_300,
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.status, 'timeout');

  // Helper sanity checks
  assert.equal(sanitizeDisplayFilename('..\\..\\etc\\passwd.pdf'), 'passwd.pdf');
  assert.equal(countMeaningfulChars('第一条 200%'), 6);
  assert.equal(isLikelyScannedPdf([{ pageNumber: 1, text: 'Page 1', meaningfulChars: 5 }]), true);
  assert.equal(detectDocumentFormat(legacyDoc, 'x.doc').legacyDoc, true);
});

/** Build a real minimal PDF 1.4 containing a Standard /Encrypt dictionary so PDF.js raises PasswordException. */
function buildEncryptedPdf(): Buffer {
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n',
    '4 0 obj\n<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /U <FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210FEDCBA9876543210> >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<0011223344556677> <0011223344556677>] >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'utf8');
}

/** Build a tiny synthetic ZIP claiming an excessive 50 MiB uncompressed entry in its Central Directory (ZIP bomb). */
function buildSyntheticZipBombHeader(claimedUncompressedBytes: number): Buffer {
  const nameBuf = Buffer.from('word/document.xml', 'utf8');
  const payload = Buffer.from('fake-compressed-data', 'utf8');
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(claimedUncompressedBytes, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + payload.length;
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(claimedUncompressedBytes, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, payload, central, eocd]);
}

test('parseDocumentBuffer handles encrypted PDF, watermarked scanned PDF, DOCX ZIP bomb pre-check, and 300k char truncation', async () => {
  // 1. Real encrypted PDF -> encrypted_pdf (not corrupted)
  const encRes = await parseDocumentBuffer({
    buffer: buildEncryptedPdf(),
    filename: 'locked-contract.pdf',
    mimeType: 'application/pdf',
  });
  assert.equal(encRes.ok, false);
  assert.equal(encRes.status, 'encrypted_pdf');
  assert.match(encRes.userMessageZh, /密码加密/);

  // 2. Multi-page scanned PDF containing only tiny page-number headers/watermarks
  const watermarkedScan = buildMinimalPdf(['Page 1', 'Page 2', 'Page 3', 'Page 4']);
  const scanRes = await parseDocumentBuffer({
    buffer: watermarkedScan,
    filename: 'watermarked-scan.pdf',
    mimeType: 'application/pdf',
  });
  assert.equal(scanRes.ok, false);
  assert.equal(scanRes.status, 'scanned_pdf');
  assert.equal(scanRes.pageCount, 4);

  // 3. Synthetic DOCX ZIP bomb blocked BEFORE mammoth decompression
  const bombBuf = buildSyntheticZipBombHeader(50 * 1024 * 1024);
  const bounds = await inspectDocxZipBounds(bombBuf);
  assert.equal(bounds.ok, false);
  if (!bounds.ok) assert.equal(bounds.status, 'too_large');
  const bombRes = await parseDocumentBuffer({
    buffer: bombBuf,
    filename: 'bomb.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(bombRes.ok, false);
  assert.equal(bombRes.status, 'too_large');

  // 4. Real DOCX exceeding 300,000 extracted chars is safely truncated with textTruncated=true
  const bigParagraphs = Array.from({ length: 320 }, (_, i) => `Clause ${i + 1}: ${'A'.repeat(1_000)}`);
  const bigDocx = buildMinimalDocx(bigParagraphs);
  const truncRes = await parseDocumentBuffer({
    buffer: bigDocx,
    filename: 'massive-320k.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(truncRes.ok, true);
  assert.equal(truncRes.textTruncated, true);
  assert.ok((truncRes.pages[0]?.text.length ?? 0) <= MAX_EXTRACTED_CHARS);
});

/** Build a real DEFLATE ZIP whose Central Directory & Local File Header LIE about uncompressedSize (spoofed ZIP bomb). */
function buildSpoofedHeaderZipBomb(actualBytes: number, claimedBytes = 64): Buffer {
  const nameBuf = Buffer.from('word/document.xml', 'utf8');
  const rawPayload = Buffer.alloc(actualBytes, 0x41);
  const compressed = deflateRawSync(rawPayload);

  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8); // DEFLATE
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(claimedBytes, 22); // SPOOFED tiny size!
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + compressed.length;
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10); // DEFLATE
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(claimedBytes, 24); // SPOOFED tiny size!
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, compressed, central, eocd]);
}

test('P1-4: inspectDocxZipBounds catches spoofed-header ZIP bombs via streaming inflateRaw byte limits', async () => {
  // Claims 64 bytes in Central Directory, actually inflates to 2 MiB (tiny ~2 KiB compressed)
  const spoofed2MiB = buildSpoofedHeaderZipBomb(2 * 1024 * 1024, 64);
  assert.ok(spoofed2MiB.length < 16 * 1024, 'compressed bomb should be tiny');

  // With 512 KiB limit -> streaming inflateRaw must abort and reject as too_large
  const resSmallCap = await inspectDocxZipBounds(spoofed2MiB, 512 * 1024, 512 * 1024);
  assert.equal(resSmallCap.ok, false);
  if (!resSmallCap.ok) assert.equal(resSmallCap.status, 'too_large');

  // Full-scale 18 MiB spoofed single-entry bomb exceeds default 16 MiB single-entry limit via parseDocumentBuffer
  const spoofed18MiB = buildSpoofedHeaderZipBomb(18 * 1024 * 1024, 128);
  assert.ok(spoofed18MiB.length < 64 * 1024);
  const parseRes = await parseDocumentBuffer({
    buffer: spoofed18MiB,
    filename: 'spoofed-bomb.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(parseRes.ok, false);
  assert.equal(parseRes.status, 'too_large');
});

test('P1-4: parseDocumentBuffer isolates CPU spin in worker_threads and terminates cleanly on timeout without blocking main thread', async () => {
  const samplePdf = buildMinimalPdf([
    'Article 1 CPU isolation verification text with enough meaningful characters to pass validation.',
  ]);
  let mainTicks = 0;
  const heartbeat = setInterval(() => {
    mainTicks += 1;
  }, 40);

  const startedAt = Date.now();
  try {
    const res = await parseDocumentBuffer({
      buffer: samplePdf,
      filename: 'cpu-spin.pdf',
      mimeType: 'application/pdf',
      timeoutMs: 1_000,
      _testBusySpinMs: 4_500,
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(res.ok, false);
    assert.equal(res.status, 'timeout');
    assert.ok(elapsedMs < 3_000, `worker.terminate() must kill spinning worker near 1s timeout, got ${elapsedMs}ms`);
    assert.ok(mainTicks >= 8, `main thread event loop must stay responsive while worker spins, got ${mainTicks} ticks`);
  } finally {
    clearInterval(heartbeat);
  }
});
