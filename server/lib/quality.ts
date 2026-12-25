import type {
  AnalyzedSegment,
  ExtractionQuality,
  SlideSummary,
} from '../../src/types/lecture.ts';

function formatMmSs(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function countWords(text: string): number {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function distinctEnglishTerms(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9\-]{2,}/g)) {
    const w = m[0].toLowerCase();
    if (w.length >= 3) out.add(w);
  }
  return out;
}

export interface QualityAuditInput {
  hasAudio: boolean;
  hasSlides: boolean;
  duration: number;
  slideTexts: string[];
  segments: AnalyzedSegment[];
  summaries: SlideSummary[];
  retriedChunks?: number;
}

export function computeExtractionQuality(input: QualityAuditInput): ExtractionQuality {
  const {
    hasAudio,
    hasSlides,
    duration,
    slideTexts,
    segments,
    summaries,
    retriedChunks = 0,
  } = input;

  const notes: string[] = [];
  let score = 100;

  // 1. Transcript volume & rate (for audio lectures)
  const wordsCount = segments.reduce((sum, s) => sum + countWords(s.text), 0);
  const effectiveDurSec =
    duration > 0
      ? duration
      : segments.length > 0
      ? Math.max(1, segments[segments.length - 1].end)
      : 0;
  const wordsPerMin =
    hasAudio && effectiveDurSec >= 30
      ? Math.round((wordsCount / effectiveDurSec) * 60)
      : 0;

  if (hasAudio) {
    if (!segments.length || wordsCount === 0) {
      score -= 60;
      notes.push('ما ظهرش كلام مفرّغ في التسجيل.');
    } else if (effectiveDurSec >= 120 && wordsPerMin < 25) {
      score -= 40;
      notes.push(`كثافة الكلام ضعيفة جداً (${wordsPerMin} كلمة/دقيقة) — احتمال كبير وجود أجزاء ناقصة في التفريغ.`);
    } else if (effectiveDurSec >= 120 && wordsPerMin < 45) {
      score -= 22;
      notes.push(`كثافة الكلام منخفضة (${wordsPerMin} كلمة/دقيقة) — ممكن يكون في أجزاء صوتها بعيد أو سكتات طويلة.`);
    } else if (effectiveDurSec >= 120 && wordsPerMin < 65) {
      score -= 8;
      notes.push(`معدل التفريغ متوسط (${wordsPerMin} كلمة/دقيقة)؛ لو الدكتور بيتكلم سريع يُفضّل مراجعة الأجزاء المهمة.`);
    } else if (wordsPerMin >= 65) {
      notes.push(`كثافة تفريغ ممتازة (${wordsPerMin} كلمة/دقيقة).`);
    }

    // Check low-clarity ratio
    const lowCount = segments.filter((s) => s.low).length;
    if (segments.length >= 10 && lowCount / segments.length > 0.2) {
      const pct = Math.round((lowCount / segments.length) * 100);
      score -= Math.min(18, Math.round(pct * 0.45));
      notes.push(`حوالي ${pct}% من الجمل وُسمت بصوت غير واضح.`);
    }
  }

  // 2. Suspicious silent gaps (> 95s with no segment and no long recorded pause)
  let suspiciousGaps = 0;
  const firstGapSample: string[] = [];
  if (hasAudio && segments.length >= 2) {
    for (let i = 1; i < segments.length; i++) {
      const gap = segments[i].start - segments[i - 1].end;
      const recordedPause = segments[i].pauseBefore ?? 0;
      if (gap > 95 && recordedPause < gap * 0.65) {
        suspiciousGaps++;
        if (firstGapSample.length < 2) {
          firstGapSample.push(`${formatMmSs(segments[i - 1].end)}–${formatMmSs(segments[i].start)}`);
        }
      }
    }
    if (suspiciousGaps > 0) {
      score -= Math.min(20, suspiciousGaps * 8);
      notes.push(
        `يوجد ${suspiciousGaps} فجوة زمنية بدون كلام (${firstGapSample.join('، ')}) — راجع التسجيل في الوقت ده.`
      );
    }
  }

  // 3. Summary coverage across substantial slides/topics
  const summarySet = new Set(
    summaries.filter((s) => Array.isArray(s.bullets) && s.bullets.length > 0).map((s) => s.slide)
  );
  const segBySlide = new Map<number, number>();
  for (const seg of segments) {
    segBySlide.set(seg.slide, (segBySlide.get(seg.slide) || 0) + seg.text.length);
  }
  const totalUnitCount = Math.max(slideTexts.length, summarySet.size, segBySlide.size);
  let substantialUnits = 0;
  let coveredSubstantial = 0;
  for (let i = 0; i < totalUnitCount; i++) {
    const slideNum = i + 1;
    const txtLen = String(slideTexts[i] || '').trim().length;
    const speechLen = segBySlide.get(slideNum) || 0;
    if (txtLen >= 25 || speechLen >= 80) {
      substantialUnits++;
      if (summarySet.has(slideNum)) coveredSubstantial++;
    }
  }
  const summaryCoveragePct =
    substantialUnits > 0
      ? Math.round((coveredSubstantial / substantialUnits) * 100)
      : summarySet.size > 0
      ? 100
      : 0;

  if (substantialUnits >= 2) {
    if (summaryCoveragePct < 60) {
      score -= 18;
      notes.push(`تغطية الملخص المنظم ${summaryCoveragePct}% فقط — تقدر تضغط توليد/تحديث الملخص.`);
    } else if (summaryCoveragePct < 88) {
      score -= 7;
      notes.push(`تغطية الملخص ${summaryCoveragePct}% من المحتوى الأساسي.`);
    } else {
      notes.push(`تغطية الملخص ممتازة (${summaryCoveragePct}%).`);
    }
  }

  // 4. Slide text readability & alignment stability
  let slidesWithTextPct = 100;
  if (hasSlides && slideTexts.length > 0) {
    const withText = slideTexts.filter((t) => String(t || '').trim().length >= 12).length;
    slidesWithTextPct = Math.round((withText / slideTexts.length) * 100);
    if (slidesWithTextPct < 45) {
      score -= 10;
      notes.push(
        `أغلب السلايدات (${100 - slidesWithTextPct}%) صور بدون نص مقروء، فربط الكلام بيعتمد على الترتيب المنطقي.`
      );
    }
  }

  let jumpAnomalies = 0;
  if (hasSlides && hasAudio && segments.length >= 2 && slideTexts.length >= 12) {
    for (let i = 1; i < segments.length; i++) {
      const diff = segments[i].slide - segments[i - 1].slide;
      if (diff <= -8 || (slideTexts.length >= 20 && diff >= 12)) {
        jumpAnomalies++;
      }
    }
    if (jumpAnomalies > 0) {
      score -= Math.min(18, jumpAnomalies * 6);
      notes.push(
        `رُصدت ${jumpAnomalies} قفزة كبيرة بين السلايدات — يمكنك تجربة "إعادة ربط السلايدات" أو "تعديل الربط" يدوياً.`
      );
    }
  }

  // 5. Bilingual English technical terms preserved in transcript
  let englishTermsPreserved = 0;
  if (hasAudio && segments.length > 0) {
    const transcriptTerms = distinctEnglishTerms(segments.map((s) => s.text).join(' '));
    if (hasSlides && slideTexts.length > 0) {
      const slideTerms = distinctEnglishTerms(slideTexts.join(' '));
      let matched = 0;
      for (const term of slideTerms) {
        if (transcriptTerms.has(term)) matched++;
      }
      englishTermsPreserved = matched > 0 ? matched : transcriptTerms.size;
    } else {
      englishTermsPreserved = transcriptTerms.size;
    }
  }

  // 6. Auto-healing transparency
  if (retriedChunks > 0) {
    notes.push(`تمت إعادة معالجة ${retriedChunks} جزء تلقائياً لضمان اكتمال التفريغ.`);
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const grade: ExtractionQuality['grade'] =
    finalScore >= 85
      ? 'excellent'
      : finalScore >= 70
      ? 'good'
      : finalScore >= 52
      ? 'fair'
      : 'review';

  return {
    score: finalScore,
    grade,
    wordsCount,
    wordsPerMin,
    summaryCoveragePct,
    slidesWithTextPct,
    englishTermsPreserved,
    suspiciousGaps,
    jumpAnomalies,
    retriedChunks,
    notes: notes.slice(0, 5),
  };
}
