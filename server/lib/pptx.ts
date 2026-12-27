import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import CFB from 'cfb';
import { XMLParser } from 'fast-xml-parser';
import JSZip from 'jszip';
import type {
  PptSlideAsset,
  SlideEmbeddedMedia,
  SlideExternalLink,
  SlidesSourceType,
} from '../../src/types/lecture.ts';
import { getFfmpegPath, getFfprobePath } from './mediaBin.ts';

const MAX_ZIP_ENTRIES = 2500;
const MAX_XML_BYTES = 10 * 1024 * 1024; // 10 MB per XML entry
const MAX_TOTAL_MEDIA_BYTES = 750 * 1024 * 1024; // 750 MB extracted media cap

const IMAGE_EXTS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

const VIDEO_EXTS: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.wmv': 'video/x-ms-wmv',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
};

const AUDIO_EXTS: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wma': 'audio/x-ms-wma',
  '.flac': 'audio/flac',
};

const BROWSER_NATIVE_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm']);
const BROWSER_NATIVE_AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.opus']);

export const OPENXML_PPT_EXTS = new Set([
  '.pptx',
  '.ppsx',
  '.potx',
  '.pptm',
  '.ppsm',
  '.potm',
  '.sldx',
  '.sldm',
]);
export const LEGACY_PPT_EXTS = new Set(['.ppt', '.pps', '.pot']);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  processEntities: false, // Disable XML entity expansion (XXE safety)
  parseTagValue: false,
  trimValues: false,
});

function runCmd(cmd: string, args: string[], timeoutMs = 180000): Promise<void> {
  return new Promise((resolve, reject) => {
    const resolved = cmd === 'ffmpeg' ? getFfmpegPath() : cmd === 'ffprobe' ? getFfprobePath() : cmd;
    const proc = spawn(resolved, args, { shell: false });
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    proc.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}: ${err.slice(-300)}`));
    });
  });
}

// Render exact PowerPoint slides into JPEG images (sld_001.jpg, sld_002.jpg, ...) via LibreOffice + pdftoppm.
// Non-fatal: returns [] if LibreOffice/pdftoppm are unavailable or conversion fails.
export async function renderPresentationSlides(
  filePath: string,
  outMediaDir: string,
  expectedCount?: number
): Promise<string[]> {
  const os = await import('node:os');
  const crypto = await import('node:crypto');
  const tmpBase = path.join(os.tmpdir(), `ppt_render_${crypto.randomBytes(6).toString('hex')}`);
  const profileDir = path.join(tmpBase, 'lo_profile');
  const pdfOutDir = path.join(tmpBase, 'pdf');
  const imgOutDir = path.join(tmpBase, 'img');

  try {
    await fsp.mkdir(profileDir, { recursive: true });
    await fsp.mkdir(pdfOutDir, { recursive: true });
    await fsp.mkdir(imgOutDir, { recursive: true });
    await fsp.mkdir(outMediaDir, { recursive: true });

    await runCmd(
      'soffice',
      [
        '--headless',
        `-env:UserInstallation=file://${profileDir}`,
        '--convert-to',
        'pdf',
        '--outdir',
        pdfOutDir,
        filePath,
      ],
      180000
    );

    const pdfCandidates = (await fsp.readdir(pdfOutDir)).filter((f) =>
      f.toLowerCase().endsWith('.pdf')
    );
    if (!pdfCandidates.length) return [];
    const pdfPath = path.join(pdfOutDir, pdfCandidates[0]);

    const imgPrefix = path.join(imgOutDir, 'p');
    await runCmd(
      'pdftoppm',
      ['-jpeg', '-r', '130', '-jpegopt', 'quality=85', pdfPath, imgPrefix],
      180000
    );

    const generated = (await fsp.readdir(imgOutDir))
      .filter((f) => /^p-\d+\.jpg$/i.test(f))
      .sort((a, b) => {
        const na = Number(a.match(/p-(\d+)\.jpg/i)?.[1] || 0);
        const nb = Number(b.match(/p-(\d+)\.jpg/i)?.[1] || 0);
        return na - nb;
      });

    if (!generated.length) return [];

    const maxSlides = expectedCount ? Math.min(generated.length, expectedCount) : Math.min(generated.length, 600);
    const savedNames: string[] = [];
    const resolvedMediaDir = path.resolve(outMediaDir);

    for (let i = 0; i < maxSlides; i++) {
      const targetName = `sld_${String(i + 1).padStart(3, '0')}.jpg`;
      const dest = path.resolve(resolvedMediaDir, targetName);
      if (!dest.startsWith(resolvedMediaDir + path.sep)) continue;
      await fsp.copyFile(path.join(imgOutDir, generated[i]), dest);
      savedNames.push(targetName);
    }

    return savedNames;
  } catch (err) {
    console.warn('[pptx-render] skipped:', err instanceof Error ? err.message : String(err));
    return [];
  } finally {
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function isSafeZipPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return false;
  const normalized = path.posix.normalize(entryName.replace(/\\/g, '/'));
  if (normalized.startsWith('..') || normalized.includes('/../')) return false;
  return true;
}

function resolveRelTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/');
  if (cleaned.startsWith('/')) {
    return path.posix.normalize(cleaned.slice(1));
  }
  return path.posix.normalize(path.posix.join(baseDir, cleaned));
}

function collectParagraphsFromNode(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectParagraphsFromNode(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  // DrawingML paragraph (<a:p>)
  if ('p' in obj) {
    for (const p of asArray(obj.p)) {
      const parts: string[] = [];
      collectRunsText(p, parts);
      const line = parts.join('').replace(/\s+/g, ' ').trim();
      if (line) out.push(line);
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'p' || k.startsWith('@_')) continue;
    if (v && typeof v === 'object') {
      collectParagraphsFromNode(v, out);
    }
  }
}

function collectRunsText(node: unknown, parts: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectRunsText(item, parts);
    return;
  }
  const obj = node as Record<string, unknown>;
  if ('t' in obj && (typeof obj.t === 'string' || typeof obj.t === 'number')) {
    parts.push(String(obj.t));
  }
  if ('br' in obj) {
    parts.push(' ');
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 't' || k === 'br' || k.startsWith('@_')) continue;
    if (v && typeof v === 'object') {
      collectRunsText(v, parts);
    }
  }
}

function safeExternalUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function classifyExternalLinkLabel(url: string): string {
  const lower = url.toLowerCase();
  if (/youtube\.com|youtu\.be/.test(lower)) return 'فيديو YouTube مرفق';
  if (/vimeo\.com/.test(lower)) return 'فيديو Vimeo مرفق';
  if (/drive\.google\.com/.test(lower)) return 'ملف/فيديو Google Drive';
  if (/onedrive\.live\.com|sharepoint\.com/.test(lower)) return 'ملف/فيديو OneDrive';
  if (/\.(mp4|webm|mov|m4v)(\?|$)/.test(lower)) return 'رابط فيديو مباشر';
  return 'رابط خارجي من السلايد';
}

function isLikelyVideoLink(url: string): boolean {
  return /youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|loom\.com|drive\.google\.com|onedrive\.live\.com|sharepoint\.com|\.(mp4|webm|mov|m4v|mkv|avi|wmv)(\?|$)/i.test(
    url
  );
}

async function readZipTextSafe(zip: JSZip, entryPath: string): Promise<string | null> {
  if (!isSafeZipPath(entryPath)) return null;
  const file = zip.file(entryPath);
  if (!file) return null;
  const buf = await file.async('nodebuffer');
  if (buf.length > MAX_XML_BYTES) {
    throw new Error('حجم بيانات أحد السلايدات داخل الملف أكبر من الحد المسموح');
  }
  return buf.toString('utf8');
}

async function transcodeToMp4(inputPath: string, outputPath: string): Promise<boolean> {
  try {
    await runCmd('ffmpeg', [
      '-y',
      '-threads',
      '0',
      '-i',
      inputPath,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '26',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      outputPath,
    ]);
    return true;
  } catch {
    return false;
  }
}

