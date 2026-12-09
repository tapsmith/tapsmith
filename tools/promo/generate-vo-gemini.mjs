#!/usr/bin/env node
// Voiceover via Gemini 3.8 text-to-speech (the interactions API):
//   vo/lines.txt -> vo/seg<n>.wav
//
//   node generate-vo-gemini.mjs                    every segment
//   node generate-vo-gemini.mjs 3 4                only these segments
//   --voice <id>     prebuilt name, library id (en-gb-…) or a designed voice_… id   (default: VOICE below)
//   --style "<s>"    short turn-level delivery note (speech_metadata.style)          (default: STYLE below)
//   --takes N        keep N takes as seg<n>.take<k>.wav (pick one by hand, copy to seg<n>.wav)
//   --out dir        output folder (default vo)
//   --text "…"       one-off line -> <out>/segtest.wav
//
// GEMINI_API_KEY comes from the environment or tools/promo/.env (git-ignored).
// Per the 3.8 docs, the transcript is read verbatim, delivery lives in a short
// `style` string (long persona blocks cause voice drift), and the accent comes
// from the voice itself, not the prompt. Inline tags such as <short pause> are
// allowed in the text. Output is 24 kHz mono WAV; edges are trimmed of silence.
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(HERE, '.env'))) process.loadEnvFile(join(HERE, '.env'));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv.splice(i, 2)[1] : d; };

// The narrator: a library voice, 22, Winchester English (auditioned Dec 2026 against
// six other en-GB male library voices and three designed voices).
const VOICE = opt('voice', 'en-gb-podcaster-4');
const STYLE = opt('style', 'relaxed, warm and conversational, quietly confident');
const MODEL = opt('model', 'gemini-3.8-flash-tts');
const OUT = join(HERE, opt('out', 'vo'));
const TAKES = Number(opt('takes', 1));
const ONE = opt('text', null);
const key = process.env.GEMINI_API_KEY;
if (!key) { console.error('GEMINI_API_KEY is not set'); process.exit(2); }
mkdirSync(OUT, { recursive: true });

async function tts(text) {
  const content = { type: 'text', text };
  if (STYLE) content.annotations = [{ type: 'speech_metadata', style: STYLE }];
  const body = {
    model: MODEL,
    input: [{ type: 'user_input', content: [content] }],
    response_format: { type: 'audio', mime_type: 'audio/wav', sample_rate: 24000 },
    generation_config: { speech_config: [{ voice: VOICE }] },
  };
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const txt = await res.text();
    if (res.ok) {
      const audio = findAudio(JSON.parse(txt));
      if (audio) return Buffer.from(audio, 'base64');
      if (attempt >= 3) throw new Error('no audio in response: ' + txt.slice(0, 600));
    } else if (attempt >= 3 || (res.status < 500 && res.status !== 429)) {
      throw new Error(`${res.status} ${txt.slice(0, 600)}`);
    }
    await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
  }
}
// The response nests the audio a few levels down; take the first long base64 `data` field.
function findAudio(o) {
  if (!o || typeof o !== 'object') return null;
  if (typeof o.data === 'string' && o.data.length > 1000) return o.data;
  for (const v of Object.values(o)) { const r = findAudio(v); if (r) return r; }
  return null;
}

function writeWav(wav, file) {
  const tmp = file + '.in.wav';
  writeFileSync(tmp, wav);
  // trim leading/trailing silence, keeping a little air at each end
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', tmp,
    '-af', 'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.04,areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.08,areverse',
    '-ar', '48000', file]);
  rmSync(tmp);
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString());
}

const lines = ONE ? [{ n: 'test', text: ONE }] : readFileSync(join(HERE, 'vo/lines.txt'), 'utf8').split('\n')
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => { const i = l.indexOf('|'); return { n: l.slice(0, i), text: l.slice(i + 1) }; });
const only = argv.filter((a) => !a.startsWith('--'));
await Promise.all(lines.filter(({ n }) => !only.length || only.includes(n)).map(async ({ n, text }) => {
  for (let k = 1; k <= TAKES; k++) {
    const f = join(OUT, TAKES > 1 ? `seg${n}.take${k}.wav` : `seg${n}.wav`);
    const d = writeWav(await tts(text), f);
    console.log(`${n}${TAKES > 1 ? ' take ' + k : ''}: ${d.toFixed(2)}s  ${VOICE}`);
  }
}));
