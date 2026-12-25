/**
 * Side-by-side transcription benchmark script.
 * Tests the SAME audio clip across:
 *   - current model vs stronger model
 *   - current full prompt vs concise short prompt
 * Shows raw text BEFORE normalization, replacement pairs applied, text AFTER
 * normalization, wall-clock time, token usage, and estimated USD cost.
 *
 * Does NOT change any app defaults.
 *
 * Usage:
 *   npx tsx scripts/bench-transcribe.ts <audio-file> [options]
 *
 * Options:
 *   --model-current <id>   Current model (default: TRANSCRIBE_MODEL / GEMINI_MODEL)
 *   --model-strong <id>    Stronger model (default: gemini-helium, or gemini-4-hydrogen if current is gemini-helium)
 *   --language <auto|ar|en> Lecture language setting (default: auto)
 *   --slides <path>        Optional .txt or .json array of slide texts to build glossary via extractTerms
 *   --terms "<a, b, c>"    Optional explicit comma-separated glossary terms
 *   --context "<title>"    Optional lecture title/context hint
 *   --out <report.json>    Optional path to save full JSON comparison report
 *   --dry-run              Test prompts, glossary, and applyReplacementPairs without calling Gemini API
 *
 * Example (paid Pro comparison):
 *   npx tsx scripts/bench-transcribe.ts sample.mp3 --model-current gemini-3.5-flash-lite --model-strong gemini-4-neon --slides slideTexts.json --out bench.json
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import {
  applyReplacementPairs,
  buildPlainTranscriptionPrompt,
  buildShortTranscriptionPrompt,
  countGlossaryTerms,
  GEMINI_MODEL,
  normalizeEnglishTermsInSegments,
  TRANSCRIBE_MODEL,
} from '../server/lib/gemini.ts';
import { extractTerms } from '../server/lib/glossary.ts';
import type { LectureLanguage } from '../src/types/lecture.ts';

// Estimated USD pricing per 1M tokens for rough side-by-side comparison.
// Update these values to match your active billing tier / Google AI pricing page.
const ESTIMATED_PRICE_PER_1M: Record<
  string,
  { textInput: number; audioInput: number; output: number }
> = {
  'gemini-3.5-flash-lite': { textInput: 0.1, audioInput: 0.3, output: 0.4 },
  'gemini-helium': { textInput: 0.3, audioInput: 1.0, output: 2.5 },
  'gemini-4-hydrogen': { textInput: 0.5, audioInput: 1.25, output: 3.0 },
  'gemini-4-neon': { textInput: 1.25, audioInput: 2.5, output: 10.0 },
  'gemini-4-carbon': { textInput: 2.5, audioInput: 4.0, output: 15.0 },
};

interface UsageLike {
  total_input_tokens?: number;
  initial_input_tokens?: number;
  total_output_tokens?: number;
  total_thought_tokens?: number;
  input_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
}

interface BenchmarkRunResult {
  label: string;
  model: string;
  promptVariant: 'current' | 'short';
  promptChars: number;
  transcribeMs: number;
  normalizeMs: number;
  totalMs: number;
  rawText: string;
  normalizedText: string;
  rawWordCount: number;
  arabicCharRatioRaw: number;
  latinCharRatioRaw: number;
  arabicCharRatioAfter: number;
  latinCharRatioAfter: number;
  appliedPairs: Array<{ i: number; from: string; to: string }>;
  rejectedPairs: number;
  failedBatches: number;
  tokens: {
    inputTotal: number;
    inputAudio: number;
    inputText: number;
    output: number;
    thought: number;
  };
  estimatedCostUsd: number | null;
  error?: string;
}

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function inferMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.ogg' || ext === '.opus') return 'audio/ogg';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.webm') return 'audio/webm';
  return 'audio/mp3';
}

function extractUsage(usage: UsageLike | undefined, promptChars: number) {
  const inputTotal = Number(usage?.total_input_tokens ?? usage?.initial_input_tokens ?? 0);
  const output = Number(usage?.total_output_tokens ?? 0);
  const thought = Number(usage?.total_thought_tokens ?? 0);

  let inputAudio = 0;
  let inputText = 0;
  if (Array.isArray(usage?.input_tokens_by_modality)) {
    for (const entry of usage!.input_tokens_by_modality!) {
      const mod = String(entry?.modality || '').toLowerCase();
      const tok = Number(entry?.tokens || 0);
      if (mod.includes('audio')) inputAudio += tok;
      else inputText += tok;
    }
  } else if (inputTotal > 0) {
    // Fallback split when modality breakdown isn't returned.
    inputText = Math.min(inputTotal, Math.ceil(promptChars / 4));
    inputAudio = Math.max(0, inputTotal - inputText);
  }

  return { inputTotal, inputAudio, inputText, output, thought };
}

function estimateCostUsd(
  model: string,
  tokens: { inputAudio: number; inputText: number; output: number; thought: number }
): number | null {
  const price = ESTIMATED_PRICE_PER_1M[model];
  if (!price) return null;
  const cost =
    (tokens.inputText / 1_000_000) * price.textInput +
    (tokens.inputAudio / 1_000_000) * price.audioInput +
    ((tokens.output + tokens.thought) / 1_000_000) * price.output;
  return Number(cost.toFixed(6));
}

function scriptRatios(text: string): { arabic: number; latin: number } {
  const ar = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const en = (text.match(/[A-Za-z]/g) || []).length;
  const total = ar + en;
  if (!total) return { arabic: 0, latin: 0 };
  return {
    arabic: Number(((ar / total) * 100).toFixed(1)),
    latin: Number(((en / total) * 100).toFixed(1)),
  };
}

function loadSlideTexts(slidesPath: string | undefined): string[] {
  if (!slidesPath) return [];
  const raw = fs.readFileSync(slidesPath, 'utf8');
  if (slidesPath.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).filter(Boolean);
    }
  }
  return [raw];
}

function splitForNormalization(rawText: string): Array<{ text: string }> {
  const cleaned = rawText.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const sentences = cleaned
    .split(/(?<=[.?!؟!])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return (sentences.length ? sentences : [cleaned]).map((text) => ({ text }));
}

function runDryRunSelfTest(
  currentModel: string,
  strongModel: string,
  language: LectureLanguage,
  terms: string,
  contextHint: string
) {
  console.log('=== DRY RUN (no API calls made) ===');
  console.log(`GEMINI_MODEL=${GEMINI_MODEL}`);
  console.log(`TRANSCRIBE_MODEL=${TRANSCRIBE_MODEL}`);
  console.log(`compare: current=${currentModel} | strong=${strongModel} | lang=${language}`);
  console.log(`glossary: terms=${countGlossaryTerms(terms)} chars=${terms.length}`);

  const fullPrompt = buildPlainTranscriptionPrompt(language, terms, contextHint, false);
  const shortPrompt = buildShortTranscriptionPrompt(language, terms, contextHint);
  console.log(`\nCurrent prompt (${fullPrompt.length} chars):\n${fullPrompt}`);
  console.log(`\nShort prompt (${shortPrompt.length} chars):\n${shortPrompt}`);

  const sampleLine =
    'الموضوع ده مهم جداً في البريجنانسي واللاكتيشن، خصوصاً مع الفينايتوين لأن الـ teratogenicity بتزيد.';
  const testRes = applyReplacementPairs(
    sampleLine,
    [
      { from: 'البريجنانسي', to: 'الـ pregnancy' },
      { from: 'اللاكتيشن', to: 'الـ lactation' },
      { from: 'الفينايتوين', to: 'الـ phenytoin' },
      { from: 'كلمة مش موجودة', to: 'missing' },
    ],
    0
  );
  console.log('\n--- Replacement-pair unit check ---');
  console.log('BEFORE:', sampleLine);
  console.log('AFTER :', testRes.text);
  console.log('APPLIED :', testRes.applied);
  console.log('REJECTED:', testRes.rejected.map((r) => `${r.pair.from} (${r.reason})`));
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const audioFile = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1]?.startsWith('--') !== true);

  const modelCurrent = getArg(args, '--model-current') || TRANSCRIBE_MODEL;
  const defaultStrong = modelCurrent === 'gemini-helium' ? 'gemini-4-hydrogen' : 'gemini-helium';
  const modelStrong = getArg(args, '--model-strong') || defaultStrong;
  const rawLang = getArg(args, '--language') || 'auto';
  const language: LectureLanguage =
    rawLang === 'en' || rawLang === 'ar' || rawLang === 'auto' ? rawLang : 'auto';
  const slidesPath = getArg(args, '--slides');
  const explicitTerms = getArg(args, '--terms') || '';
  const contextHint = getArg(args, '--context') || '';
  const outPath = getArg(args, '--out');

  const slideTexts = loadSlideTexts(slidesPath);
  const terms = explicitTerms.trim() || (slideTexts.length ? extractTerms(slideTexts, 2400) : '');

  if (dryRun) {
    runDryRunSelfTest(modelCurrent, modelStrong, language, terms, contextHint);
    return;
  }

  if (!audioFile || !fs.existsSync(audioFile)) {
    console.error('Missing or invalid audio file.');
    console.error('Usage: npx tsx scripts/bench-transcribe.ts <audio-file> [--model-current ID] [--model-strong ID] [--language auto|ar|en] [--slides path] [--terms "..."] [--context "..."] [--out report.json] [--dry-run]');
    process.exit(1);
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error('GEMINI_API_KEY is not set in environment.');
    process.exit(1);
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const audioBuffer = fs.readFileSync(audioFile);
  const audioBase64 = audioBuffer.toString('base64');
  const mimeType = inferMime(audioFile);
  const normTerms = explicitTerms.trim() || (slideTexts.length ? extractTerms(slideTexts, 3200) : '');

  console.log('=== Transcription Benchmark ===');
  console.log(`Audio: ${audioFile} (${(audioBuffer.length / 1024).toFixed(1)} KB, ${mimeType})`);
  console.log(`Language: ${language} | Glossary terms: ${countGlossaryTerms(terms)} (${terms.length} chars)`);
  console.log(`Models: current=${modelCurrent} | strong=${modelStrong}`);
  console.log('Note: Cost values are estimates based on ESTIMATED_PRICE_PER_1M in scripts/bench-transcribe.ts.\n');

  const models = Array.from(new Set([modelCurrent, modelStrong]));
  const variants: Array<{ id: 'current' | 'short'; prompt: string }> = [
    { id: 'current', prompt: buildPlainTranscriptionPrompt(language, terms, contextHint, false) },
    { id: 'short', prompt: buildShortTranscriptionPrompt(language, terms, contextHint) },
  ];

  const results: BenchmarkRunResult[] = [];

  for (const model of models) {
    for (const variant of variants) {
      const label = `${model} | ${variant.id}`;
      console.log(`--- Running: ${label} (prompt=${variant.prompt.length} chars) ---`);
      const t0 = Date.now();
      try {
        const interaction = await ai.interactions.create({
          model,
          input: [
            { type: 'text', text: variant.prompt },
            { type: 'audio', mime_type: mimeType, data: audioBase64 },
          ],
          generation_config: { thinking_level: 'low' },
          store: false,
        });
        const transcribeMs = Date.now() - t0;
        const rawText = String(interaction.output_text || '').trim();
        const tokens = extractUsage(
          (interaction as { usage?: UsageLike }).usage,
          variant.prompt.length
        );
        const estimatedCostUsd = estimateCostUsd(model, tokens);

        const normStart = Date.now();
        const normSegments = splitForNormalization(rawText);
        const norm = await normalizeEnglishTermsInSegments(normSegments, slideTexts, {
          terms: normTerms,
          maxPasses: 2,
        });
        const normalizeMs = Date.now() - normStart;
        const normalizedText = norm.segments.map((s) => s.text).join(' ');

        const rawRatios = scriptRatios(rawText);
        const afterRatios = scriptRatios(normalizedText);

        const entry: BenchmarkRunResult = {
          label,
          model,
          promptVariant: variant.id,
          promptChars: variant.prompt.length,
          transcribeMs,
          normalizeMs,
          totalMs: transcribeMs + normalizeMs,
          rawText,
          normalizedText,
          rawWordCount: rawText.split(/\s+/).filter(Boolean).length,
          arabicCharRatioRaw: rawRatios.arabic,
          latinCharRatioRaw: rawRatios.latin,
          arabicCharRatioAfter: afterRatios.arabic,
          latinCharRatioAfter: afterRatios.latin,
          appliedPairs: norm.pairs,
          rejectedPairs: norm.rejectedPairs,
          failedBatches: norm.failedBatches,
          tokens,
          estimatedCostUsd,
        };
        results.push(entry);

        console.log(
          `Time: ${(transcribeMs / 1000).toFixed(2)}s transcribe + ${(normalizeMs / 1000).toFixed(2)}s normalize`
        );
        console.log(
          `Tokens: in=${tokens.inputTotal} (audio=${tokens.inputAudio}, text=${tokens.inputText}) out=${tokens.output} thought=${tokens.thought}`
        );
        console.log(
          `Est. Cost: ${estimatedCostUsd !== null ? `$${estimatedCostUsd.toFixed(5)}` : 'N/A (add model rate to ESTIMATED_PRICE_PER_1M)'}`
        );
        console.log(
          `Script ratio: raw ${rawRatios.arabic}% AR / ${rawRatios.latin}% EN -> after ${afterRatios.arabic}% AR / ${afterRatios.latin}% EN`
        );
        console.log(
          `Normalization: appliedPairs=${norm.appliedPairs} rejectedPairs=${norm.rejectedPairs} failedBatches=${norm.failedBatches}`
        );
        if (norm.pairs.length) {
          console.log(
            'Replacement pairs:',
            norm.pairs.map((p) => `"${p.from}" -> "${p.to}"`).join(', ')
          );
        }
        console.log('\n[RAW TEXT BEFORE NORMALIZATION]\n' + rawText);
        console.log('\n[TEXT AFTER NORMALIZATION]\n' + normalizedText + '\n');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`FAILED (${label}): ${msg}\n`);
        results.push({
          label,
          model,
          promptVariant: variant.id,
          promptChars: variant.prompt.length,
          transcribeMs: Date.now() - t0,
          normalizeMs: 0,
          totalMs: Date.now() - t0,
          rawText: '',
          normalizedText: '',
          rawWordCount: 0,
          arabicCharRatioRaw: 0,
          latinCharRatioRaw: 0,
          arabicCharRatioAfter: 0,
          latinCharRatioAfter: 0,
          appliedPairs: [],
          rejectedPairs: 0,
          failedBatches: 0,
          tokens: { inputTotal: 0, inputAudio: 0, inputText: 0, output: 0, thought: 0 },
          estimatedCostUsd: null,
          error: msg,
        });
      }
    }
  }

  console.log('=== SUMMARY TABLE ===');
  console.log(
    ['Run', 'Time(s)', 'Words', 'Raw EN%', 'After EN%', 'Pairs', 'Failed', 'Est.USD']
      .map((h) => h.padEnd(14))
      .join(' | ')
  );
  for (const r of results) {
    if (r.error) {
      console.log(`${r.label.padEnd(28)} | ERROR: ${r.error}`);
      continue;
    }
    console.log(
      [
        r.label.slice(0, 28).padEnd(28),
        (r.totalMs / 1000).toFixed(2).padEnd(14),
        String(r.rawWordCount).padEnd(14),
        `${r.latinCharRatioRaw}%`.padEnd(14),
        `${r.latinCharRatioAfter}%`.padEnd(14),
        `${r.appliedPairs.length}/${r.rejectedPairs}rej`.padEnd(14),
        String(r.failedBatches).padEnd(14),
        (r.estimatedCostUsd !== null ? `$${r.estimatedCostUsd.toFixed(5)}` : 'N/A').padEnd(14),
      ].join(' | ')
    );
  }

  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify({ audioFile, language, termsCount: countGlossaryTerms(terms), results }, null, 2));
    console.log(`\nSaved JSON report to: ${outPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
