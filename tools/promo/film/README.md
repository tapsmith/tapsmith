# The Tapsmith film

`tapsmith-promo.mp4`: 89 s, 1080p30, a Gemini TTS voiceover, an original score
and sound design generated in code, real UI-mode / trace footage at 2× source
resolution, and true motion blur.

The Dec 2026 cut reworked the Oct 2026 revamp after feedback that it opened too
negatively and read as AI-made. It opens on the mark assembling instead of a
problem montage and names no competitor; the YAML→TS morph and the eight-card
feature montage are gone; chapter cards are plain titles with no numbered
eyebrows or callout pills; the narration was rewritten in plain, concrete
sentences and re-voiced.

Order: mark → TypeScript test → UI mode → locator playground → multi-device →
trace viewer → MCP server → end card. The MCP scene comes last as the climax
("so your coding agent can use all of this too"), and its line ends on the
point that sets Tapsmith apart from AI test runners: CI runs the test the agent
wrote without a model. The score's open-hat lift runs under that scene.

## Voiceover

`vo/lines.txt` is the script (`id|text`). `generate-vo-gemini.mjs` voices it with
`gemini-3.8-flash-tts` through the interactions API (key: `GEMINI_API_KEY` in the
git-ignored `tools/promo/.env`). The narrator is the library voice
`en-gb-podcaster-4` (22, Winchester English), chosen over six other en-GB male
library voices and three designed voices. The 3.8 model reads the text
verbatim; delivery is one short `style` string, because long persona or
"director's notes" blocks make it drift (on 3.1-era prompts it read the notes
aloud). The accent comes from the voice, not the prompt.

```bash
node generate-vo-gemini.mjs --takes 3 --out vo-takes      # 3 takes of every line
node judge-vo.mjs --ref vo/seg5.wav vo-takes/seg6.take*.wav   # advisory: Gemini listens and ranks
cp vo-takes/seg6.take2.wav vo/seg6.wav                     # keep the pick
```

`judge-vo.mjs` asks Gemini 3.1 Pro to listen. Its rankings vary from run to run,
so run it more than once (in different take orders) before trusting a pick.
Also check the words: `film/vo-words.py` prints what Whisper heard in each
segment, which shows up dropped or changed words. The Sep 2026 ElevenLabs clips are in git
history; `generate-vo.mjs` (ElevenLabs) is still here. Sam's plan can't use library voices through the ElevenLabs API.

Everything is a pure function of time. `index.html` loads the scenes, and
`window.seekFrame(t)` renders the exact frame for any `t`. Any frame can be
rendered by any worker, in any order.

## Pipeline

```bash
cd tools/promo
npm install                                  # puppeteer-core, gsap (easing only), sharp
python3 -m venv venv && ./venv/bin/pip install numpy scipy soundfile faster-whisper pillow

./venv/bin/python film/vo-words.py           # only if vo/*.wav changed: word timings -> vo-words.json + vo-words.js
node film/render.mjs cues                    # sound cue sheet the scenes register -> film/cues.json
./venv/bin/python film/score.py              # -> film/music.wav + film/sfx.wav (~10 s)
node film/render.mjs full                    # adaptive 2–24 sub-frames x 2x supersampling, 5 workers -> film/frames/ (~12 min on an M1 Max)
film/assemble.sh                             # VO + ducked score + sfx, loudnorm -14 LUFS -> tapsmith-promo.mp4

# iteration
node film/render.mjs probe 18.2 52.5         # stills -> film/probe/p-<t>.jpg
node film/render.mjs strip 34 46 0.75        # contact sheet of a range
node film/render.mjs full --sub 1 --dsf 1 --out film/draft   # 2-minute draft of the whole film
film/assemble.sh audio                       # re-mix only
```

## Structure

| File | Role |
|---|---|
| `timeline.js` | Scene ranges, VO placement (`TL.VO`), `BEAT`, `W(seg, word, 's', nth)` = absolute time a VO word starts. Words match by prefix, so pass `nth` when an earlier word shares it (`W('6', 'runs', 's', 1)`: "also runs" comes first) |
| `vo-words.js` | Whisper word timings per VO segment: picture cuts land on spoken words |
| `engine.js` | Keyframe tracks, camera rig (`E.cam`), `Footage` (frame-exact video and path patches), particles, WebGL backdrop and grain, chapter cards |
| `brand.js` | Logo mark (three pieces), the vector Checkout phone screen (iOS and Android) |
| `scenes/*.js` | One file per scene. Each registers its sound cues with `cue(t, kind)` |
| `score.py` | 120 BPM score plus one synthesized sound per cue. Sections and chord plans follow `TL.S`, and each plan is asserted to fill its section, so keep scene boundaries on bar lines (even seconds) |
| `render.mjs` | Puppeteer renderer: probes, strips, cue export, sub-frame accumulation (sharp) |
| `assemble.sh` | Mix (sidechain-ducks the music under the VO) and encode |
| `clips/*.mp4` | 3200×2000 rebuilds of the recordings, from the same concat lists as `../clip-*.mp4`, so `../patch-table.js` still lines up frame for frame |

## Facts worth knowing

- The UI-mode clip shows real absolute paths in the Call tab. `Footage` covers
  them using `../patch-table.js`, with a one-frame dilation on each side.
  The hi-res clip is frame-aligned with `clip-ui.mp4` (PSNR ≈ 50 dB per frame),
  so the table still applies. If you re-cut the clip, regenerate the table.
- The raw 3200×2000 frames live in `../.stash/` (git-ignored). `clips/*.txt`
  are the concat lists that rebuild `clips/*.mp4` from them.
- When the scene camera zooms past full-bleed, `E.clampFocus` keeps the
  window's edges out of frame.
- The `font:` shorthand resets `font-variant-ligatures`, so `index.html`
  disables ligatures with `!important`. Otherwise JetBrains Mono turns `=>` into an arrow.
- Emoji are avoided on purpose: CI renders on Linux.
