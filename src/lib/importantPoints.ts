import type { AnalyzedSegment, LectureMeta, SectionMode } from '../types/lecture';

export type ExamInfoCategory = 'schedule' | 'location' | 'format' | 'grades';

export interface ImportantPointItem {
  id: string;
  lectureId: string;
  lectureTitle: string;
  course: string;
  sectionMode: SectionMode;
  segIndex: number;
  slide: number;
  start: number;
  end: number;
  text: string;
  why?: string;
  userPinned?: boolean;
  low?: boolean;
  studied: boolean;
  examCategory: ExamInfoCategory | null;
  hasAudio: boolean;
}

export const EXAM_CATEGORY_LABELS: Record<ExamInfoCategory, string> = {
  schedule: 'الميعاد',
  location: 'المكان',
  format: 'النظام',
  grades: 'الدرجات',
};

export function normalizeArSearch(input: string): string {
  return String(input || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXAM_CONTEXT_RE =
  /(?:^|[^\p{L}])(?:ال)?(?:امتحان|اختبار|ميد\s*ترم|ميدترم|ميدتيرم|ميد|فاينال|فاينل|كويز|شفوي|عملي|تيرم|ترم|تقييم|اعمال\s+السنه|اسايمنت|تاسك|مشروع\s+التخرج|دور\s+تاني|تحريري|تطبيقي)(?:$|[^\p{L}])|\b(?:exam|exams|midterm|mid-term|final|finals|quiz|quizzes|oral|practical|assessment|assignment|deadline|coursework)\b/iu;

const NON_EXAM_DEGREE_RE =
  /(?:درجه|درجات)\s+(?:ال)?(?:حراره|حرارته|الوعي|التفاعل|التركيز|الرطوبه|الغليان|الانصهار|الصفر|حموضه|تاكسد|خطوره|شده|اصابه|حروق|التهابات|التخدير|اولي|تانيه|ثانيه|ثالثه|تالته|رابعه|كبيره|عاليه|منخفضه|قليله|بسيطه|شديده|مختلفه|معينه|نفس|مماثله)/giu;

const NON_EXAM_DEGREE_EN_RE =
  /\b(?:first|second|third|fourth|1st|2nd|3rd|4th|high|low|mild|moderate|severe|celsius|fahrenheit|temp|temperature|burn|block|degree\s+of\s+(?:freedom|ionization|dissociation|association|burn|block|severity|consciousness|confidence))\s+degree\b/gi;

const SCHEDULE_STRONG_RE =
  /(?:ميعاد|موعد|تاريخ|تاجل|اتاجل|هيتاجل|تقديم|تسليم|ديدلاين|الميعاد|الموعد|الجدول\s+الزماني|جدول\s+الامتحان|هيمتحن|هنمتحن|هيكون\s+(?:يوم|الاسبوع|الشهر|بتاريخ|الساعه)|هيتعمل\s+(?:يوم|الاسبوع|الشهر|بتاريخ)|الاسبوع\s+(?:اللي\s+بعد\s+الجاي|الجاي|القادم|السابع|التامن|الثامن|التاسع|العاشر|الحادي\s+عشر|الاخير|\d+)|يوم\s+(?:السبت|الحد|الاحد|الاتنين|الاثنين|التلات|الثلاثاء|الاربع|الاربعاء|الخميس|الجمعه)|(?:السبت|الاحد|الاتنين|الاثنين|التلات|الثلاثاء|الاربع|الاربعاء|الخميس|الجمعه)\s+(?:الجاي|القادم|\d+)|(?:يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر)\s*\d*|\d{1,2}\s*\/\s*\d{1,2})|\b(?:deadline|scheduled|postponed|rescheduled|next\s+week|week\s+after\s+next|due\s+date|exam\s+date|on\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/iu;

const LOCATION_STRONG_RE =
  /(?:(?:علي|على)\s+(?:ال)?منصه|(?:في|ب)\s*(?:ال)?(?:مدرج|قاعه|معمل|مبني|مبنى|كليه|كلية|معهد|لجنه|لجنة|بيت|دار|سكشن|جامعه|جامعة)|(?:مدرج|قاعه|معمل|مبني|مبنى|لجنه|لجان)\s*(?:رقم\s*)?[a-z0-9\u0660-\u0669]+|مكان\s+(?:ال)?(?:امتحان|اختبار|ميد|فاينال|فاينل|كويز|شفوي|عملي|لجنه)|من\s+البيت|عن\s+بعد|بالكليه|بالمعهد|اون\s*لاين|اونلاين|اوف\s*لاين|اوفلاين)|\b(?:on\s+(?:the\s+)?platform|in\s+(?:the\s+)?(?:hall|room|classroom|lab|building|campus|college|auditorium)|platform|venue|classroom|auditorium|lab|campus|online|offline|remotely|from\s+home)\b/iu;

const GRADES_STRONG_RE =
  /(?:بونص|بوناس|توزيع\s+الدرجات|اعمال\s+السنه|مجموع\s+الدرجات|الدرجه\s+النهائيه|عليها\s+\d+|عليه\s+\d+|عليهم\s+\d+|من\s+(?:10|15|20|25|30|40|50|60|70|75|80|90|100)\s*(?:درجه|درجات|نقطه|%)?|(?:درجه|درجات)\s+(?:ال)?(?:امتحان|ميد|فاينال|فاينل|كويز|شفوي|عملي|تقييم|اعمال)|(?:\d+|نص|نصف|ربع|درجتين|درجه|تلات|ثلاث|اربع|خمس|عشر|عشرين)\s*(?:درجه|درجات|marks?|points?|pts?))|\b(?:bonus|extra\s+credit|grading|grades?|total\s+marks?|out\s+of\s+(?:10|15|20|25|30|40|50|60|70|75|80|90|100)|score|weight(?:ing|ed)?|worth\s+\d+)\b/iu;

const FORMAT_STRONG_RE =
  /(?:نظام\s+(?:ال)?(?:امتحان|اختبار|ميد|فاينال|فاينل|كويز|اسئله|تقييم)|شكل\s+(?:ال)?(?:امتحان|الاسئله)|نوع\s+(?:ال)?(?:اسئله|امتحان)|(?:اسئله\s+)?اختيار\s*من\s*متعدد|اختياري|مقالي|صح\s*(?:و|او)\s*غلط|اكمل|توصيل|اوبن\s*بوك|كلوزد?\s*بوك|ورقي|الكتروني|بابل\s*شيت|عدد\s+الاسئله|مده\s+(?:ال)?(?:امتحان|ميد|فاينال|كويز|اختبار)|الامتحان\s+هيكون\s+(?:من|في|علي|على|عباره|جزء|جزئين)|(?:ميد|فاينال|فاينل|امتحان|كويز).{0,45}(?:دقيقه|دقائق|دقايق|ساعه|ساعتين|ساعات|\d+\s*سؤال))|\b(?:mcq|mcqs|multiple\s+choice|essay|true\s*(?:\/|or|and)\s*false|open\s+book|closed\s+book|bubble\s+sheet|written\s+exam|exam\s+format|number\s+of\s+questions|fill\s+in\s+the\s+blank|short\s+answer)\b/iu;

const WHY_SCHEDULE_RE =
  /(?:ميعاد|موعد|تاريخ)\s*(?:ال)?(?:امتحان|ميد|فاينال|فاينل|كويز|شفوي|عملي|تسليم)|تاجيل\s+الامتحان|جدول\s+الامتحان/iu;
const WHY_LOCATION_RE =
  /(?:مكان|موقع|قاعه|مدرج|لجنه|منصه)\s*(?:ال)?(?:امتحان|ميد|فاينال|فاينل|كويز|شفوي|عملي)/iu;
const WHY_GRADES_RE =
  /(?:درجات|درجه|بونص|توزيع\s+الدرجات|اعمال\s+السنه)\s*(?:ال)?(?:امتحان|ميد|فاينال|فاينل|كويز|شفوي|عملي)?/iu;
const WHY_FORMAT_RE =
  /(?:نظام|شكل|طريقه|مده|نوع\s+اسئله|عدد\s+اسئله)\s*(?:ال)?(?:امتحان|ميد|فاينال|فاينل|كويز|شفوي|عملي)/iu;

const EXAM_PCT_RE = /(?:\d+\s*%|نسبه\s+\d+|في\s+الميه|في\s+المئه)/iu;

/**
 * Deterministically classifies an already-saved important point into one of the
 * exam logistics categories ('schedule' | 'location' | 'format' | 'grades') or null (study content).
 * Uses zero model/AI calls.
 */
export function classifyExamInfo(text: string, why?: string): ExamInfoCategory | null {
  const normText = normalizeArSearch(text);
  const normWhy = normalizeArSearch(why || '');

  // Ignore pure study-content "why" tags (e.g. "سؤال امتحان محتمل" or "مهم للامتحان")
  if (normWhy) {
    if (WHY_LOCATION_RE.test(normWhy)) return 'location';
    if (WHY_GRADES_RE.test(normWhy) && !/محتمل|موضع\s+سؤال/.test(normWhy)) return 'grades';
    if (WHY_SCHEDULE_RE.test(normWhy)) return 'schedule';
    if (WHY_FORMAT_RE.test(normWhy)) return 'format';
  }

  const hasExamContext = EXAM_CONTEXT_RE.test(normText) || /(?:امتحان|ميد|فاينال|فاينل|كويز|شفوي|عملي)/.test(normWhy);
  if (!hasExamContext) {
    return null;
  }

  // Strip medical/scientific uses of "degree"/"درجة" before grade matching
  const scrubbedGrades = normText
    .replace(NON_EXAM_DEGREE_RE, ' ')
    .replace(NON_EXAM_DEGREE_EN_RE, ' ');

  const isGrades =
    GRADES_STRONG_RE.test(scrubbedGrades) ||
    (EXAM_PCT_RE.test(scrubbedGrades) && /(?:اعمال\s+السنه|درج|بونص|مجموع|تقييم|فاينال|فاينل|ميد|كويز|شفوي|عملي|score|grade|weight)/.test(scrubbedGrades));

  const isSchedule = SCHEDULE_STRONG_RE.test(normText);
  const isLocation = LOCATION_STRONG_RE.test(normText);
  const isFormat = FORMAT_STRONG_RE.test(normText);

  // Guard against generic "في الكلية/الجامعة/البيت" inside non-logistics sentences only when none of the other matches exist:
  // If multiple exam aspects are mentioned, pick the single clearest primary category
  // so every point appears ONCE and counts match 100%.
  if (isSchedule && !isLocation && !isGrades && !isFormat) return 'schedule';
  if (isLocation && !isSchedule && !isGrades && !isFormat) return 'location';
  if (isGrades && !isSchedule && !isLocation && !isFormat) return 'grades';
  if (isFormat && !isSchedule && !isLocation && !isGrades) return 'format';

  if (isSchedule && /(?:ميعاد|موعد|تاريخ|تاجل|اتاجل|هيكون\s+يوم|الاسبوع\s+(?:اللي\s+بعد\s+الجاي|الجاي|القادم)|deadline)/.test(normText)) {
    return 'schedule';
  }
  if (isLocation && /(?:منصه|مدرج|قاعه|معمل|مبني|لجنه|مكان|اون\s*لاين|اونلاين|عن\s+بعد|platform|hall|room|classroom|lab|venue|online)/.test(normText)) {
    return 'location';
  }
  if (isFormat && /(?:مقالي|اختيار\s*من\s*متعدد|اختياري|صح\s*(?:و|او)\s*غلط|اوبن\s*بوك|بابل\s*شيت|mcq|essay|open\s+book|closed\s+book|نظام|شكل)/.test(normText)) {
    return 'format';
  }
  if (isGrades && /(?:بونص|توزيع|درجه|درجات|من\s+(?:10|15|20|25|30|40|50|60|70|80|90|100)|bonus|marks?|grades?)/.test(scrubbedGrades)) {
    return 'grades';
  }
  if (isFormat) return 'format';
  if (isLocation) return 'location';
  if (isSchedule) return 'schedule';
  if (isGrades) return 'grades';
  return null;
}

/**
 * Merges saved transcript segments with Firestore overrides using the exact same rules
 * as LectureViewer.tsx (no AI calls).
 */
export function buildLectureImportantPoints(params: {
  lecture: LectureMeta;
  segments: AnalyzedSegment[];
  slideOverrides?: Record<string, number>;
  importantOverrides?: Record<string, number>;
  studiedOverrides?: Record<string, number>;
  maxSlides?: number;
}): { items: ImportantPointItem[]; totalImportantCount: number } {
  const {
    lecture,
    segments,
    slideOverrides = {},
    importantOverrides = {},
    studiedOverrides = {},
    maxSlides,
  } = params;

  const slideLimit = Math.max(1, maxSlides ?? lecture.slideCount ?? 600);
  const items: ImportantPointItem[] = [];
  const sectionMode: SectionMode = lecture.sectionMode === 'topics' ? 'topics' : 'slides';

  for (let i = 0; i < segments.length; i++) {
    const raw = segments[i];
    if (!raw || typeof raw.text !== 'string') continue;

    let slide = Number(raw.slide || 1);
    const slideOv = slideOverrides[String(i)];
    if (typeof slideOv === 'number' && slideOv >= 1 && slideOv <= slideLimit) {
      slide = slideOv;
    }

    let important = Boolean(raw.important);
    let userPinned = Boolean(raw.userPinned);
    let why = raw.why;

    const impFlag = importantOverrides[String(i)];
    if (impFlag === 1) {
      important = true;
      userPinned = true;
      why = why || 'حدّدتها بنفسك';
    } else if (impFlag === 2) {
      important = false;
      userPinned = false;
      why = undefined;
    }

    if (!important) continue;

    const studied = studiedOverrides[String(i)] === 1;
    const examCategory = classifyExamInfo(raw.text, why);

    items.push({
      id: `${lecture.id}:${i}`,
      lectureId: lecture.id,
      lectureTitle: lecture.title || 'محاضرة',
      course: lecture.course || 'عام',
      sectionMode,
      segIndex: i,
      slide: Math.max(1, Math.round(slide)),
      start: Math.max(0, Number(raw.start || 0)),
      end: Math.max(0, Number(raw.end || 0)),
      text: raw.text,
      ...(why ? { why } : {}),
      ...(userPinned ? { userPinned: true } : {}),
      ...(raw.low ? { low: true } : {}),
      studied,
      examCategory,
      hasAudio: Boolean(lecture.hasAudio || lecture.hasAudioFile || lecture.driveAudioFileId),
    });
  }

  items.sort((a, b) => a.slide - b.slide || a.start - b.start || a.segIndex - b.segIndex);

  return {
    items,
    totalImportantCount: items.length,
  };
}

export function matchesImportantSearch(item: ImportantPointItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const hay = normalizeArSearch(
    `${item.text} ${item.lectureTitle} ${item.course} ${item.why || ''} سلايد ${item.slide} موضوع ${item.slide} slide ${item.slide} ${item.examCategory ? EXAM_CATEGORY_LABELS[item.examCategory] : ''}`
  );
  const tokens = normalizedQuery.split(' ').filter(Boolean);
  return tokens.every((tok) => hay.includes(tok));
}
