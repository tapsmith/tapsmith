// ─── Frame loop ───
// window.seekFrame(t) renders the exact frame for time t; render.mjs calls it
// once per sub-frame and screenshots the stage.
(function () {
  const { kf, P, clamp } = E;
  const scenesEl = document.getElementById('scenes');
  const backdrop = new E.Backdrop(document.getElementById('bg'));
  const grain = new E.Grain(document.getElementById('grain'));
  const fx = document.getElementById('fx').getContext('2d');
  const flash = document.getElementById('flash');
  const fade = document.getElementById('fade');

  for (const s of SCENES) {
    s.root = E.h('div', 'scene', scenesEl);
    s.root.id = 'sc-' + s.id;
    s.build(s.root);
  }

  // Global look: the backdrop's warmth/energy arc across the film.
  const B = TL.BEAT;
  const S = TL.S, OUT = S.outro[0];
  // the film opens in the dark on the mark assembling; warmth and the grid
  // arrive with the lock on BEAT
  function look(t) {
    return {
      t,
      warm: kf(t, [[0, 0.0], [B - 0.02, 0.0], [B + 0.4, 1, 'expo.out']]),
      energy: kf(t, [[0, 0.0], [B - 0.01, 0], [B + 0.2, 1, 'expo.out'], [B + 3, 0.55], [S.trace[0] + 2, 0.6], [S.mcp[0], 0.7], [OUT - 2, 0.9], [OUT + 0.2, 1.0], [TL.DUR - 2, 0.5]]),
      glow: kf(t, [[0, 0.0], [0.4, 0.1], [B, 1.0, 'power3.in'], [B + 1.2, 0.55, 'power2.out'], [S.ui[0], 0.45], [OUT, 0.5], [OUT + 0.3, 1, 'expo.out'], [OUT + 3, 0.7]]),
      grid: kf(t, [[0, 0], [B - 0.02, 0], [B + 0.5, 0.8, 'expo.out'], [S.ui[0] - 0.5, 0.8], [S.ui[0] + 0.5, 0.35], [OUT - 0.5, 0.35], [OUT, 0.8], [OUT + 0.5, 0.5]]),
      gx: 0.5, gy: kf(t, [[0, 0.45], [OUT, 0.42]]),
    };
  }
  // global flashes: [time, strength, color]
  const FLASHES = [[B, 0.5, '253,133,103'], [OUT, 0.4, '253,133,103']];

  window.seekFrame = async function (t) {
    const jobs = [];
    for (const s of SCENES) {
      const [a, b] = s.range;
      const on = t >= a && t < b;
      s.root.style.display = on ? '' : 'none';
      if (on) { const r = s.update(t); if (r && r.then) jobs.push(r); }
    }
    backdrop.draw(look(t));
    // particles
    fx.setTransform(1, 0, 0, 1, 0, 0);
    fx.clearRect(0, 0, 3840, 2160);
    fx.setTransform(2, 0, 0, 2, 0, 0);
    fx.globalCompositeOperation = 'lighter';
    E.drawParticles(fx, t);
    fx.globalCompositeOperation = 'source-over';
    // flash
    let fl = 0, col = '253,133,103';
    for (const [ft, st, c] of FLASHES) {
      const k = P(t, ft - 0.03, ft) * Math.exp(-Math.max(0, t - ft) * 5.5);
      if (k * st > fl) { fl = k * st; col = c; }
    }
    flash.style.background = `radial-gradient(ellipse at 50% 48%, rgba(${col},0.95) 0%, rgba(${col},0.35) 35%, rgba(${col},0) 75%)`;
    E.op(flash, fl);
    grain.draw(t, kf(t, [[0, 0.1], [B, 0.07], [TL.DUR, 0.07]]));
    E.op(fade, clamp(P(t, 0, 0.6) < 1 ? 1 - P(t, 0, 0.6) : 0) + P(t, TL.DUR - 1.2, TL.DUR - 0.1));
    await Promise.all(jobs);
    return true;
  };

  window.filmReady = (async () => {
    await document.fonts.ready;
    await Promise.all(SCENES.flatMap((s) => s.ready || []));
    return true;
  })();
})();
