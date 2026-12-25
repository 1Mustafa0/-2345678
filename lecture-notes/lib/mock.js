// Demo mode (MOCK_AI=1): fake transcript + fake analysis so the UI can be tried without API keys.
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
  'تمام نكمل على السلايد اللي بعده',
];

function segments(totalSec) {
  const n = Math.max(14, Math.min(240, Math.floor(totalSec / 5)));
  const step = totalSec / n;
  return Array.from({ length: n }, (_, i) => ({
    start: +(i * step).toFixed(2),
    end: +((i + 1) * step).toFixed(2),
    text: SAMPLE[i % SAMPLE.length],
  }));
}

function analyze(segs, slideTexts) {
  const n = Math.max(1, slideTexts.length);
  return segs.map((s, i) => {
    const important = /مهم|ركزوا|الامتحان/.test(s.text);
    return {
      ...s,
      slide: Math.min(n, Math.floor((i / segs.length) * n) + 1),
      important,
      ...(/مثال|يعني إيه/.test(s.text) ? { kind: 'extra' } : /أسئلة/.test(s.text) ? { kind: 'side' } : {}),
      ...(important ? { why: 'قال إن النقطة دي مهمة (تجريبي)' } : {}),
    };
  });
}

module.exports = { segments, analyze };
