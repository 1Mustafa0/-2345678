const { spawn } = require('child_process');
const path = require('path');

function run(cmd, args, wantErr = false) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) =>
      reject(new Error(e.code === 'ENOENT' ? `${cmd} مش متسطّب على الجهاز` : e.message))
    );
    p.on('close', (code) =>
      code === 0 ? resolve(wantErr ? err : out) : reject(new Error(`${cmd} فشل: ${err.slice(-400)}`))
    );
  });
}

// Playback copy: small mono mp3, untouched sound.
async function toSpeechMp3(input, output) {
  await run('ffmpeg', ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '22050', '-b:a', '48k', output]);
}

// Copy used only for transcription: cut rumble/hiss, reduce noise, and lift quiet (far-away) speech.
async function toCleanMp3(input, output) {
  await run('ffmpeg', [
    '-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000',
    '-af', 'highpass=f=80,lowpass=f=7500,afftdn=nf=-30,dynaudnorm=f=200:g=15',
    '-b:a', '64k', output,
  ]);
}

async function duration(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(out.trim()) || 0;
}

// Midpoints of silent gaps (seconds).
async function silenceMidpoints(file) {
  const log = await run(
    'ffmpeg',
    ['-i', file, '-af', 'silencedetect=noise=-35dB:d=0.6', '-f', 'null', '-'],
    true
  );
  const mids = [];
  let start = null;
  for (const m of log.matchAll(/silence_(start|end): ([\d.]+)/g)) {
    if (m[1] === 'start') start = parseFloat(m[2]);
    else if (start !== null) mids.push((start + parseFloat(m[2])) / 2), (start = null);
  }
  return mids;
}

/** Pure: choose cut points near every `target` seconds, preferring silent gaps so words are never cut. */
function planCuts(total, mids, target = 600) {
  const cuts = [0];
  let pos = 0;
  while (total - pos > target * 1.2) {
    const near = mids
      .filter((m) => m >= pos + target * 0.8 && m <= pos + target * 1.2)
      .sort((a, b) => Math.abs(a - pos - target) - Math.abs(b - pos - target))[0];
    pos = near !== undefined ? near : pos + target;
    cuts.push(pos);
  }
  cuts.push(total);
  return cuts;
}

// Whisper API accepts <= 25MB per request -> pieces of ~10 minutes, cut inside silences.
async function splitChunks(input, dir, total, target = 600) {
  const cuts = planCuts(total, await silenceMidpoints(input), target);
  const pieces = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const file = path.join(dir, `chunk_${String(i).padStart(3, '0')}.mp3`);
    await run('ffmpeg', [
      '-y', '-ss', String(cuts[i]), '-t', String(cuts[i + 1] - cuts[i]), '-i', input,
      '-c:a', 'libmp3lame', '-b:a', '64k', file,
    ]);
    pieces.push({ file, offset: cuts[i], length: cuts[i + 1] - cuts[i] });
  }
  return pieces;
}

module.exports = { toSpeechMp3, toCleanMp3, duration, splitChunks, planCuts };
