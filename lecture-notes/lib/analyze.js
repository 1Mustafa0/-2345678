const { provider } = require('./provider');

const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const BATCH = 100; // transcript segments per request
const CONTEXT = 4; // previous segments shown for continuity

const SYSTEM = `You help students study from lecture recordings.
You get (1) the text of every slide in the lecture and (2) numbered segments of what the professor said (Egyptian Arabic and/or English, often mixed in one sentence).
Label ONLY the segments under "TO LABEL". The "CONTEXT" segments are already labeled and are shown for continuity.

A) slide_changes - the slide the professor is explaining at each point.
 - Return only the segments where the slide differs from the previous segment (include the first TO LABEL segment if it differs from STARTING SLIDE).
 - Decide by matching what is said against slide text, and by phrases like "next slide", "السلايد اللي بعده", "طيب نكمل", "نرجع للي فات".
 - Slides mostly move forward. Go back only when the content clearly matches an earlier slide.
 - Jokes, admin talk, student questions and tangents stay on the current slide.
 - Slide text may be empty (image-only slides) or have scrambled Arabic letter order from PDF extraction: use neighbouring slides and the flow of the lecture.

C) corrections - fix recognition mistakes in code-switched speech (Egyptian Arabic + English in one sentence).
 - English technical terms must be written in Latin letters exactly as on the slides (e.g. "نورمالايزيشن" -> "normalization", "كويري" -> "query"); Arabic words stay in Arabic script, in the dialect the professor used. Never translate, summarize or "improve" the sentence.
 - Use slide text to fix misheard terms and names. Fix obvious mishearings from echo/noise only when the intended words are clear from context.
 - Return a correction only for segments that really need it, with the full corrected segment text. Keep it minimal.

D) kinds - most of what a professor says is NOT written on the slides. Mark every segment that is not simply reading/restating the slide:
 - "extra": explanation, example, analogy, story, extra detail, warning or exercise that goes beyond the slide text. These matter for studying, so label them carefully.
 - "side": not course content at all (attendance, jokes, technical problems, exam logistics, chatting, "can you hear me").
 Segments that restate or read the slide need no entry. Extra explanation still belongs to the slide it elaborates on (use slide_changes for that), even if the slide has no text about it.

B) important - segments where the PROFESSOR signals that something matters.
 - Cues: "ده مهم", "مهم جدًا", "ركزوا", "خدوا بالكم", "هييجي في الامتحان", "لازم تحفظوا", "اكتبوا دي", "ما تنسوش", "important", "remember this", "this will be on the exam", "pay attention", "key point", "make sure you know", or an explicit stress/repetition of a rule, definition or formula as essential.
 - Mark the segment(s) containing the stressed content itself: when the cue stands alone ("ركزوا في الجزء ده"), also mark the next segment(s) that state the content.
 - Do not mark ordinary explanation just because the topic is important. Be selective: usually 2-10% of segments.
 - "why": a short Arabic phrase (max 8 words) naming the cue you saw, e.g. "قال إنه هييجي في الامتحان".

The transcript may contain recognition errors from echo, distance or noise: judge by meaning and slide content, and never skip a slide change just because a line is garbled.

Use only seg numbers from TO LABEL and slide numbers from 1..N. Always answer by calling submit_analysis (corrections and kinds may be empty lists).`;

const TOOL = {
  name: 'submit_analysis',
  description: 'Submit slide assignments and important segments for the TO LABEL batch.',
  input_schema: {
    type: 'object',
    properties: {
      slide_changes: {
        type: 'array',
        items: {
          type: 'object',
          properties: { seg: { type: 'integer' }, slide: { type: 'integer' } },
          required: ['seg', 'slide'],
        },
      },
      corrections: {
        type: 'array',
        items: {
          type: 'object',
          properties: { seg: { type: 'integer' }, text: { type: 'string' } },
          required: ['seg', 'text'],
        },
      },
      kinds: {
        type: 'array',
        items: {
          type: 'object',
          properties: { seg: { type: 'integer' }, kind: { type: 'string', enum: ['extra', 'side'] } },
          required: ['seg', 'kind'],
        },
      },
      important: {
        type: 'array',
        items: {
          type: 'object',
          properties: { seg: { type: 'integer' }, why: { type: 'string' } },
          required: ['seg', 'why'],
        },
      },
    },
    required: ['slide_changes', 'important'],
  },
};