async function transcodeToMp3(inputPath: string, outputPath: string): Promise<boolean> {
  try {
    await runCmd('ffmpeg', [
      '-y',
      '-threads',
      '0',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '22050',
      '-b:a',
      '48k',
      outputPath,
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function extractAudioTrackFromFile(
  inputPath: string,
  outputMp3Path: string
): Promise<boolean> {
  try {
    await runCmd('ffmpeg', [
      '-y',
      '-threads',
      '0',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-af',
      'highpass=f=70,lowpass=f=7800,dynaudnorm=f=180:g=13:m=8',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      outputMp3Path,
    ]);
    const st = await fsp.stat(outputMp3Path);
    return st.size > 1024;
  } catch {
    return false;
  }
}

export interface PptExtractionResult {
  sourceType: SlidesSourceType;
  slideTexts: string[];
  slideAssets: PptSlideAsset[];
  embeddedVideoCount: number;
  embeddedAudioCount: number;
  warnings: string[];
}

export async function extractOpenXmlPresentation(
  filePath: string,
  outMediaDir: string
): Promise<PptExtractionResult> {
  const buf = await fsp.readFile(filePath);
  const zip = await JSZip.loadAsync(buf, { checkCRC32: false });

  const allEntries = Object.keys(zip.files);
  if (allEntries.length > MAX_ZIP_ENTRIES) {
    throw new Error('ملف PowerPoint يحتوي على عدد ضخم من العناصر الداخلية غير المعتاد.');
  }
  for (const name of allEntries) {
    if (!isSafeZipPath(name)) {
      throw new Error('ملف PowerPoint يحتوي على مسار داخلي غير آمن.');
    }
  }

  // Determine exact slide order from ppt/presentation.xml + rels
  const orderedSlidePaths: string[] = [];
  const presXml = await readZipTextSafe(zip, 'ppt/presentation.xml');
  const presRelsXml = await readZipTextSafe(zip, 'ppt/_rels/presentation.xml.rels');

  if (presXml && presRelsXml) {
    const presDoc = xmlParser.parse(presXml) as Record<string, unknown>;
    const relsDoc = xmlParser.parse(presRelsXml) as Record<string, unknown>;
    const relsRoot = relsDoc.Relationships as { Relationship?: unknown } | undefined;
    const ridMap = new Map<string, string>();
    for (const rel of asArray(relsRoot?.Relationship)) {
      const r = rel as Record<string, string>;
      if (r['@_Id'] && r['@_Target']) {
        ridMap.set(r['@_Id'], resolveRelTarget('ppt', r['@_Target']));
      }
    }
    const presRoot = presDoc.presentation as { sldIdLst?: { sldId?: unknown } } | undefined;
    for (const sld of asArray(presRoot?.sldIdLst?.sldId)) {
      const s = sld as Record<string, string>;
      const rid = s['@_id'] || s['@_r:id'];
      const target = rid ? ridMap.get(rid) : undefined;
      if (target && zip.file(target)) {
        orderedSlidePaths.push(target);
      }
    }
  }

  // Fallback: sort slideN.xml numerically if presentation.xml lacked sldIdLst
  if (!orderedSlidePaths.length) {
    const slideFiles = allEntries
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml$/i)?.[1] || 0);
        const nb = Number(b.match(/slide(\d+)\.xml$/i)?.[1] || 0);
        return na - nb;
      });
    orderedSlidePaths.push(...slideFiles);
  }

  if (!orderedSlidePaths.length) {
    throw new Error('ملف PowerPoint فاضي أو مش فيه سلايدات قابلة للقراءة.');
  }
  if (orderedSlidePaths.length > 600) {
    throw new Error(`عدد السلايدات (${orderedSlidePaths.length}) أكبر من الحد المسموح (600 سلايد).`);
  }

  await fsp.mkdir(outMediaDir, { recursive: true });
  const resolvedMediaDir = path.resolve(outMediaDir);

  let totalMediaBytes = 0;
  let imgSeq = 0;
  let vidSeq = 0;
  let audSeq = 0;
  const savedMediaCache = new Map<string, SlideEmbeddedMedia>();
  const warnings: string[] = [];

  async function saveEmbeddedAsset(
    zipPath: string,
    kind: 'image' | 'video' | 'audio',
    ext: string
  ): Promise<SlideEmbeddedMedia | null> {
    if (savedMediaCache.has(zipPath)) return savedMediaCache.get(zipPath)!;
    const entry = zip.file(zipPath);
    if (!entry) return null;

    const rawBuf = await entry.async('nodebuffer');
    totalMediaBytes += rawBuf.length;
    if (totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
      if (!warnings.includes('بعض ملفات الميديا الكبيرة داخل العرض تم تخطيها لتجاوز الحد الأقصى.')) {
        warnings.push('بعض ملفات الميديا الكبيرة داخل العرض تم تخطيها لتجاوز الحد الأقصى.');
      }
      return null;
    }

    const prefix = kind === 'image' ? 'img' : kind === 'video' ? 'vid' : 'aud';
    const seq = kind === 'image' ? ++imgSeq : kind === 'video' ? ++vidSeq : ++audSeq;
    const seqStr = String(seq).padStart(3, '0');
    const origName = path.posix.basename(zipPath);

    let finalExt = ext;
    let finalMime =
      kind === 'image'
        ? IMAGE_EXTS[ext] || 'application/octet-stream'
        : kind === 'video'
        ? VIDEO_EXTS[ext] || 'video/mp4'
        : AUDIO_EXTS[ext] || 'audio/mpeg';
    let finalName = `${prefix}_${seqStr}${finalExt}`;
    const destPath = path.resolve(resolvedMediaDir, finalName);
    if (!destPath.startsWith(resolvedMediaDir + path.sep)) return null;

    await fsp.writeFile(destPath, rawBuf);

    // Transcode legacy/non-browser video or audio formats so they play everywhere (Safari, Chrome, mobile).
    if (kind === 'video' && !BROWSER_NATIVE_VIDEO_EXTS.has(ext)) {
      const mp4Name = `vid_${seqStr}.mp4`;
      const mp4Path = path.resolve(resolvedMediaDir, mp4Name);
      if (mp4Path.startsWith(resolvedMediaDir + path.sep)) {
        const ok = await transcodeToMp4(destPath, mp4Path);
        if (ok) {
          await fsp.rm(destPath, { force: true }).catch(() => {});
          finalExt = '.mp4';
          finalMime = 'video/mp4';
          finalName = mp4Name;
        }
      }
    } else if (kind === 'audio' && !BROWSER_NATIVE_AUDIO_EXTS.has(ext)) {
      const mp3Name = `aud_${seqStr}.mp3`;
      const mp3Path = path.resolve(resolvedMediaDir, mp3Name);
      if (mp3Path.startsWith(resolvedMediaDir + path.sep)) {
        const ok = await transcodeToMp3(destPath, mp3Path);
        if (ok) {
          await fsp.rm(destPath, { force: true }).catch(() => {});
          finalExt = '.mp3';
          finalMime = 'audio/mpeg';
          finalName = mp3Name;
        }
      }
    }

    const mediaObj: SlideEmbeddedMedia = {
      filename: finalName,
      kind,
      mimeType: finalMime,
      originalName: origName,
    };
    savedMediaCache.set(zipPath, mediaObj);
    return mediaObj;
  }

  const slideTexts: string[] = [];
  const slideAssets: PptSlideAsset[] = [];

  for (let i = 0; i < orderedSlidePaths.length; i++) {
    const slidePath = orderedSlidePaths[i];
    const slideNumber = i + 1;
    const slideXml = await readZipTextSafe(zip, slidePath);
    const paragraphs: string[] = [];

    if (slideXml) {
      const doc = xmlParser.parse(slideXml) as Record<string, unknown>;
      collectParagraphsFromNode(doc.sld, paragraphs);
    }

    const slideTitle = paragraphs[0]?.slice(0, 140) || undefined;
    const bodyText = paragraphs.join('\n').trim();

    let notesText = '';
    const media: SlideEmbeddedMedia[] = [];
    const seenMediaFiles = new Set<string>();
    const externalLinks: SlideExternalLink[] = [];
    const seenUrls = new Set<string>();

    const slideBaseDir = path.posix.dirname(slidePath);
    const slideFileName = path.posix.basename(slidePath);
    const relsPath = path.posix.join(slideBaseDir, '_rels', `${slideFileName}.rels`);
    const relsXml = await readZipTextSafe(zip, relsPath);

    if (relsXml) {
      const relsDoc = xmlParser.parse(relsXml) as Record<string, unknown>;
      const relsRoot = relsDoc.Relationships as { Relationship?: unknown } | undefined;

      for (const rel of asArray(relsRoot?.Relationship)) {
        const r = rel as Record<string, string>;
        const target = String(r['@_Target'] || '');
        const relType = String(r['@_Type'] || '').toLowerCase();
        const mode = String(r['@_TargetMode'] || '').toLowerCase();
        if (!target) continue;

        if (mode === 'external') {
          const safeUrl = safeExternalUrl(target);
          if (safeUrl && !seenUrls.has(safeUrl) && (relType.includes('video') || relType.includes('hyperlink'))) {
            if (relType.includes('video') || isLikelyVideoLink(safeUrl)) {
              seenUrls.add(safeUrl);
              externalLinks.push({
                url: safeUrl,
                label: classifyExternalLinkLabel(safeUrl),
              });
            }
          }
          continue;
        }

        const resolvedTarget = resolveRelTarget(slideBaseDir, target);
        if (!isSafeZipPath(resolvedTarget)) continue;

        // Speaker notes
        if (relType.includes('notesslide') && zip.file(resolvedTarget)) {
          const noteXml = await readZipTextSafe(zip, resolvedTarget);
          if (noteXml) {
            const noteDoc = xmlParser.parse(noteXml) as Record<string, unknown>;
            const noteParas: string[] = [];
            collectParagraphsFromNode(noteDoc.notes, noteParas);
            // Strip pure slide number footer note lines
            const cleanedNotes = noteParas.filter((ln) => ln.trim() && !/^\d{1,3}$/.test(ln.trim()));
            if (cleanedNotes.length) {
              notesText = cleanedNotes.join('\n').trim();
            }
          }
          continue;
        }

        // Embedded media (images, videos, audio)
        if (resolvedTarget.toLowerCase().startsWith('ppt/media/')) {
          const ext = path.posix.extname(resolvedTarget).toLowerCase();
          let kind: 'image' | 'video' | 'audio' | null = null;
          if (ext in VIDEO_EXTS) kind = 'video';
          else if (ext in AUDIO_EXTS) kind = 'audio';
          else if (ext in IMAGE_EXTS && ext !== '.svg') kind = 'image';
          // Skip SVG as raw embedded raster to prevent SVG script execution risk
          if (!kind) continue;
          const saved = await saveEmbeddedAsset(resolvedTarget, kind, ext);
          if (saved && !seenMediaFiles.has(saved.filename)) {
            seenMediaFiles.add(saved.filename);
            media.push(saved);
          }
        }
      }
    }

    const combinedText = [
      bodyText,
      notesText ? `[ملاحظات المحاضر]: ${notesText}` : '',
      externalLinks.length ? `[روابط فيديو مرفقة]: ${externalLinks.map((l) => l.url).join(' , ')}` : '',
    ]
      .filter(Boolean)
      .join('\n')
      .trim();

    slideTexts.push(combinedText);
    slideAssets.push({
      slide: slideNumber,
      ...(slideTitle ? { title: slideTitle } : {}),
      text: bodyText,
      ...(notesText ? { notes: notesText } : {}),
      media,
      externalLinks,
    });
  }

  return {
    sourceType: 'pptx',
    slideTexts,
    slideAssets,
    embeddedVideoCount: vidSeq,
    embeddedAudioCount: audSeq,
    warnings,
  };
}

