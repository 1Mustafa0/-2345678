// Which AI service does the work: 'google' (Gemini, one key) or 'openai' (Whisper + Claude, two keys).
function provider() {
  const p = (process.env.AI_PROVIDER || '').toLowerCase();
  if (p === 'google' || p === 'openai') return p;
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY ? 'google' : 'openai';
}

/** Returns an Arabic error message if the keys needed by the chosen provider are missing. */
function missingKeys() {
  if (provider() === 'google') {
    return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY
      ? ''
      : 'مفتاح Google (GEMINI_API_KEY) مش موجود في إعدادات السيرفر';
  }
  const miss = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].filter((k) => !process.env[k]);
  return miss.length ? `المفاتيح دي مش موجودة في إعدادات السيرفر: ${miss.join(' و ')}` : '';
}

module.exports = { provider, missingKeys };
