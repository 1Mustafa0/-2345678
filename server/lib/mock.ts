import type {
  AnalyzedSegment,
  SectionMode,
  SlideSummary,
  TranscriptSegment,
} from '../../src/types/lecture.ts';

const SAMPLE = [
  'النهارده هنتكلم عن موضوع الـ database normalization',
  'طب يعني إيه normalization؟',
  'ببساطة إننا بنقلل التكرار في الداتا',
  'ده مهم جدًا ركزوا معايا هنا',
  'The first normal form requires atomic values in every column',
  'يعني ما ينفعش أحط أكتر من قيمة في خانة واحدة',
  'طيب نشوف مثال على الكلام ده',
  'لو عندنا جدول students وفيه عمود phones فيه أكتر من رقم',
  'ده هييجي في الامتحان بالتأكيد',
  'نيجي للـ second normal form',
  'Every non-key attribute must depend on the whole primary key',
  'ركزوا في النقطة دي لأنها بتتغلط فيها كتير',
  'طيب في أي أسئلة لحد دلوقتي؟',
  'تمام نكمل على النقطة اللي بعدها',
];

const MOCK_TOPIC_TITLES = [
  'مقدمة في Database Normalization',
  'الشكل المعياري الأول (1NF) وأمثلة عملية',
  'الشكل المعياري الثاني (2NF) وقواعد المفتاح الأساسي',
];

export function mockSegments(totalSec: number): TranscriptSegment[] {
  const n = Math.max(14, Math.min(240, Math.floor(totalSec / 5)));
  const step = Math.max(1, totalSec) / n;
  return Array.from({ length: n }, (_, i) => ({
    start: Number((i * step).toFixed(2)),
    end: Number(((i + 1) * step).toFixed(2)),
    text: SAMPLE[i % SAMPLE.length],
  }));
}

export function mockAnalyze(
  segs: TranscriptSegment[],
  slideTexts: string[]
): AnalyzedSegment[] {
  const n = Math.max(1, slideTexts.length);
  return segs.map((s, i) => {
    const important = /مهم|ركزوا|الامتحان/.test(s.text);
    const kind = /مثال|يعني إيه/.test(s.text)
      ? 'extra'
      : /أسئلة/.test(s.text)
      ? 'side'
      : undefined;
    return {
      ...s,
      slide: Math.min(n, Math.floor((i / segs.length) * n) + 1),
      important,
      ...(kind ? { kind } : {}),
      ...(important ? { why: 'قال إن النقطة دي مهمة (تجريبي)' } : {}),
    };
  });
}

export function mockAnalyzeAudioOnly(segs: TranscriptSegment[]): {
  segments: AnalyzedSegment[];
  topicTitles: string[];
} {
  const topicTitles = MOCK_TOPIC_TITLES;
  const segments = mockAnalyze(segs, topicTitles);
  return { segments, topicTitles };
}

export function mockSlideSummaries(
  segs: AnalyzedSegment[],
  slideCount: number,
  sectionMode: SectionMode = 'slides',
  titles?: string[]
): SlideSummary[] {
  const out: SlideSummary[] = [];
  const label = sectionMode === 'topics' ? 'محور' : 'سلايد';
  for (let slide = 1; slide <= slideCount; slide++) {
    const list = segs.filter((s) => s.slide === slide && s.kind !== 'side');
    if (segs.length > 0 && !list.length) continue;
    const imp = list.filter((s) => s.important);
    out.push({
      slide,
      title: titles?.[slide - 1] || `${label} ${slide}: أساسيات Database Normalization (تجريبي)`,
      takeaway:
        'فهم خطوات تقليل التكرار في قواعد البيانات يضمن سلامة البيانات وسهولة التعديل عليها.',
      bullets: [
        'الهدف الأساسي تقليل التكرار (redundancy) في قواعد البيانات عبر normalization.',
        'في الـ 1NF يجب أن تحتوي كل خانة على قيمة ذرية واحدة (atomic value).',
        ...imp.slice(0, 2).map((s) => `مهم للامتحان: ${s.text}`),
      ],
      keyTerms: ['Normalization', '1NF', 'Primary Key'],
      ...(imp.length ? { examTip: 'الدكتور أكّد إن شرط الـ atomic values والاعتماد الكامل على المفتاح الأساسي موضع سؤال امتحان.' } : {}),
    });
  }
  return out;
}

export function mockOverview(title: string, sectionMode: SectionMode = 'slides'): string {
  const unit = sectionMode === 'topics' ? 'محاور منظمة تلقائياً من التسجيل' : 'سلايدات منظمة ومربوطة بالشرح';
  return `تتناول «${title}» أساسيات تنظيم البيانات وتقليل التكرار في الجداول مع أمثلة عملية واضحة. تم تقسيم المحتوى إلى ${unit} مع إبراز النقاط المهمة للامتحان والمصطلحات المفتاحية (وضع تجريبي).`;
}

export function mockStudyKit(slideCount: number) {
  const s1 = 1;
  const s2 = Math.min(Math.max(1, slideCount), 2);
  return {
    quiz: [
      {
        question: 'إيه الهدف الأساسي من الـ database normalization؟',
        options: [
          'تقليل التكرار في الداتا ومنع التعارض',
          'زيادة حجم الجداول لأقصى درجة',
          'حذف الـ primary keys من الجداول',
          'تحويل كل الأعمدة لنصوص طويلة',
        ],
        correctIndex: 0,
        explanation: 'الـ normalization بتنظّم الجداول بحيث تقلل التكرار (redundancy) وتحافظ على سلامة البيانات.',
        slide: s1,
      },
      {
        question: 'إيه الشرط الأساسي للـ First Normal Form (1NF)؟',
        options: [
          'كل عمود يكون فيه قيمة ذرية واحدة (atomic value)',
          'يكون في الجدول عمود واحد بس',
          'الجدول ما يكونش فيه أرقام',
          'يكون كل صف مكرر مرتين',
        ],
        correctIndex: 0,
        explanation: 'الـ 1NF بتمنع وضع أكتر من قيمة داخل خانة واحدة.',
        slide: s2,
      },
    ],
    flashcards: [
      {
        front: 'ما هي الـ First Normal Form (1NF)؟',
        back: 'تتطلب أن تحتوي كل خانة على قيمة ذرية واحدة (atomic value) بدون قوائم داخل العمود.',
        slide: s1,
      },
      {
        front: 'ما هي قاعدة الـ Second Normal Form (2NF)؟',
        back: 'كل non-key attribute يجب أن يعتمد على كامل الـ primary key وليس جزءاً منه فقط.',
        slide: s2,
      },
    ],
    generatedAt: new Date().toISOString(),
  };
}
