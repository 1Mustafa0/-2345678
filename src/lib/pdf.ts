import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PositionedText {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

function reconstructPageText(items: unknown[]): string {
  const positioned: PositionedText[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || !('str' in raw)) continue;
    const item = raw as {
      str?: string;
      transform?: number[];
      width?: number;
      height?: number;
    };
    const str = String(item.str || '');
    if (!str.trim()) continue;
    const tr = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    positioned.push({
      str,
      x: Number(tr[4]) || 0,
      y: Number(tr[5]) || 0,
      width: Number(item.width) || 0,
      height: Math.max(6, Math.abs(Number(item.height) || Number(tr[3]) || 10)),
    });
  }

  if (!positioned.length) return '';

  // Sort top-to-bottom first to group items on the same horizontal visual line.
  positioned.sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: { y: number; height: number; items: PositionedText[] }[] = [];
  for (const it of positioned) {
    const tol = Math.max(4, it.height * 0.48);
    const match = lines.find((ln) => Math.abs(ln.y - it.y) <= Math.max(tol, ln.height * 0.48));
    if (match) {
      match.items.push(it);
      match.y = (match.y + it.y) / 2;
      match.height = Math.max(match.height, it.height);
    } else {
      lines.push({ y: it.y, height: it.height, items: [it] });
    }
  }

  lines.sort((a, b) => b.y - a.y);

  const renderedLines = lines
    .map((ln) => {
      const joinedSample = ln.items.map((x) => x.str).join('');
      const hasArabic = ARABIC_CHAR_RE.test(joinedSample);
      const arabicCount = (joinedSample.match(/[\u0600-\u06FF]/g) || []).length;
      const latinCount = (joinedSample.match(/[A-Za-z]/g) || []).length;
      const isMostlyArabic = hasArabic && arabicCount >= latinCount;

      // Order fragments visually: RTL lines right-to-left, LTR lines left-to-right.
      const ordered = [...ln.items].sort((a, b) =>
        isMostlyArabic ? b.x - a.x : a.x - b.x
      );

      let out = '';
      for (let i = 0; i < ordered.length; i++) {
        const cur = ordered[i];
        const piece = cur.str.replace(/\s+/g, ' ').trim();
        if (!piece) continue;
        if (!out) {
          out = piece;
          continue;
        }
        const prev = ordered[i - 1];
        const gap = isMostlyArabic
          ? prev.x - (cur.x + cur.width)
          : cur.x - (prev.x + prev.width);
        const needsSpace =
          gap > 1.2 &&
          !/[([{/«"]$/.test(out) &&
          !/^[.,:;!?)\]}»"/]/.test(piece);
        out += needsSpace ? ` ${piece}` : piece;
      }
      return out.replace(/\s+/g, ' ').trim();
    })
    .filter(Boolean);

  return renderedLines.join('\n').trim();
}

export async function extractSlideTexts(file: File): Promise<string[]> {
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data });
  const pdf = await loadingTask.promise;
  try {
    const out: string[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      out.push(reconstructPageText(tc.items));
    }
    return out;
  } finally {
    await loadingTask.destroy();
  }
}

export async function loadPdfDocument(
  url: string
): Promise<{ pdf: pdfjsLib.PDFDocumentProxy; destroy: () => Promise<void> }> {
  const loadingTask = pdfjsLib.getDocument({ url });
  const pdf = await loadingTask.promise;
  return {
    pdf,
    destroy: () => loadingTask.destroy(),
  };
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}
