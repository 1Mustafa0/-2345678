const BASE =
  'محاضرة جامعية بالعامية المصرية والدكتور بيخلط عربي وإنجليزي في نفس الجملة، والمصطلحات الإنجليزية بتتكتب بحروف إنجليزية. ' +
  'A university lecture mixing Egyptian Arabic and English technical terms in the same sentence.';

/** Most frequent English terms from the slides (comma-separated), so the model spells them right. */
function extractTerms(slideTexts, maxChars = 450) {
  const count = new Map();
  for (const t of slideTexts) {
    for (const w of String(t).match(/[A-Za-z][A-Za-z0-9+#.\-]{2,}/g) || []) {
      const k = w.replace(/[.\-]+$/, '');
      if (k.length >= 3) count.set(k, (count.get(k) || 0) + 1);
    }
  }
  const terms = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w);
  let list = '';
  for (const w of terms) {
    if ((list + w).length + 2 > maxChars) break;
    list += (list ? ', ' : '') + w;
  }
  return list;
}

function buildPrompt(slideTexts, maxChars = 450) {
  const list = extractTerms(slideTexts, maxChars);
  return list ? `${BASE} Terms: ${list}.` : BASE;
}

module.exports = { buildPrompt, extractTerms, BASE };
