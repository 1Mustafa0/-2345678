const fs = require('fs');
const { GoogleGenAI } = require('@google/genai');

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
let client = null;

function getClient() {
  if (client) return client;
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY مش موجود في إعدادات السيرفر');
  client = new GoogleGenAI({ apiKey });
  return client;
}

async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (/API key|API_KEY|PERMISSION_DENIED|UNAUTHENTICATED/i.test(String(e.message)) || e.status === 401 || e.status === 403) break;
      await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
    }
  }
  throw new Error(explain(last));
}

// Friendly Arabic messages for the usual Google API failures.
function explain(e) {
  const m = String((e && e.message) || e);
  if (/API key|API_KEY|PERMISSION_DENIED|UNAUTHENTICATED/i.test(m) || (e && (e.status === 401 || e.status === 403)))
    return 'مفتاح Google مش صالح أو مالوش صلاحية. اتأكد منه في Google AI Studio';
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(m) || (e && e.status === 429))
    return 'خلص حد الاستخدام عند Google (quota). استنى شوية أو فعّل الدفع في Google AI Studio';
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT/i.test(m)) return 'مقدرتش أوصل لسيرفر Google (مشكلة اتصال بالإنترنت)';
  return m;
}

function parseJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(t);
}

// "MM:SS" or "H:MM:SS" -> seconds
function parseTime(v) {
  const parts = String(v).trim().split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some((x) => !Number.isFinite(x))) return null;
  return parts.reduce((a, x) => a * 60 + x, 0);
}

/**
 * Pure (exported for tests): model output for one audio piece -> segments with start/end in seconds
 * relative to the piece. Times are forced to be increasing and inside the piece; looping repeats are dropped.
 */
function shapeSegments(items, length) {
  const rows = [];
  let lastStart = 0;
  for (const it of items || []) {
    const text = String(it.text || '').trim();
    let start = parseTime(it.start);
    if (!text || start === null) continue;
    start = Math.min(Math.max(start, lastStart), Math.max(0, length - 0.5));
    lastStart = start;
    rows.push({ start, text, low: !!it.unclear });
  }
  const out = [];
  let repeats = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const prev = out[out.length - 1];
    repeats = prev && prev.text === r.text ? repeats + 1 : 0;
    if (repeats >= 2) continue;
    const next = rows[i + 1] ? rows[i + 1].start : length;
    out.push({
      start: r.start,
      end: next > r.start ? next : r.start + 2,
      text: r.text,
      ...(r.low ? { low: true } : {}),
    });
  }
  return out;
}

const SCHEMA = {
  type: 'object',
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: { type: 'string' },
          text: { type: 'string' },
          unclear: { type: 'boolean' },
        },
        required: ['start', 'text'],
      },
    },
  },
  required: ['segments'],
};

function transcriptionPrompt(language, terms) {
  const who =
    language === 'en'
      ? 'The professor speaks mostly English, with occasional Egyptian Arabic.'
      : language === 'ar'
      ? 'The professor speaks mostly Egyptian Arabic, with English technical terms.'
      : 'The professor speaks Egyptian Arabic mixed with English, often in the same sentence.';
  return `You are transcribing one piece of a university lecture recording.
${who}
Rules:
- Transcribe exactly what is said, in order. Do not summarize, translate, correct grammar or add anything.
- Arabic words: Arabic script, keeping the Egyptian dialect (do not convert it to Modern Standard Arabic). English words and technical terms: Latin letters (for example "database", "normalization").
- Split into segments of one sentence or short phrase (about 3 to 15 seconds each).
- "start" is when the segment begins, counted from the START OF THIS AUDIO FILE, in MM:SS format.
- Skip silence, music and noise. Never invent text. Never repeat a line that was said only once.
- Set "unclear": true for a segment you are unsure about (echo, distance, overlapping voices).
${terms ? `- Course terms that may appear: ${terms}\n` : ''}Return JSON only.`;
}

/** chunks: [{file, offset, length}] -> one continuous list, times relative to the whole lecture. */
async function transcribeChunks(chunks, { language, terms, onProgress } = {}) {
  const ai = getClient();
  const prompt = transcriptionPrompt(language, terms);
  const segments = [];

  for (let i = 0; i < chunks.length; i++) {
    const { file, offset, length } = chunks[i];
    const data = fs.readFileSync(file).toString('base64'); // pieces are a few MB: inline is fine
    const res = await withRetry(async () => {
      const r = await ai.models.generateContent({
        model: MODEL,
        contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data } }] }],
        config: { responseMimeType: 'application/json', responseJsonSchema: SCHEMA, temperature: 0 },
      });
      return parseJson(r.text);
    });
    for (const s of shapeSegments(res.segments, length)) {
      segments.push({ ...s, start: +(offset + s.start).toFixed(2), end: +(offset + s.end).toFixed(2) });
    }
    if (onProgress) await onProgress(i + 1, chunks.length);
  }
  return segments;
}

/** For analyze.js: returns an async (content) => answerObject using the same instructions and schema. */
function makeAsker(system, schema) {
  const ai = getClient();
  const sys = system.replace(
    /Always answer by calling submit_analysis/,
    'Always answer with one JSON object matching the schema'
  );
  return (content) =>
    ai.models
      .generateContent({
        model: MODEL,
        contents: [{ role: 'user', parts: [{ text: content }] }],
        config: {
          systemInstruction: sys,
          responseMimeType: 'application/json',
          responseJsonSchema: schema,
          temperature: 0.2,
        },
      })
      .then((r) => parseJson(r.text));
}

function _setClient(c) {
  client = c;
}

module.exports = { transcribeChunks, makeAsker, shapeSegments, parseTime, explain, _setClient };
