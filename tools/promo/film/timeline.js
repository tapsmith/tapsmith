// ─── The film's clock ───
// Single source of truth for timing, shared by the picture (scenes/*.js) and the
// sound (score.py reads the cue sheet that render.mjs exports from the page).
// Scene boundaries sit on bar lines of the 120 BPM score (one bar = 2.0 s), and
// each voiceover segment starts a beat or two into its scene.
window.TL = {
  FPS: 30,
  DUR: 89.0,
  BPM: 120,
  BEAT: 2.0,             // the mark locks on this downbeat, then the VO names it
  VO: { '2a': 2.2, '2b': 6.55, '3': 18.55, '4': 28.6, '5': 38.5,
        '7': 48.5, '6': 60.5, '9': 78.3 },
  S: {
    turn:    [0, 7.0],
    code:    [6.2, 18.45],
    ui:      [18, 28],
    pick:    [28, 38],
    multi:   [38, 48],
    trace:   [48, 60],
    mcp:     [60, 78],     // the climax: the agent uses everything just shown
    outro:   [78, 89],
  },
};

// Absolute time a VO word starts (or ends with which='e'). `nth` picks among repeats.
window.W = function (seg, word, which = 's', nth = 0) {
  const words = window.VOW[seg];
  let k = 0;
  for (const w of words) {
    if (w.w.toLowerCase().replace(/[^a-z0-9-]/g, '').startsWith(word.toLowerCase())) {
      if (k++ === nth) return window.TL.VO[seg] + w[which];
    }
  }
  throw new Error(`VO word not found: ${seg}/${word}`);
};

// Sound cues registered by scenes at build time (deterministic): {t, kind, ...}.
window.CUES = [];
window.cue = (t, kind, opts = {}) => { window.CUES.push({ t: +t.toFixed(4), kind, ...opts }); };
