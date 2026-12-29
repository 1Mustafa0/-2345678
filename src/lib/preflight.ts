import { extractSlideTexts, formatBytes } from './pdf';
import type { SlidesSourceType } from '../types/lecture';

export const MAX_MEDIA_BYTES = 1500 * 1024 * 1024; // 1.5 GB
export const MAX_SLIDES_FILE_BYTES = 1000 * 1024 * 1024; // 1 GB (supports embedded videos inside PPTX)
export const MAX_SLIDES = 600;
export const CHUNK_SECONDS = 300; // 5 minutes per chunk (4.5 min for lectures > 40 min) for higher accuracy

const OPENXML_PPT_RE = /\.(pptx|ppsx|potx|pptm|ppsm|potm|sldx|sldm)$/i;
const LEGACY_PPT_RE = /\.(ppt|pps|pot)$/i;

export function isPowerPointMime(type: string): boolean {
  const m = (type || '').trim().toLowerCase();
  return (
    m.startsWith('application/vnd.openxmlformats-officedocument.presentationml.') ||
    m.startsWith('application/vnd.ms-powerpoint') ||
    m === 'application/powerpoint' ||
    m === 'application/mspowerpoint' ||
    m === 'application/x-mspowerpoint'
  );
}

export function detectSlidesSourceType(file: File): SlidesSourceType | null {
  const lower = file.name.trim().toLowerCase();
  const mime = (file.type || '').trim().toLowerCase();
  if (
    OPENXML_PPT_RE.test(lower) ||
    mime.startsWith('application/vnd.openxmlformats-officedocument.presentationml.')
  ) {
    return 'pptx';
  }
  if (
    LEGACY_PPT_RE.test(lower) ||
    mime.startsWith('application/vnd.ms-powerpoint') ||
    mime === 'application/powerpoint' ||
    mime === 'application/mspowerpoint' ||
    mime === 'application/x-mspowerpoint'
  ) {
    return 'ppt';
  }
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) {
    return 'pdf';
  }
  return null;
}

export function isSupportedSlidesFile(file: File): boolean {
  return detectSlidesSourceType(file) !== null;
}

export interface MediaInspection {
  size: number;
  durationSec: number | null;
  chunks: number | null;
  estimatedMinutes: number | null;
  estimatedMinutesMin: number | null;
  estimatedMinutesMax: number | null;
  estimatedLabel: string | null;
  tooLarge: boolean;
  isLong: boolean;
  warnings: string[];
  error?: string;
}

export function formatMinuteRange(minMinutes: number, maxMinutes: number): string {
  const lo = Math.max(1, Math.round(minMinutes));
  const hi = Math.max(lo, Math.round(maxMinutes));
  if (lo === hi) return `~${lo} د`;
  return `~${lo}–${hi} د`;
}

export function estimateProcessingRange(params: {
  mediaFile?: File | null;
  mediaDurationSec?: number | null;
  slideCount?: number;
  slidesSourceType?: SlidesSourceType | null;
  extractVideoSlides?: boolean;
}): { minMinutes: number; maxMinutes: number; label: string } | null {
  const { mediaFile, mediaDurationSec, slideCount = 0, slidesSourceType, extractVideoSlides } = params;
  const hasMedia = Boolean(mediaFile);
  const hasSlides = Boolean(slidesSourceType || slideCount > 0);
  if (!hasMedia && !hasSlides) return null;

  let loSec = 0;
  let hiSec = 0;

  if (hasMedia && mediaFile) {
    const mime = (mediaFile.type || '').trim().toLowerCase();
    const isVideo =
      !mime.startsWith('audio/') &&
      (mime.startsWith('video/') ||
        /\.(mp4|m4v|mkv|mov|webm|avi|wmv|flv|ts|mpg|mpeg|ogv|3gp)$/i.test(mediaFile.name));
    const dur =
      typeof mediaDurationSec === 'number' && Number.isFinite(mediaDurationSec) && mediaDurationSec > 0
        ? mediaDurationSec
        : Math.max(120, Math.round((mediaFile.size / (1024 * 1024)) * (isVideo ? 18 : 60)));

    // 1. Audio/video normalization & conversion (ffmpeg)
    loSec += isVideo ? Math.max(15, dur * 0.08) : Math.max(8, dur * 0.04);
    hiSec += isVideo ? Math.max(35, dur * 0.16) : Math.max(20, dur * 0.08);

    // 2. Optional video slide frame detection + OCR
    if (isVideo && extractVideoSlides && !hasSlides) {
      loSec += Math.max(25, dur * 0.05);
      hiSec += Math.max(70, dur * 0.12);
    }

    // 3. Parallel chunk transcription (2 concurrent workers, realistic API latency + retries)
    const targetChunkSec = dur > 4500 ? 240 : dur > 1500 ? 270 : CHUNK_SECONDS;
    const chunks = Math.max(1, Math.ceil(dur / targetChunkSec));
    const waves = Math.ceil(chunks / 2);
    loSec += waves * 24;
    hiSec += waves * 48;

    // 4. Alignment + terminology correction
    loSec += Math.max(14, chunks * 8);
    hiSec += Math.max(32, chunks * 18);
  }

  // 5. Slide parsing / embedded media + structured summaries + overview
  if (slidesSourceType === 'pptx' || slidesSourceType === 'ppt') {
    loSec += 18;
    hiSec += 55;
  }
  const effectiveSlides = slideCount > 0 ? slideCount : hasMedia ? 12 : 0;
  const summaryBatches = Math.max(1, Math.ceil(effectiveSlides / 10));
  loSec += summaryBatches * 14 + 12;
  hiSec += summaryBatches * 28 + 26;

  const minMinutes = Math.max(1, Math.floor(loSec / 60));
  const maxMinutes = Math.max(minMinutes, Math.ceil(hiSec / 60));
  return {
    minMinutes,
    maxMinutes,
    label: formatMinuteRange(minMinutes, maxMinutes),
  };
}

