import { formatTime } from './pdf';
import type { LectureDetail } from '../types/lecture';

export function buildLectureMarkdown(lecture: LectureDetail): string {
  const result = lecture.result;
  if (!result) return `# ${lecture.title}\n`;

  const isTopics = result.sectionMode === 'topics';
  const unit = isTopics ? 'محور' : 'سلايد';
  const hasAudio = result.hasAudio !== false;

  const lines: string[] = [];
  lines.push(`# ${lecture.title}`);
  if (lecture.course) {
    lines.push(`**المادة:** ${lecture.course}`);
  }
  lines.push(`**عدد ${isTopics ? 'المحاور' : 'السلايدات'}:** ${result.slideCount}`);
  if (hasAudio && result.duration > 0) {
    lines.push(`**المدة:** ${formatTime(result.duration)}`);
  }
  lines.push('');

  if (result.overview) {
    lines.push('## نظرة عامة');
    lines.push('');
    lines.push(result.overview);
    lines.push('');
  }

  // Important exam cues
  const important = result.segments.filter((s) => s.important);
  if (important.length > 0) {
    lines.push(`## النقاط المهمة للامتحان (${important.length})`);
    lines.push('');
    for (const seg of important) {
      const reason = seg.why ? ` — *${seg.why}*` : '';
      const timeTag = hasAudio ? `[${formatTime(seg.start)}] ` : '';
      lines.push(`- **${timeTag}(${unit} ${seg.slide})** ${seg.text}${reason}`);
    }
    lines.push('');
  }

  // Per-section / per-slide structured summaries
  const summaryMap = new Map(
    (result.slideSummaries || []).map((s) => [s.slide, s])
  );
  if (summaryMap.size > 0) {
    lines.push(isTopics ? '## ملخص المحاور' : '## ملخص النقاط لكل سلايد');
    lines.push('');
    for (let slide = 1; slide <= result.slideCount; slide++) {
      const sum = summaryMap.get(slide);
      if (!sum) continue;
      lines.push(`### ${unit} ${slide}${sum.title ? `: ${sum.title}` : ''}`);
      if (sum.takeaway) {
        lines.push(`> **الخلاصة:** ${sum.takeaway}`);
        lines.push('');
      }
      for (const b of sum.bullets) {
        lines.push(`- ${b}`);
      }
      if (sum.keyTerms?.length) {
        lines.push('');
        lines.push(`**مصطلحات مفتاحية:** ${sum.keyTerms.join(' · ')}`);
      }
      if (sum.examTip) {
        lines.push('');
        lines.push(`> **تنبيه للامتحان:** ${sum.examTip}`);
      }
      lines.push('');
    }
  }

  // Flashcards
  if (result.studyKit?.flashcards?.length) {
    lines.push('## بطاقات المراجعة (Flashcards)');
    lines.push('');
    for (const fc of result.studyKit.flashcards) {
      lines.push(`- **س (${unit} ${fc.slide}):** ${fc.front}`);
      lines.push(`  - **ج:** ${fc.back}`);
    }
    lines.push('');
  }

  // MCQ Quiz + Answer key
  if (result.studyKit?.quiz?.length) {
    lines.push('## أسئلة اختيار من متعدد (MCQ)');
    lines.push('');
    result.studyKit.quiz.forEach((q, idx) => {
      lines.push(`**${idx + 1}. ${q.question}** *(${unit} ${q.slide})*`);
      q.options.forEach((opt, oi) => {
        lines.push(`- ${String.fromCharCode(65 + oi)}) ${opt}`);
      });
      lines.push('');
    });
    lines.push('### مفتاح الإجابات');
    result.studyKit.quiz.forEach((q, idx) => {
      const letter = String.fromCharCode(65 + q.correctIndex);
      lines.push(`- **${idx + 1}:** ${letter} — ${q.explanation}`);
    });
    lines.push('');
  }

  return lines.join('\n');
}