// Legacy binary PowerPoint (.ppt / .pps / .pot) OLE2 record text extraction.
function parseLegacyPptRecords(buf: Buffer): string[] {
  const slides: string[][] = [];
  let current: string[] = [];

  const flushSlide = () => {
    const cleaned = current.map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 2);
    if (cleaned.length) {
      slides.push(cleaned);
    }
    current = [];
  };

  let offset = 0;
  const maxOffset = buf.length;

  // Walk PowerPoint binary record headers (8 bytes: ver/inst uint16, recType uint16, recLen uint32).
  while (offset + 8 <= maxOffset) {
    const verInst = buf.readUInt16LE(offset);
    const recVer = verInst & 0x0f;
    const recType = buf.readUInt16LE(offset + 2);
    const recLen = buf.readUInt32LE(offset + 4);
    offset += 8;

    if (recLen > maxOffset - offset) {
      break;
    }

    // Container records (recVer === 0x0F): recurse linearly into children
    if (recVer === 0x0f) {
      if (recType === 0x03ee /* RT_Slide */) {
        if (current.length) flushSlide();
      }
      // Continue walking child records right at current offset
      continue;
    }

    if (recType === 0x0fa0 /* RT_TextCharsAtom UTF-16LE */ && recLen >= 2) {
      const text = buf
        .subarray(offset, offset + recLen)
        .toString('utf16le')
        .replace(/[\r\x0b]+/g, '\n')
        .replace(/[\x00-\x08\x0c\x0e-\x1f]/g, '')
        .trim();
      if (text && !/^\*+$/.test(text)) current.push(text);
    } else if (recType === 0x0fa8 /* RT_TextBytesAtom Latin-1 */ && recLen >= 1) {
      const text = buf
        .subarray(offset, offset + recLen)
        .toString('latin1')
        .replace(/[\r\x0b]+/g, '\n')
        .replace(/[\x00-\x08\x0c\x0e-\x1f]/g, '')
        .trim();
      if (text && !/^\*+$/.test(text)) current.push(text);
    }

    offset += recLen;
  }

  flushSlide();
  return slides.map((lines) => [...new Set(lines)].join('\n'));
}

