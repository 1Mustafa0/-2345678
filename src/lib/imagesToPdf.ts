/**
 * Minimal pure-TypeScript PDF 1.4 builder that packs JPEG slide images into a
 * single lossless PDF (DCTDecode XObjects) with zero external dependencies.
 * Works directly in the browser so rendered PPTX/video slides can be uploaded
 * as one durable PDF to Google Drive and viewed anywhere via pdf.js.
 */

export interface JpegImageInput {
  bytes: Uint8Array;
  width: number;
  height: number;
}

const MAX_PAGE_SIDE_PT = 720;

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0x7f;
  }
  return out;
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

/**
 * Parse JPEG SOF markers to extract pixel dimensions when available in Node or browser.
 */
export function getJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isJpegBytes(bytes)) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = bytes[i + 1];
    // Standalone markers without length field
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (i + 3 >= bytes.length) break;
    const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
    if (segLen < 2 || i + 2 + segLen > bytes.length) break;
    // Start of Frame markers (baseline, progressive, etc.)
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      if (width > 0 && height > 0) return { width, height };
    }
    i += 2 + segLen;
  }
  return null;
}

function fitPageSizePt(width: number, height: number): { w: number; h: number } {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const scale = MAX_PAGE_SIDE_PT / Math.max(safeW, safeH);
  return {
    w: Number((safeW * scale).toFixed(2)),
    h: Number((safeH * scale).toFixed(2)),
  };
}

/**
 * Build raw PDF 1.4 bytes from an array of JPEG images (one image per page).
 */
export function buildPdfBytesFromJpegs(images: JpegImageInput[]): Uint8Array {
  if (images.length === 0) {
    throw new Error('لا توجد صور سلايدات لتحويلها إلى PDF.');
  }

  // Object numbering:
  // 1 = Catalog, 2 = Pages
  // For each page i (0-based):
  //   pageObj = 3 + i * 3
  //   contentObj = 4 + i * 3
  //   imageObj = 5 + i * 3
  const chunks: Uint8Array[] = [];
  let cursor = 0;
  const push = (chunk: Uint8Array) => {
    chunks.push(chunk);
    cursor += chunk.length;
  };
  const pushText = (text: string) => push(asciiBytes(text));

  const totalObjects = 2 + images.length * 3;
  const offsets: number[] = new Array(totalObjects + 1).fill(0);

  // Header + binary comment (marks file as binary for HTTP/transfer tools)
  pushText('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // 1: Catalog
  offsets[1] = cursor;
  pushText('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // 2: Pages
  const kids = images.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  offsets[2] = cursor;
  pushText(`2 0 obj\n<< /Type /Pages /Count ${images.length} /Kids [ ${kids} ] >>\nendobj\n`);

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const pageObj = 3 + i * 3;
    const contentObj = 4 + i * 3;
    const imageObj = 5 + i * 3;
    const { w, h } = fitPageSizePt(img.width, img.height);
    const imgName = `Im${i + 1}`;

    // Page object
    offsets[pageObj] = cursor;
    pushText(
      `${pageObj} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ` +
        `/Resources << /XObject << /${imgName} ${imageObj} 0 R >> >> ` +
        `/Contents ${contentObj} 0 R >>\nendobj\n`
    );

    // Content stream
    const stream = `q\n${w} 0 0 ${h} 0 0 cm\n/${imgName} Do\nQ\n`;
    const streamBytes = asciiBytes(stream);
    offsets[contentObj] = cursor;
    pushText(`${contentObj} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`);
    push(streamBytes);
    pushText('endstream\nendobj\n');

    // JPEG Image XObject (DCTDecode)
    offsets[imageObj] = cursor;
    pushText(
      `${imageObj} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode ` +
        `/Length ${img.bytes.length} >>\nstream\n`
    );
    push(img.bytes);
    pushText('\nendstream\nendobj\n');
  }

  // Cross-reference table
  const xrefOffset = cursor;
  pushText(`xref\n0 ${totalObjects + 1}\n`);
  pushText('0000000000 65535 f \n');
  for (let objNum = 1; objNum <= totalObjects; objNum++) {
    const offStr = String(offsets[objNum]).padStart(10, '0');
    pushText(`${offStr} 00000 n \n`);
  }

  pushText(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  return concatUint8Arrays(chunks);
}

/**
 * Browser helper: normalize any image Blob (JPEG stays untouched; PNG/WebP gets
 * re-encoded to JPEG via canvas) and extract pixel dimensions.
 */
async function blobToJpegInput(blob: Blob): Promise<JpegImageInput> {
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  if (isJpegBytes(rawBytes)) {
    const parsedDims = getJpegDimensions(rawBytes);
    if (parsedDims) {
      return { bytes: rawBytes, width: parsedDims.width, height: parsedDims.height };
    }
  }

  // Fallback decode via createImageBitmap / Image element
  let width = 0;
  let height = 0;
  let drawSource: CanvasImageSource | null = null;
  let bitmap: ImageBitmap | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
    } else {
      throw new Error('no ImageBitmap');
    }
  } catch {
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('تعذّر قراءة صورة السلايد.'));
        el.src = objUrl;
      });
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      drawSource = img;
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  try {
    if (isJpegBytes(rawBytes) && width > 0 && height > 0) {
      return { bytes: rawBytes, width, height };
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
    const ctx = canvas.getContext('2d');
    if (!ctx || !drawSource) {
      throw new Error('تعذّر تجهيز صورة السلايد للحفظ.');
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(drawSource, 0, 0, canvas.width, canvas.height);
    const jpegBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('فشل ضغط صورة السلايد.'))),
        'image/jpeg',
        0.88
      );
    });
    const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
    return { bytes, width: canvas.width, height: canvas.height };
  } finally {
    bitmap?.close?.();
  }
}

/**
 * Fetch an ordered list of slide image URLs and pack them into one PDF Blob.
 */
export async function packSlideImagesToPdf(
  urls: string[],
  onProgress?: (pct: number) => void
): Promise<Blob> {
  if (urls.length === 0) {
    throw new Error('لا توجد صور سلايدات لحفظها.');
  }

  const results: Array<JpegImageInput | null> = new Array(urls.length).fill(null);
  let completed = 0;
  const concurrency = Math.min(4, urls.length);
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= urls.length) break;
      const res = await fetch(urls[idx], { credentials: 'same-origin' });
      if (!res.ok) {
        throw new Error(`تعذّر تحميل صورة السلايد رقم ${idx + 1}.`);
      }
      const blob = await res.blob();
      if (!blob || blob.size === 0) {
        throw new Error(`صورة السلايد رقم ${idx + 1} فارغة.`);
      }
      results[idx] = await blobToJpegInput(blob);
      completed++;
      onProgress?.(Math.min(100, Math.round((completed / urls.length) * 100)));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const valid = results.filter((r): r is JpegImageInput => Boolean(r));
  if (valid.length === 0) {
    throw new Error('تعذّر قراءة صور السلايدات.');
  }
  const pdfBytes = buildPdfBytesFromJpegs(valid);
  // Copy into a standalone ArrayBuffer so Blob type is strictly BlobPart-compatible across TS lib versions.
  const copy = new Uint8Array(pdfBytes.length);
  copy.set(pdfBytes);
  return new Blob([copy.buffer], { type: 'application/pdf' });
}
