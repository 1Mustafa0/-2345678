const $ = (s) => document.querySelector(s);
const id = new URLSearchParams(location.search).get('id');
pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const fmt = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

async function load() {
  let lec;
  try {
    const r = await fetch('/api/lectures/' + encodeURIComponent(id));
    if (!r.ok) throw new Error();
    lec = await r.json();
  } catch {
    $('#state').innerHTML = '<div class="card err">المحاضرة مش موجودة.</div>';
    return;
  }
  $('#title').textContent = lec.title;
  document.title = lec.title;

  if (lec.status === 'processing') {
    $('#state').innerHTML =
      `<div class="card"><strong></strong><div class="bar"><i></i></div>` +
      `<p class="muted">ممكن تقفل الصفحة وترجع بعدين، المعالجة بتكمل لوحدها.</p></div>`;
    $('#state strong').textContent = `${lec.stage || 'بيتعالج'}…`;
    $('#state .bar i').style.width = (lec.progress || 2) + '%';
    setTimeout(load, 3000);
    return;
  }
  if (lec.status === 'failed') {
    $('#state').innerHTML = '<div class="card"><div class="err"></div></div>';
    $('#state .err').textContent = 'المعالجة فشلت: ' + (lec.error || 'سبب غير معروف');
    return;
  }
  $('#state').replaceChildren();
  render(lec.result);
}

function render({ segments, slideCount }) {
  // Text direction follows the dominant script of the transcript.
  const all = segments.map((s) => s.text).join(' ');
  const ar = (all.match(/[\u0600-\u06FF]/g) || []).length;
  const lat = (all.match(/[A-Za-z]/g) || []).length;
  const dir = ar >= lat ? 'rtl' : 'ltr';

  const audio = $('#audio');
  audio.src = `/files/${id}/audio.mp3`;
  $('#player').hidden = false;
  $('#content').hidden = false;

  // group by slide, then split into runs of consecutive segments
  const bySlide = Array.from({ length: slideCount }, () => []);
  segments.forEach((s, i) => {
    const k = Math.min(Math.max(s.slide, 1), slideCount) - 1;
    bySlide[k].push(i);
  });

  const els = [];
  const container = $('#slides');
  const cards = [];

  bySlide.forEach((idxs, k) => {
    const card = document.createElement('section');
    card.className = 'card slide-card';
    card.id = 's' + (k + 1);

    const pic = document.createElement('div');
    pic.className = 'pic';
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = `سلايد ${k + 1} من ${slideCount}`;
    pic.append(canvas, num);

    const text = document.createElement('div');
    text.className = 'text';
    if (!idxs.length) {
      const p = document.createElement('p');
      p.className = 'tx empty';
      p.textContent = '(مفيش كلام اتقال على السلايد دي)';
      text.append(p);
    }
    let p = null;
    let prev = -2;
    for (const i of idxs) {
      if (i !== prev + 1) {
        p = document.createElement('p');
        p.className = 'tx';
        p.dir = dir;
        const chip = document.createElement('button');
        chip.className = 'chip';
        chip.textContent = fmt(segments[i].start);
        chip.dir = 'ltr';
        chip.onclick = () => seek(segments[i].start);
        p.append(chip);
        text.append(p);
      }
      prev = i;
      const s = segments[i];
      const span = document.createElement('span');
      span.className = 'seg' + (s.important ? ' imp' : '') + (s.low ? ' low' : '') + (s.kind ? ' ' + s.kind : '');
      if (s.kind === 'extra') card.classList.add('has-extra');
      if (s.low && !s.important) span.title = 'الصوت هنا مش واضح، ممكن يكون فيه غلط';
      if (s.important) {
        span.title = s.why || 'مهم';
        card.classList.add('has-imp');
      }
      span.textContent = s.text + ' ';
      span.onclick = () => seek(s.start);
      els[i] = span;
      p.append(span);
    }

    card.append(pic, text);
    container.append(card);
    cards.push({ card, canvas });
  });

  const lowN = segments.filter((s) => s.low).length;
  if (lowN / segments.length > 0.25) {
    const w = document.createElement('div');
    w.className = 'notice';
    w.textContent = `الصوت في التسجيل مش واضح في حوالي ${Math.round((lowN / segments.length) * 100)}% من الكلام (الجمل الباهتة)، فراجع الأجزاء دي بنفسك.`;
    $('#content').prepend(w);
  }
  buildPoints(segments, els);
  lazyRenderSlides(cards);
  wireControls(segments, els);
}

function seek(t) {
  const a = $('#audio');
  a.currentTime = t;
  a.play().catch(() => {});
}

function buildPoints(segments, els) {
  const imp = segments.map((s, i) => ({ s, i })).filter((x) => x.s.important);
  $('#pointsTitle').textContent = `⭐ النقط اللي الدكتور قال عليها مهمة (${imp.length})`;
  const ol = $('#pointsList');
  if (!imp.length) {
    ol.outerHTML = '<p class="muted">مفيش حاجة اتعلّمت في المحاضرة دي.</p>';
    return;
  }
  for (const { s, i } of imp) {
    const li = document.createElement('li');
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.dir = 'ltr';
    chip.textContent = fmt(s.start);
    chip.onclick = () => {
      seek(s.start);
      els[i].scrollIntoView({ block: 'center', behavior: 'smooth' });
    };
    const t = document.createElement('span');
    t.textContent = s.text;
    t.dir = 'auto';
    const why = document.createElement('div');
    why.className = 'why';
    why.textContent = `سلايد ${s.slide} · ${s.why || ''}`;
    li.append(chip, t, why);
    ol.append(li);
  }
}

async function lazyRenderSlides(cards) {
  let pdf;
  try {
    pdf = await pdfjsLib.getDocument(`/files/${id}/slides.pdf`).promise;
  } catch {
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        io.unobserve(en.target);
        const k = +en.target.dataset.k;
        drawSlide(pdf, k + 1, en.target);
      }
    },
    { rootMargin: '800px 0px' }
  );
  cards.forEach(({ canvas }, k) => {
    canvas.dataset.k = k;
    io.observe(canvas);
  });
}

async function drawSlide(pdf, n, canvas) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const cssWidth = canvas.clientWidth || 600;
  const scale = Math.min(3, (cssWidth * (window.devicePixelRatio || 1)) / base.width);
  const vp = page.getViewport({ scale });
  canvas.width = vp.width;
  canvas.height = vp.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
}

function wireControls(segments, els) {
  $('#onlyExtra').onchange = (e) => document.body.classList.toggle('only-extra', e.target.checked);
  $('#hideSide').onchange = (e) => document.body.classList.toggle('hide-side', e.target.checked);
  $('#onlyImp').onchange = (e) => document.body.classList.toggle('only-imp', e.target.checked);

  let size = 1.05;
  const apply = () => document.querySelectorAll('.tx').forEach((p) => (p.style.fontSize = size + 'rem'));
  $('#bigger').onclick = () => { size = Math.min(1.8, size + 0.1); apply(); };
  $('#smaller').onclick = () => { size = Math.max(0.8, size - 0.1); apply(); };
  $('#print').onclick = () => window.print();

  const audio = $('#audio');
  let cur = -1;
  audio.addEventListener('timeupdate', () => {
    const t = audio.currentTime;
    let lo = 0, hi = segments.length - 1, idx = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (segments[m].start <= t) { idx = m; lo = m + 1; } else hi = m - 1;
    }
    if (idx === cur) return;
    if (els[cur]) els[cur].classList.remove('now');
    cur = idx;
    const el = els[idx];
    if (!el) return;
    el.classList.add('now');
    if ($('#follow').checked && !audio.paused) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

load();
