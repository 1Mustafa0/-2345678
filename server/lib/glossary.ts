const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'not', 'but',
  'have', 'has', 'had', 'can', 'will', 'would', 'should', 'could', 'may',
  'might', 'was', 'were', 'been', 'being', 'they', 'them', 'their', 'your',
  'our', 'its', 'his', 'her', 'into', 'over', 'under', 'also', 'than', 'then',
  'more', 'most', 'some', 'such', 'when', 'what', 'where', 'which', 'while',
  'who', 'whom', 'whose', 'used', 'using', 'use', 'uses', 'each', 'only',
  'very', 'just', 'like', 'about', 'after', 'before', 'between', 'through',
  'during', 'without', 'within', 'other', 'both', 'all', 'any', 'many', 'much',
  'one', 'two', 'three', 'first', 'second', 'third', 'next', 'last', 'new',
  'good', 'best', 'same', 'different', 'does', 'did', 'done', 'make', 'made',
  'get', 'give', 'given', 'show', 'shown', 'shows', 'need', 'needs', 'must',
  'slide', 'slides', 'lecture', 'page', 'pages', 'chapter', 'figure', 'table',
  'example', 'examples', 'note', 'notes', 'section', 'part', 'overview',
  'introduction', 'summary', 'conclusion', 'review', 'outline', 'agenda',
  'university', 'course', 'class', 'professor', 'student', 'students',
  'copyright', 'reserved', 'rights', 'www', 'http', 'https', 'com', 'org', 'edu',
]);

const AR_STOP = new Set([
  'هذا', 'هذه', 'ذلك', 'تلك', 'التي', 'الذي', 'اللي', 'على', 'إلى', 'في',
  'مع', 'بعد', 'قبل', 'عند', 'بين', 'غير', 'كل', 'بعض', 'كان', 'يكون',
  'ليس', 'لكن', 'لأن', 'كما', 'أيضا', 'هنا', 'هناك', 'حيث', 'أكثر', 'أقل',
  'سوف', 'يجب', 'يمكن', 'مثال', 'محاضرة', 'سلايد', 'صفحة', 'الفصل', 'القسم',
  'الشكل', 'الجدول', 'مقدمة', 'ملخص', 'مراجعة', 'دكتور', 'جامعة', 'كلية',
]);

export function extractTerms(slideTexts: string[], maxChars = 2400): string {
  const enCount = new Map<string, number>();
  const enDisplay = new Map<string, string>();
  const arCount = new Map<string, number>();

  for (const t of slideTexts) {
    const text = String(t || '');
    for (const raw of text.match(/[A-Za-z][A-Za-z0-9+#.\-]{1,}/g) || []) {
      const k = raw.replace(/[.\-]+$/, '');
      if (k.length < 2 || k.length > 42) continue;
      if (/^\d+$/.test(k)) continue;
      const lower = k.toLowerCase();
      if (EN_STOP.has(lower)) continue;
      enCount.set(lower, (enCount.get(lower) || 0) + 1);
      // Prefer mixed-case or uppercase acronym styling if encountered (e.g., SQL, GABA, BigO, TCP/IP).
      const prev = enDisplay.get(lower);
      if (!prev || (/[A-Z]/.test(k) && !/[A-Z]/.test(prev))) {
        enDisplay.set(lower, k);
      }
    }
    for (const w of text.match(/[\u0621-\u064A]{4,}/g) || []) {
      if (!AR_STOP.has(w)) {
        arCount.set(w, (arCount.get(w) || 0) + 1);
      }
    }
  }

  // Score English terms higher if they look like acronyms, contain symbols/digits, are scientific length, or repeat.
  const enTerms = [...enCount.entries()]
    .sort((a, b) => {
      const dispA = enDisplay.get(a[0]) || a[0];
      const dispB = enDisplay.get(b[0]) || b[0];
      const isAcronymA = /^[A-Z0-9+#.\-]{2,}$/.test(dispA) || /[A-Z][a-z]+[A-Z]/.test(dispA);
      const isAcronymB = /^[A-Z0-9+#.\-]{2,}$/.test(dispB) || /[A-Z][a-z]+[A-Z]/.test(dispB);
      const scoreA = (isAcronymA ? 2.5 : 0) + (dispA.length >= 7 ? 1.2 : 0) + Math.min(a[1], 8);
      const scoreB = (isAcronymB ? 2.5 : 0) + (dispB.length >= 7 ? 1.2 : 0) + Math.min(b[1], 8);
      return scoreB - scoreA || dispB.length - dispA.length;
    })
    .map(([lower]) => enDisplay.get(lower) || lower);

  const arTerms = [...arCount.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([w]) => w);

  let list = '';
  const enBudget = Math.floor(maxChars * 0.88);
  for (const w of enTerms) {
    if ((list + w).length + 2 > enBudget) break;
    list += (list ? ', ' : '') + w;
  }
  for (const w of arTerms) {
    if ((list + w).length + 2 > maxChars) break;
    list += (list ? ', ' : '') + w;
  }
  return list;
}

export function extractSlideOutline(slideTexts: string[], maxSlides = 80): string {
  return slideTexts
    .slice(0, maxSlides)
    .map((t, i) => `[${i + 1}] ${String(t || '').trim().slice(0, 80)}`)
    .filter((line) => line.length > 6)
    .join(' | ');
}
