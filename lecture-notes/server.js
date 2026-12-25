require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const { toSpeechMp3, toCleanMp3, splitChunks, duration } = require('./lib/audio');
const { provider, missingKeys } = require('./lib/provider');
const { analyze } = require('./lib/analyze');
const { buildPrompt, extractTerms } = require('./lib/glossary');
const mock = require('./lib/mock');

const PORT = process.env.PORT || 3000;
const MOCK = process.env.MOCK_AI === '1';
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const LECTURES = path.join(DATA, 'lectures');
const TMP = path.join(DATA, 'tmp');
fs.mkdirSync(LECTURES, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

const app = express();
const upload = multer({
  dest: TMP,
  limits: { fileSize: 3 * 1024 ** 3, fieldSize: 8 * 1024 ** 2 },
}).fields([
  { name: 'media', maxCount: 1 },
  { name: 'slides', maxCount: 1 },
]);

const validId = (id) => /^[a-f0-9]{12}$/.test(id);
const statusPath = (id) => path.join(LECTURES, id, 'status.json');
const readJson = async (p) => JSON.parse(await fsp.readFile(p, 'utf8'));

async function setStatus(id, patch) {
  const p = statusPath(id);
  let cur = {};
  try {
    cur = await readJson(p);
  } catch {}
  const tmp = `${p}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ ...cur, ...patch }));
  await fsp.rename(tmp, p);
}

// ---- processing pipeline (one lecture at a time) ------------------------------------------
let queue = Promise.resolve();

async function processLecture(id, { mediaPath, language, slideTexts }) {
  const dir = path.join(LECTURES, id);
  const audio = path.join(dir, 'audio.mp3');
  try {
    await setStatus(id, { status: 'processing', stage: 'بحوّل الصوت', progress: 3 });
    await toSpeechMp3(mediaPath, audio);
    const total = await duration(audio);

    let segments;
    if (MOCK) {
      segments = mock.segments(total);
    } else {
      const chunkDir = path.join(dir, 'chunks');
      await fsp.mkdir(chunkDir, { recursive: true });
      const clean = path.join(dir, 'clean.mp3');
      await setStatus(id, { stage: 'بنضّف الصوت', progress: 6 });
      await toCleanMp3(mediaPath, clean);
      const google = provider() === 'google';
      // Gemini gives second-level timestamps per piece, so shorter pieces keep them accurate.
      const files = await splitChunks(clean, chunkDir, total, google ? 300 : 600);
      await fsp.rm(clean, { force: true });
      const { transcribeChunks } = require(google ? './lib/google' : './lib/transcribe');
      segments = await transcribeChunks(files, {
        language,
        prompt: buildPrompt(slideTexts),
        terms: extractTerms(slideTexts),
        onProgress: (i, n) =>
          setStatus(id, { stage: `بفرّغ الكلام (${i}/${n})`, progress: 5 + Math.round((i / n) * 60) }),
      });
      await fsp.rm(chunkDir, { recursive: true, force: true });
    }
    if (!segments.length) throw new Error('ما لقيتش كلام في التسجيل');

    await setStatus(id, { stage: 'بربط الكلام بالسلايدات وبعلّم المهم', progress: 68 });
    const analyzed = MOCK
      ? mock.analyze(segments, slideTexts)
      : await analyze(segments, slideTexts, {
          onProgress: (i, n) =>
            setStatus(id, { progress: 68 + Math.round((i / n) * 30) }),
        });

    await fsp.writeFile(
      path.join(dir, 'result.json'),
      JSON.stringify({ duration: total, slideCount: slideTexts.length, segments: analyzed })
    );
    await setStatus(id, { status: 'done', stage: 'خلصت', progress: 100 });
  } catch (e) {
    console.error(`[${id}]`, e);
    await setStatus(id, { status: 'failed', error: e.message || String(e) });
  } finally {
    fsp.rm(mediaPath, { force: true }).catch(() => {});
  }
}

// On restart, anything that was mid-processing cannot continue.
for (const id of fs.readdirSync(LECTURES)) {
  try {
    const st = JSON.parse(fs.readFileSync(statusPath(id), 'utf8'));
    if (st.status === 'processing') {
      st.status = 'failed';
      st.error = 'السيرفر اتعمله إعادة تشغيل أثناء المعالجة، ارفع المحاضرة تاني';
      fs.writeFileSync(statusPath(id), JSON.stringify(st));
    }
  } catch {}
}

// ---- API -------------------------------------------------------------------------------------
app.get('/api/config', (req, res) => res.json({ requiresCode: !!ACCESS_CODE, mock: MOCK, provider: provider() }));

app.post('/api/lectures', (req, res) => {
  upload(req, res, async (err) => {
    const media = req.files?.media?.[0];
    const slides = req.files?.slides?.[0];
    const cleanup = () =>
      [media, slides].forEach((f) => f && fsp.rm(f.path, { force: true }).catch(() => {}));
    try {
      if (err) throw Object.assign(new Error('الرفع فشل: ' + err.message), { status: 400 });
      if (ACCESS_CODE && req.body.code !== ACCESS_CODE)
        throw Object.assign(new Error('كود الدخول غلط'), { status: 401 });
      if (!MOCK && missingKeys()) throw Object.assign(new Error(missingKeys()), { status: 500 });
      if (!media || !slides)
        throw Object.assign(new Error('لازم ترفع التسجيل وملف السلايدات'), { status: 400 });

      let slideTexts;
      try {
        slideTexts = JSON.parse(req.body.slideTexts || '[]');
      } catch {
        slideTexts = [];
      }
      if (!Array.isArray(slideTexts) || !slideTexts.length || slideTexts.length > 600)
        throw Object.assign(new Error('ما قدرتش أقرا السلايدات، اتأكد إنه ملف PDF سليم'), {
          status: 400,
        });
      slideTexts = slideTexts.map((t) => String(t || ''));

      const id = crypto.randomBytes(6).toString('hex');
      const dir = path.join(LECTURES, id);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.rename(slides.path, path.join(dir, 'slides.pdf'));
      const mediaPath = path.join(dir, 'upload.bin');
      await fsp.rename(media.path, mediaPath);

      const title = String(req.body.title || '').trim().slice(0, 120) || 'محاضرة بدون عنوان';
      const language = ['ar', 'en'].includes(req.body.language) ? req.body.language : 'auto';
      await setStatus(id, {
        id, title, status: 'processing', stage: 'في الانتظار', progress: 1,
        createdAt: new Date().toISOString(),
      });
      queue = queue.then(() => processLecture(id, { mediaPath, language, slideTexts }));
      res.json({ id });
    } catch (e) {
      cleanup();
      res.status(e.status || 500).json({ error: e.message });
    }
  });
});

app.get('/api/lectures', async (req, res) => {
  const out = [];
  for (const id of await fsp.readdir(LECTURES)) {
    try {
      out.push(await readJson(statusPath(id)));
    } catch {}
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  res.json(out);
});

app.get('/api/lectures/:id', async (req, res) => {
  if (!validId(req.params.id)) return res.status(404).json({ error: 'مش موجودة' });
  try {
    const st = await readJson(statusPath(req.params.id));
    if (st.status === 'done')
      st.result = await readJson(path.join(LECTURES, req.params.id, 'result.json'));
    res.json(st);
  } catch {
    res.status(404).json({ error: 'المحاضرة مش موجودة' });
  }
});

app.delete('/api/lectures/:id', async (req, res) => {
  if (ACCESS_CODE && req.get('x-access-code') !== ACCESS_CODE)
    return res.status(401).json({ error: 'كود الدخول غلط' });
  if (!validId(req.params.id)) return res.status(404).json({ error: 'مش موجودة' });
  await fsp.rm(path.join(LECTURES, req.params.id), { recursive: true, force: true });
  res.json({ ok: true });
});

// audio.mp3 / slides.pdf (range requests supported, so seeking works)
app.use('/files', express.static(LECTURES, { index: false, dotfiles: 'deny' }));
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`http://localhost:${PORT}${MOCK ? '   (وضع تجريبي بدون مفاتيح)' : ''}`);
});