export interface PdfInspection {
  sourceType: SlidesSourceType;
  fileSize: number;
  slideCount: number;
  textSlides: number;
  textCoveragePct: number;
  tooManySlides: boolean;
  mostlyImages: boolean;
  texts: string[];
  warnings: string[];
  error?: string;
}

export async function probeMediaDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio');
    el.preload = 'metadata';

    let settled = false;
    const finish = (val: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      el.removeAttribute('src');
      el.load();
      URL.revokeObjectURL(url);
      resolve(val);
    };

    const timeout = window.setTimeout(() => finish(null), 5000);
    el.onloadedmetadata = () => {
      finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
    };
    el.onerror = () => finish(null);
    el.src = url;
  });
}

export async function inspectMediaFile(file: File): Promise<MediaInspection> {
  const warnings: string[] = [];
  const tooLarge = file.size > MAX_MEDIA_BYTES;
  if (tooLarge) {
    return {
      size: file.size,
      durationSec: null,
      chunks: null,
      estimatedMinutes: null,
      estimatedMinutesMin: null,
      estimatedMinutesMax: null,
      estimatedLabel: null,
      tooLarge: true,
      isLong: false,
      warnings,
      error: `حجم الملف (${formatBytes(file.size)}) أكبر من الحد الأقصى المسموح (${formatBytes(MAX_MEDIA_BYTES)}). ضغط الفيديو أو حوّله لصوت MP3 الأول.`,
    };
  }

  const durationSec = await probeMediaDuration(file);
  if (durationSec === null) {
    warnings.push('ما قدرتش أقرا مدة الملف من المتصفح، لكن السيرفر هيعالجه بـ ffmpeg عند الرفع.');
    return {
      size: file.size,
      durationSec: null,
      chunks: null,
      estimatedMinutes: null,
      estimatedMinutesMin: null,
      estimatedMinutesMax: null,
      estimatedLabel: null,
      tooLarge: false,
      isLong: false,
      warnings,
    };
  }

  const targetChunkSec = durationSec > 4500 ? 240 : durationSec > 1500 ? 270 : CHUNK_SECONDS;
  const chunks = Math.max(1, Math.ceil(durationSec / targetChunkSec));
  const est = estimateProcessingRange({ mediaFile: file, mediaDurationSec: durationSec });
  const estimatedMinutesMin = est?.minMinutes ?? 1;
  const estimatedMinutesMax = est?.maxMinutes ?? 2;
  const estimatedMinutes = Math.round((estimatedMinutesMin + estimatedMinutesMax) / 2);
  const estimatedLabel = est?.label ?? formatMinuteRange(estimatedMinutesMin, estimatedMinutesMax);
  const isLong = durationSec > 90 * 60;

  if (isLong) {
    warnings.push(
      'المحاضرة طويلة (أكثر من ساعة ونص) — السيرفر هيقسّمها تلقائياً لشرائح ذكية متداخلة (4 دقائق) مع حفظ كل جزء أول بأول لضمان عدم فقدان أي كلمة، لكنها قد تاخد وقتاً أطول وتستهلك حصة أكبر.'
    );
  }
  if (file.size > 400 * 1024 * 1024) {
    warnings.push(
      'حجم الملف كبير؛ لو رفعت صوت MP3 بدل الفيديو هيكون الرفع أسرع بكتير وبنفس الدقة.'
    );
  }

  return {
    size: file.size,
    durationSec,
    chunks,
    estimatedMinutes,
    estimatedMinutesMin,
    estimatedMinutesMax,
    estimatedLabel,
    tooLarge: false,
    isLong,
    warnings,
  };
}

