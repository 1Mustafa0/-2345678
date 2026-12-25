const fs = require('fs');
const OpenAI = require('openai');

const PROMPT =
  'محاضرة جامعية بالعامية المصرية فيها مصطلحات إنجليزية. ' +
  'This is a university lecture mixing Egyptian Arabic and English technical terms.';

async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

/** Pure: drop segments Whisper invents on silence/noise, flag shaky ones. */
function cleanSegments(raw) {
  const out = [];
  let repeats = 0;
  for (const s of raw) {
    const text = (s.text || '').trim();
    if (!text || text === PROMPT.trim()) continue;
    if (s.no_speech_prob > 0.6 && s.avg_logprob < -0.8) continue; // silence
    if (s.compression_ratio > 2.4) continue; // looping gibberish
    const prev = out[out.length - 1];
    repeats = prev && prev.text === text ? repeats + 1 : 0;
    if (repeats >= 2) continue; // same line over and over = hallucination
    out.push({
      start: s.start,
      end: s.end,
      text,
      ...(s.avg_logprob < -1.0 || s.no_speech_prob > 0.4 ? { low: true } : {}),
    });
  }
  return out;
}

/** chunks: [{file, offset}] -> one continuous list with times relative to the whole lecture. */
async function transcribeChunks(chunks, { language, prompt, onProgress } = {}) {
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY مش موجود في ملف .env');
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const segments = [];

  for (let i = 0; i < chunks.length; i++) {
    const { file, offset } = chunks[i];
    const res = await withRetry(() =>
      client.audio.transcriptions.create({
        file: fs.createReadStream(file),
        model: 'whisper-1',
        response_format: 'verbose_json',
        timestamp_granularities: ['segment'],
        prompt: prompt || PROMPT,
        ...(language === 'ar' || language === 'en' ? { language } : {}),
      })
    );
    for (const s of cleanSegments(res.segments || [])) {
      segments.push({ ...s, start: +(offset + s.start).toFixed(2), end: +(offset + s.end).toFixed(2) });
    }
    if (onProgress) await onProgress(i + 1, chunks.length);
  }
  return segments;
}

module.exports = { transcribeChunks, cleanSegments };
