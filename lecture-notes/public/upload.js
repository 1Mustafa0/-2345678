const $ = (s) => document.querySelector(s);
pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

let config = { requiresCode: false, mock: false };

fetch('/api/config')
  .then((r) => r.json())
  .then((c) => {
    config = c;
    $('#codeRow').hidden = !c.requiresCode;
    $('#demo').hidden = !c.mock;
    if (c.requiresCode) $('#code').required = true;
  });

async function extractSlideTexts(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const out = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    out.push(tc.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim());
  }
  return out;
}

function setMsg(text, isErr) {
  const m = $('#msg');
  m.textContent = text;
  m.className = isErr ? 'err' : 'muted';
}

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const media = $('#media').files[0];
  const slides = $('#slides').files[0];
  if (!media || !slides) return;

  $('#go').disabled = true;
  setMsg('بقرا السلايدات…');
  let texts;
  try {
    texts = await extractSlideTexts(slides);
  } catch {
    setMsg('ما قدرتش أقرا ملف الـ PDF', true);
    $('#go').disabled = false;
    return;
  }

  const fd = new FormData();
  fd.append('title', $('#title').value);
  fd.append('language', $('#language').value);
  fd.append('code', $('#code').value);
  fd.append('slideTexts', JSON.stringify(texts));
  fd.append('media', media);
  fd.append('slides', slides);

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/lectures');
  $('#barWrap').hidden = false;
  xhr.upload.onprogress = (ev) => {
    if (!ev.lengthComputable) return;
    const p = Math.round((ev.loaded / ev.total) * 100);
    $('#bar').style.width = p + '%';
    setMsg(`برفع الملفات… ${p}%`);
  };
  xhr.onload = () => {
    let body = {};
    try { body = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 200 && body.id) {
      location.href = '/lecture.html?id=' + body.id;
    } else {
      setMsg(body.error || 'حصلت مشكلة في الرفع', true);
      $('#go').disabled = false;
    }
  };
  xhr.onerror = () => {
    setMsg('الاتصال بالسيرفر فشل', true);
    $('#go').disabled = false;
  };
  xhr.send(fd);
});

// ---- lecture list ----
const STATUS = { processing: 'بيتعالج', done: 'جاهزة', failed: 'فشلت' };

async function loadList() {
  let items = [];
  try {
    items = await (await fetch('/api/lectures')).json();
  } catch {}
  const ul = $('#list');
  ul.replaceChildren();
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'لسه مفيش محاضرات.';
    ul.append(li);
  }
  for (const it of items) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = '/lecture.html?id=' + it.id;
    a.textContent = it.title;
    const b = document.createElement('span');
    b.className = 'badge ' + it.status;
    b.textContent =
      it.status === 'processing' ? `${STATUS.processing} ${it.progress || 0}%` : STATUS[it.status];
    li.append(a, b);
    ul.append(li);
  }
  if (items.some((i) => i.status === 'processing')) setTimeout(loadList, 4000);
}
loadList();