export async function extractLegacyPresentation(filePath: string): Promise<PptExtractionResult> {
  const buf = await fsp.readFile(filePath);
  const cfb = CFB.read(buf, { type: 'buffer' });
  const pptEntry = CFB.find(cfb, 'PowerPoint Document');
  if (!pptEntry || !pptEntry.content) {
    throw new Error('ما قدرتش أقرا ملف الـ PPT القديم — احفظه بصيغة PPTX أو PDF وجرب تاني.');
  }
  const streamBuf = Buffer.isBuffer(pptEntry.content)
    ? pptEntry.content
    : Buffer.from(pptEntry.content as Uint8Array);

  let rawSlides = parseLegacyPptRecords(streamBuf);

  // Filter out pure template placeholder slides like "Click to edit Master title style"
  rawSlides = rawSlides
    .map((s) =>
      s
        .split('\n')
        .filter(
          (ln) =>
            !/^click to edit master|^انقر لتحرير النمط الرئيسي|^\[?slide number\]?$/i.test(ln.trim())
        )
        .join('\n')
        .trim()
    )
    .filter((s) => s.length >= 3);

  if (!rawSlides.length) {
    throw new Error(
      'ملف الـ PPT القديم ده غالباً صور أو مشفر — افتحه في PowerPoint واحفظه كـ PPTX أو PDF عشان يستخرج كل المحتوى والفيديوهات.'
    );
  }

  const capped = rawSlides.slice(0, 600);
  const slideAssets: PptSlideAsset[] = capped.map((text, idx) => ({
    slide: idx + 1,
    title: text.split('\n')[0]?.slice(0, 140) || undefined,
    text,
    media: [],
    externalLinks: [],
  }));

  const warnings: string[] = [
    'الملف بصيغة PPT القديمة (97–2003): تم استخراج نصوص السلايدات بنجاح. لو فيه صور أو فيديوهات مدمجة عاوز تشغّلها هنا، احفظه كـ PPTX وارفعها تاني.',
  ];

  return {
    sourceType: 'ppt',
    slideTexts: capped,
    slideAssets,
    embeddedVideoCount: 0,
    embeddedAudioCount: 0,
    warnings,
  };
}

