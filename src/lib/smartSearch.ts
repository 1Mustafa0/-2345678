const ARABIC_DIACRITICS_RE = /[\u0640\u064B-\u065F\u0670]/g;

export function normalizeForSearch(input: string): string {
  return String(input || '')
    .replace(ARABIC_DIACRITICS_RE, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeSearchQuery(query: string): string[] {
  const norm = normalizeForSearch(query);
  if (!norm) return [];
  return norm.split(' ').filter(Boolean);
}

/**
 * Bounded Damerau-Levenshtein edit distance (supports insertion, deletion,
 * substitution, and adjacent character transposition such as "utreine" <-> "uterine").
 */
function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[m][n];
}

function maxFuzzyDistance(token: string): number {
  if (token.length >= 7) return 2;
  if (token.length >= 4) return 1;
  return 0;
}

function singleTokenMatches(token: string, normText: string, words: string[]): boolean {
  if (!token) return true;
  if (normText.includes(token)) return true;

  const maxDist = maxFuzzyDistance(token);
  if (maxDist === 0) return false;

  for (const w of words) {
    if (w.length < 3) continue;
    // Direct word-level fuzzy match (e.g. "utrine" -> "uterine").
    if (boundedEditDistance(token, w, maxDist) <= maxDist) return true;
    // Prefix fuzzy match for inflected/longer words (e.g. "utrine" -> "uterines").
    if (w.length > token.length + maxDist) {
      const slice = w.slice(0, token.length + 1);
      if (boundedEditDistance(token, slice, maxDist) <= maxDist) return true;
    }
  }
  return false;
}

export function matchesSmartQuery(text: string, query: string): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (!tokens.length) return true;
  const normText = normalizeForSearch(text);
  if (!normText) return false;
  const words = normText.split(' ').filter(Boolean);
  return tokens.every((tok) => singleTokenMatches(tok, normText, words));
}

export function matchesSmartTokens(text: string, tokens: string[]): boolean {
  if (!tokens.length) return true;
  const normText = normalizeForSearch(text);
  if (!normText) return false;
  const words = normText.split(' ').filter(Boolean);
  return tokens.every((tok) => singleTokenMatches(tok, normText, words));
}

/**
 * Finds the exact original words/substrings inside `text` that match `tokens`
 * (including typo-tolerant fuzzy matches and Arabic normalization variants),
 * so `<mark>` highlights the actual text accurately.
 */
export function findHighlightRanges(
  text: string,
  tokens: string[]
): Array<{ start: number; end: number }> {
  if (!text || !tokens.length) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  const wordRe = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;

  while ((match = wordRe.exec(text)) !== null) {
    const rawWord = match[0];
    const normWord = normalizeForSearch(rawWord);
    if (!normWord) continue;

    let hit = false;
    for (const tok of tokens) {
      if (normWord.includes(tok)) {
        hit = true;
        break;
      }
      const maxDist = maxFuzzyDistance(tok);
      if (maxDist > 0) {
        if (boundedEditDistance(tok, normWord, maxDist) <= maxDist) {
          hit = true;
          break;
        }
        if (normWord.length > tok.length + maxDist) {
          if (boundedEditDistance(tok, normWord.slice(0, tok.length + 1), maxDist) <= maxDist) {
            hit = true;
            break;
          }
        }
      }
    }

    if (hit) {
      ranges.push({ start: match.index, end: match.index + rawWord.length });
    }
  }

  // Also check clean space-insensitive match for single tokens split across punctuation.
  if (ranges.length === 0) {
    const lower = text.toLowerCase();
    for (const tok of tokens) {
      if (tok.length < 2) continue;
      let from = 0;
      while (from < lower.length) {
        const idx = lower.indexOf(tok, from);
        if (idx === -1) break;
        ranges.push({ start: idx, end: idx + tok.length });
        from = idx + tok.length;
      }
    }
  }

  if (ranges.length <= 1) return ranges;

  // Sort and merge overlapping/adjacent ranges separated only by spaces.
  ranges.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = ranges[i];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else if (cur.start - prev.end === 1 && text[prev.end] === ' ') {
      // Keep multi-word phrase highlighted smoothly without broken gap.
      const prevNorm = normalizeForSearch(text.slice(prev.start, prev.end));
      const curNorm = normalizeForSearch(text.slice(cur.start, cur.end));
      if (
        tokens.some((t) => prevNorm.includes(t) || boundedEditDistance(t, prevNorm, maxFuzzyDistance(t)) <= maxFuzzyDistance(t)) &&
        tokens.some((t) => curNorm.includes(t) || boundedEditDistance(t, curNorm, maxFuzzyDistance(t)) <= maxFuzzyDistance(t))
      ) {
        prev.end = cur.end;
      } else {
        merged.push(cur);
      }
    } else {
      merged.push(cur);
    }
  }

  return merged;
}