export async function inspectPdfFile(file: File): Promise<PdfInspection> {
  const lower = file.name.trim().toLowerCase();
  const detectedType = detectSlidesSourceType(file) || 'pdf';

  if (file.size > MAX_SLIDES_FILE_BYTES) {
    return {
      sourceType: detectedType,
      fileSize: file.size,
      slideCount: 0,
      textSlides: 0,
      textCoveragePct: 0,
      tooManySlides: false,
      mostlyImages: false,
      texts: [],
      warnings: [],
      error: `حجم ملف الشرح (${formatBytes(file.size)}) أكبر من الحد الأقصى المسموح (${formatBytes(MAX_SLIDES_FILE_BYTES)}).`,
    };
  }

  // Modern OpenXML PowerPoint (.pptx, .ppsx, .potx, .pptm, .ppsm, .potm, .sldx, .sldm)
  if (detectedType === 'pptx') {
    const warnings: string[] = [
      'ملف PowerPoint مدعوم بالكامل: هيستخرج السلايدات، ملاحظات المحاضر، الصور، وأي فيديو أو صوت مدمج جواه ويشغّله ويفرّغ صوته تلقائياً.',
    ];
    if (/\.(pptm|ppsm|potm|sldm)$/i.test(lower)) {
      warnings.push('الملف يحتوي على ماكرو: بيتم قراءة المحتوى والميديا فقط بأمان بدون تشغيل أي أكواد.');
    }
    return {
      sourceType: 'pptx',
      fileSize: file.size,
      slideCount: 0,
      textSlides: 0,
      textCoveragePct: 100,
      tooManySlides: false,
      mostlyImages: false,
      texts: [],
      warnings,
    };
  }

  // Legacy binary PowerPoint (.ppt, .pps, .pot)
  if (detectedType === 'ppt') {
    return {
      sourceType: 'ppt',
      fileSize: file.size,
      slideCount: 0,
      textSlides: 0,
      textCoveragePct: 100,
      tooManySlides: false,
      mostlyImages: false,
      texts: [],
      warnings: [
        'ملف PowerPoint قديم (PPT 97–2003): هيتم استخراج نصوص السلايدات مباشرة. لو جواه فيديوهات مدمجة عاوز تشغّلها جوه الصفحة احفظه بصيغة PPTX الأول.',
      ],
    };
  }

  let texts: string[];
  try {
    texts = await extractSlideTexts(file);
  } catch {
    return {
      sourceType: 'pdf',
      fileSize: file.size,
      slideCount: 0,
      textSlides: 0,
      textCoveragePct: 0,
      tooManySlides: false,
      mostlyImages: false,
      texts: [],
      warnings: [],
      error: 'ما قدرتش أقرا ملف الـ PDF، اتأكد إنه ملف سليم ومش مقفول بكلمة سر.',
    };
  }

  if (!texts.length) {
    return {
      sourceType: 'pdf',
      fileSize: file.size,
      slideCount: 0,
      textSlides: 0,
      textCoveragePct: 0,
      tooManySlides: false,
      mostlyImages: false,
      texts: [],
      warnings: [],
      error: 'ملف الـ PDF فاضي ومفيهوش صفحات.',
    };
  }

  const tooManySlides = texts.length > MAX_SLIDES;
  if (tooManySlides) {
    return {
      sourceType: 'pdf',
      fileSize: file.size,
      slideCount: texts.length,
      textSlides: 0,
      textCoveragePct: 0,
      tooManySlides: true,
      mostlyImages: false,
      texts: [],
      warnings: [],
      error: `عدد السلايدات (${texts.length}) أكبر من الحد الأقصى المسموح (${MAX_SLIDES} سلايد). قسّم الملف الأول.`,
    };
  }

  const textSlides = texts.filter((t) => t.trim().length >= 12).length;
  const textCoveragePct = Math.round((textSlides / texts.length) * 100);
  const mostlyImages = textCoveragePct < 50;
  const warnings: string[] = [];

  if (mostlyImages) {
    warnings.push(
      `حوالي ${100 - textCoveragePct}% من السلايدات صور بدون نص مقروء — الربط هيشتغل، بس ملف PDF بنص قابل للنسخ بيدي دقة أعلى.`
    );
  }

  return {
    sourceType: 'pdf',
    fileSize: file.size,
    slideCount: texts.length,
    textSlides,
    textCoveragePct,
    tooManySlides: false,
    mostlyImages,
    texts,
    warnings,
  };
}

export function formatMinutesLabel(seconds: number): string {
  const totalMin = Math.round(seconds / 60);
  if (totalMin < 1) return `${Math.max(1, Math.round(seconds))} ثانية`;
  if (totalMin < 60) return `${totalMin} دقيقة`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} س ${m} د` : `${h} ساعة`;
}