export async function extractPresentationFile(
  filePath: string,
  originalName: string,
  outMediaDir: string
): Promise<PptExtractionResult> {
  const ext = path.extname(originalName || filePath).toLowerCase();
  let result: PptExtractionResult;

  if (OPENXML_PPT_EXTS.has(ext)) {
    result = await extractOpenXmlPresentation(filePath, outMediaDir);
  } else if (LEGACY_PPT_EXTS.has(ext)) {
    result = await extractLegacyPresentation(filePath);
  } else {
    // Inspect magic bytes in case extension is missing/renamed
    const fh = await fsp.open(filePath, 'r');
    const head = Buffer.alloc(8);
    await fh.read(head, 0, 8, 0);
    await fh.close();
    if (head[0] === 0x50 && head[1] === 0x4b) {
      result = await extractOpenXmlPresentation(filePath, outMediaDir);
    } else if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) {
      result = await extractLegacyPresentation(filePath);
    } else {
      throw new Error(
        'صيغة ملف العرض غير مدعومة (ارفع PDF أو PowerPoint بصيغة PPTX/PPSX/POTX/PPTM/PPSM/POTM/PPT/PPS/POT).'
      );
    }
  }

  // Render exact visual slide images so students see the real slides side-by-side with the transcript.
  const rendered = await renderPresentationSlides(
    filePath,
    outMediaDir,
    result.slideAssets.length
  );
  if (rendered.length > 0) {
    for (let i = 0; i < result.slideAssets.length; i++) {
      if (rendered[i]) {
        result.slideAssets[i].renderedImage = rendered[i];
      }
    }
  }

  return result;
}