const mmss = (s) => {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
};

async function withRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw last;
}

/** Pure helper (exported for tests): apply one model answer to a batch. */
function applyBatch(batch, startSlide, answer, slideCount) {
  const first = batch[0].i;
  const last = batch[batch.length - 1].i;
  const changes = (answer.slide_changes || [])
    .filter((c) => c.seg >= first && c.seg <= last && c.slide >= 1 && c.slide <= slideCount)
    .sort((a, b) => a.seg - b.seg);
  const important = new Map();
  for (const m of answer.important || []) {
    if (m.seg >= first && m.seg <= last) important.set(m.seg, String(m.why || '').slice(0, 80));
  }
  const byIndex = new Map(batch.map((s) => [s.i, s]));
  for (const k of answer.kinds || []) {
    const s = byIndex.get(k.seg);
    if (s && (k.kind === 'extra' || k.kind === 'side')) s.kind = k.kind;
  }
  for (const c of answer.corrections || []) {
    const s = byIndex.get(c.seg);
    const t = String(c.text || '').trim();
    // accept only light edits, never rewrites or empty answers
    if (s && t && t.length >= s.text.length * 0.5 && t.length <= s.text.length * 2) s.text = t;
  }
  let cur = startSlide;
  let ci = 0;
  for (const s of batch) {
    while (ci < changes.length && changes[ci].seg <= s.i) cur = changes[ci++].slide;
    s.slide = cur;
    s.important = important.has(s.i);
    if (s.important) s.why = important.get(s.i);
  }
  return cur;
}

function makeAsker() {
  if (provider() === 'google') return require('./google').makeAsker(SYSTEM, TOOL.input_schema);
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY مش موجود في إعدادات السيرفر');
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return async (content) => {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: SYSTEM,
      tools: [TOOL],
      tool_choice: { type: 'tool', name: 'submit_analysis' },
      messages: [{ role: 'user', content }],
    });
    const block = res.content.find((c) => c.type === 'tool_use');
    return block ? block.input : {};
  };
}

async function analyze(segments, slideTexts, { onProgress, ask } = {}) {
  ask = ask || makeAsker();
  const n = slideTexts.length;
  const per = n > 120 ? 250 : 600;
  const slidesBlock = slideTexts
    .map((t, k) => `[${k + 1}] ${(t || '(no text)').slice(0, per)}`)
    .join('\n');

  const all = segments.map((s, i) => ({ ...s, i, slide: 1, important: false }));
  let cur = 1;

  for (let b = 0; b < all.length; b += BATCH) {
    const batch = all.slice(b, b + BATCH);
    const ctx = all.slice(Math.max(0, b - CONTEXT), b);
    const line = (s) => `[${s.i}] (${mmss(s.start)}) ${s.text}`;
    const content =
      `SLIDES (N=${n}):\n${slidesBlock}\n\nSTARTING SLIDE: ${cur}\n\n` +
      `CONTEXT:\n${ctx.map(line).join('\n') || '(none)'}\n\n` +
      `TO LABEL:\n${batch.map(line).join('\n')}`;

    const answer = await withRetry(() => ask(content));
    cur = applyBatch(batch, cur, answer || {}, n);
    if (onProgress) await onProgress(Math.min(b + BATCH, all.length), all.length);
  }

  return all.map(({ start, end, text, slide, important, why, low, kind }) => ({
    start, end, text, slide, important,
    ...(kind ? { kind } : {}),
    ...(important ? { why } : {}),
    ...(low ? { low: true } : {}),
  }));
}

module.exports = { analyze, applyBatch };
