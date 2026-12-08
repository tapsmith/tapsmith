#!/usr/bin/env node
// Ask a Gemini model to judge voiceover takes by ear (accent, age, naturalness,
// artifacts, similarity to a reference). Dev aid only; the verdict is advisory.
//   node judge-vo.mjs --ref vo/ref.mp3 a.wav b.wav …
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
if (existsSync(join(HERE, '.env'))) process.loadEnvFile(join(HERE, '.env'));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv.splice(i, 2)[1] : d; };
const REF = opt('ref', null), MODEL = opt('model', 'gemini-3.1-pro-preview');
const BRIEF = opt('brief', 'narrator for a 90-second developer-tool product film: a youngish (mid-20s to early-30s) British man, natural southern English accent, relaxed, warm, conversational and quietly confident, not salesy or announcer-like');
const files = argv;
const part = (f) => ({ inline_data: { mime_type: extname(f) === '.mp3' ? 'audio/mpeg' : 'audio/wav', data: readFileSync(f).toString('base64') } });
const parts = [{ text: `You are a casting director listening to voiceover takes. The brief: ${BRIEF}.` }];
if (REF) parts.push({ text: 'REFERENCE (the voice the client liked before):' }, part(REF));
files.forEach((f, i) => parts.push({ text: `TAKE ${i + 1} (${f}):` }, part(f)));
parts.push({ text: `For each take give: perceived accent, perceived age, gender, naturalness 1-10 (does it sound like a real person or synthetic), delivery vs the brief 1-10, any audible artifacts (glitches, odd stresses, mispronunciations, robotic prosody, clipped words, wrong pacing)${REF ? ', similarity to the reference 1-10' : ''}. Be blunt and specific, quoting the words where problems occur. Then rank the takes best to worst for the brief.` });
const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
  method: 'POST', headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'content-type': 'application/json' },
  body: JSON.stringify({ contents: [{ parts }] }),
});
const j = await res.json();
console.log(j.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? JSON.stringify(j).slice(0, 800));