export function isPresentationMime(mimetype: string | undefined | null): boolean {
  const m = String(mimetype || '').trim().toLowerCase();
  return (
    m.startsWith('application/vnd.openxmlformats-officedocument.presentationml.') ||
    m.startsWith('application/vnd.ms-powerpoint') ||
    m === 'application/powerpoint' ||
    m === 'application/mspowerpoint' ||
    m === 'application/x-mspowerpoint'
  );
}

export async function detectPresentationMagic(filePath: string): Promise<'pptx' | 'ppt' | null> {
  try {
    const fh = await fsp.open(filePath, 'r');
    const head = Buffer.alloc(8);
    await fh.read(head, 0, 8, 0);
    await fh.close();
    // PDF starts with %PDF
    if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
      return null;
    }
    // OpenXML (ZIP) starts with PK
    if (head[0] === 0x50 && head[1] === 0x4b) {
      return 'pptx';
    }
    // Legacy OLE2 Compound Binary
    if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) {
      return 'ppt';
    }
    return null;
  } catch {
    return null;
  }
}

export function isPresentationFilename(name: string): boolean {
  const ext = path.extname(String(name || '').trim()).toLowerCase();
  return OPENXML_PPT_EXTS.has(ext) || LEGACY_PPT_EXTS.has(ext);
}

export function isMediaFilenameSafe(filename: string): boolean {
  return /^(?:img|vid|aud|sld|video_slide)_\d{3}\.[a-z0-9]{2,5}$/.test(filename);
}

export function mediaExists(dir: string, filename: string): boolean {
  if (!isMediaFilenameSafe(filename)) return false;
  const resolvedDir = path.resolve(dir);
  const target = path.resolve(resolvedDir, filename);
  return target.startsWith(resolvedDir + path.sep) && fs.existsSync(target);
}