export function buildLecturePlainText(lecture: LectureDetail): string {
  return buildLectureMarkdown(lecture)
    .replace(/^#{1,3}\s+/gm, '')
    .replace(/^>\s+/gm, '')
    .replace(/\*\*/g, '')
    .replace(/\*/g, '')
    .trim();
}

export function buildTranscriptBySlideText(lecture: LectureDetail): string {
  const result = lecture.result;
  if (!result || !result.segments?.length) return '';

  const isTopics = result.sectionMode === 'topics';
  const unit = isTopics ? 'محور' : 'سلايد';
  const hasAudio = result.hasAudio !== false;
  const slideCount = Math.max(1, result.slideCount || 1);

  const summaryTitleMap = new Map<number, string>();
  for (const s of result.slideSummaries || []) {
    const t = String(s.title || '').trim();
    if (t) summaryTitleMap.set(s.slide, t);
  }
  const assetTitleMap = new Map<number, string>();
  for (const a of result.slideAssets || []) {
    const t = String(a.title || '').trim();
    if (t) assetTitleMap.set(a.slide, t);
  }

  const grouped = new Map<number, typeof result.segments>();
  for (const seg of result.segments) {
    const slideNum = Math.min(Math.max(seg.slide || 1, 1), slideCount);
    const list = grouped.get(slideNum);
    if (list) list.push(seg);
    else grouped.set(slideNum, [seg]);
  }

  const lines: string[] = [];
  lines.push(lecture.title);
  const metaParts: string[] = [];
  if (lecture.course) metaParts.push(`المادة: ${lecture.course}`);
  metaParts.push(`عدد ${isTopics ? 'المحاور' : 'السلايدات'}: ${slideCount}`);
  if (hasAudio && result.duration > 0) {
    metaParts.push(`المدة: ${formatTime(result.duration)}`);
  }
  lines.push(metaParts.join(' · '));
  lines.push('');

  const divider = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
  const orderedSlides = Array.from(grouped.keys()).sort((a, b) => a - b);
  for (const slideNum of orderedSlides) {
    const segs = grouped.get(slideNum);
    if (!segs?.length) continue;
    const title = summaryTitleMap.get(slideNum) || assetTitleMap.get(slideNum) || '';
    const heading = title ? `${unit} ${slideNum}: ${title}` : `${unit} ${slideNum}`;
    lines.push(divider);
    lines.push(heading);
    lines.push(divider);

    for (const seg of segs) {
      const text = String(seg.text || '').trim();
      if (!text) continue;
      const timeTag = hasAudio ? `[${formatTime(seg.start)}] ` : '';
      const star = seg.important ? '⭐ ' : '';
      const reason = seg.important && seg.why ? ` (${seg.why})` : '';
      lines.push(`${timeTag}${star}${text}${reason}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export function buildShareSummary(lecture: LectureDetail): string {
  const result = lecture.result;
  if (!result) return lecture.title;

  const isTopics = result.sectionMode === 'topics';
  const unit = isTopics ? 'محور' : 'سلايد';
  const lines: string[] = [];

  lines.push(`*${lecture.title}*`);
  const metaParts: string[] = [];
  if (lecture.course) metaParts.push(lecture.course);
  metaParts.push(`${result.slideCount} ${isTopics ? 'محاور' : 'سلايد'}`);
  lines.push(metaParts.join(' · '));
  lines.push('');

  if (result.overview) {
    lines.push('*نظرة عامة:*');
    lines.push(result.overview);
    lines.push('');
  }

  const summaries = (result.slideSummaries || []).slice(0, 15);
  if (summaries.length > 0) {
    lines.push(isTopics ? '*ملخص المحاور:*' : '*أهم النقاط:*');
    for (const s of summaries) {
      const heading = s.title ? `*${unit} ${s.slide}: ${s.title}*` : `*${unit} ${s.slide}*`;
      lines.push(heading);
      if (s.takeaway) {
        lines.push(`— ${s.takeaway}`);
      }
      for (const b of s.bullets.slice(0, 3)) {
        lines.push(`• ${b}`);
      }
      if (s.examTip) {
        lines.push(`• تنبيه للامتحان: ${s.examTip}`);
      }
      lines.push('');
    }
  } else {
    const important = result.segments.filter((s) => s.important).slice(0, 10);
    if (important.length > 0) {
      lines.push('*نقاط مهمة للامتحان:*');
      for (const seg of important) {
        lines.push(`• (${unit} ${seg.slide}) ${seg.text}`);
      }
    }
  }

  return lines.join('\n').trim();
}

export function downloadLectureMarkdown(lecture: LectureDetail): void {
  const md = buildLectureMarkdown(lecture);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const safeName = lecture.title
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
    .slice(0, 80) || 'lecture-notes';
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
