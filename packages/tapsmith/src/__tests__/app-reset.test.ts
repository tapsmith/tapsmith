import { describe, expect, it } from 'vitest';
import {
  appResetAction,
  appResetPolicyEquals,
  describeAction,
  foldBackCapabilities,
  forgetBuildCapabilities,
  KEPT_SCREENS_HINT,
  parseHooksMarker,
  resetKeptScreens,
  resolveAppResetPolicy,
  routeDeepLink,
  satisfies,
  warmResetTarget,
  type AppResetPolicy,
  type ResetCapabilities,
  type AppResetReport,
} from '../app-reset.js';

const base = { rootDir: '/proj' };

describe('resolveAppResetPolicy', () => {
  it('defaults to clear · per file with no hooks (today\'s behaviour, zero config)', () => {
    expect(resolveAppResetPolicy(undefined, base)).toEqual({ mode: 'clear', scope: 'file', clearUntilHooks: true });
  });

  it('a configured reset deep link makes auto resolve to warm · per file', () => {
    expect(resolveAppResetPolicy(undefined, { ...base, resetAppDeepLink: 'app:///__reset' }))
      .toEqual({ mode: 'warm', scope: 'file' });
  });

  it('detected in-app hooks make auto resolve to warm · per file', () => {
    // Per-test isolation is an explicit opt-in (appResetScope: 'test') —
    // even warm resets cost ~1-2 s each, which roughly doubled suite time
    // when auto defaulted to per-test.
    expect(resolveAppResetPolicy(undefined, base, { hooksDetected: true }))
      .toEqual({ mode: 'warm', scope: 'file' });
  });

  it('an explicit per-test scope opts a scope into warm per-test resets', () => {
    const p = resolveAppResetPolicy(undefined, { ...base, appResetScope: 'test' }, { hooksDetected: true });
    expect(p).toEqual({ mode: 'warm', scope: 'test' });
  });

  it('appState keeps auto isolation per file — restore and clear are cold, not warm', () => {
    expect(resolveAppResetPolicy({ appState: 'auth.tar.gz' }, base, { hooksDetected: true }))
      .toEqual({ mode: 'warm', scope: 'file', appState: '/proj/auth.tar.gz' });
    expect(resolveAppResetPolicy({ appState: '' }, base, { hooksDetected: true }))
      .toEqual({ mode: 'warm', scope: 'file', appState: '' });
  });

  it('an explicit cold mode keeps auto isolation per file even with hooks detected', () => {
    expect(resolveAppResetPolicy(undefined, { ...base, appReset: 'clear' }, { hooksDetected: true }))
      .toEqual({ mode: 'clear', scope: 'file' });
  });

  it('explicit mode and scope win over auto', () => {
    expect(resolveAppResetPolicy(undefined, { ...base, appReset: 'restart', appResetScope: 'test' }, { hooksDetected: true }))
      .toEqual({ mode: 'restart', scope: 'test' });
    // 'none' never resets, so its auto scope stays the per-file default.
    expect(resolveAppResetPolicy(undefined, { ...base, appReset: 'none' }, { hooksDetected: true }))
      .toEqual({ mode: 'none', scope: 'file' });
  });

  it('resolves a relative appState against rootDir and keeps "" as clear', () => {
    expect(resolveAppResetPolicy({ appState: './auth.tar.gz' }, base).appState).toBe('/proj/auth.tar.gz');
    expect(resolveAppResetPolicy({ appState: '/abs/auth.tar.gz' }, base).appState).toBe('/abs/auth.tar.gz');
    expect(resolveAppResetPolicy({ appState: '' }, base).appState).toBe('');
    expect(resolveAppResetPolicy({}, base).appState).toBeUndefined();
  });
});

describe('appResetAction', () => {
  it('appState takes precedence over mode', () => {
    expect(appResetAction({ mode: 'warm', scope: 'test', appState: '/a.tar.gz' })).toEqual({ kind: 'restore', archive: '/a.tar.gz' });
    expect(appResetAction({ mode: 'warm', scope: 'test', appState: '' })).toEqual({ kind: 'clear' });
    expect(appResetAction({ mode: 'warm', scope: 'test' })).toEqual({ kind: 'warm' });
  });
});

describe('satisfies', () => {
  const p = (mode: AppResetPolicy['mode'], appState?: string): AppResetPolicy => ({ mode, scope: 'file', ...(appState !== undefined ? { appState } : {}) });

  it('clear satisfies every mode-only policy', () => {
    for (const want of ['clear', 'restart', 'warm', 'none'] as const) {
      expect(satisfies(p('clear'), p(want))).toBe(true);
    }
  });

  it('restart and warm satisfy themselves and none, not clear or each other', () => {
    expect(satisfies(p('restart'), p('restart'))).toBe(true);
    expect(satisfies(p('restart'), p('none'))).toBe(true);
    expect(satisfies(p('restart'), p('clear'))).toBe(false);
    expect(satisfies(p('restart'), p('warm'))).toBe(false);
    expect(satisfies(p('warm'), p('warm'))).toBe(true);
    expect(satisfies(p('warm'), p('none'))).toBe(true);
    expect(satisfies(p('warm'), p('clear'))).toBe(false);
  });

  it('none satisfies only none', () => {
    expect(satisfies(p('none'), p('none'))).toBe(true);
    expect(satisfies(p('none'), p('restart'))).toBe(false);
  });

  it('a restore satisfies only the identical archive; clear never satisfies a restore', () => {
    expect(satisfies(p('clear', '/a.tar.gz'), p('clear', '/a.tar.gz'))).toBe(true);
    expect(satisfies(p('clear', '/a.tar.gz'), p('clear', '/b.tar.gz'))).toBe(false);
    expect(satisfies(p('clear'), p('clear', '/a.tar.gz'))).toBe(false);
    expect(satisfies(p('clear', '/a.tar.gz'), p('clear'))).toBe(false);
    expect(satisfies(p('clear', '/a.tar.gz'), p('none'))).toBe(true);
  });

  it('scope does not affect satisfaction', () => {
    expect(satisfies({ mode: 'clear', scope: 'file' }, { mode: 'clear', scope: 'test' })).toBe(true);
  });
});

describe('appResetPolicyEquals / describeAction', () => {
  it('compares all three fields', () => {
    expect(appResetPolicyEquals({ mode: 'clear', scope: 'file' }, { mode: 'clear', scope: 'file' })).toBe(true);
    expect(appResetPolicyEquals({ mode: 'clear', scope: 'file' }, { mode: 'clear', scope: 'test' })).toBe(false);
    expect(appResetPolicyEquals({ mode: 'clear', scope: 'file', appState: '' }, { mode: 'clear', scope: 'file' })).toBe(false);
    expect(appResetPolicyEquals(undefined, undefined)).toBe(true);
    expect(appResetPolicyEquals(undefined, { mode: 'clear', scope: 'file' })).toBe(false);
  });

  it('labels the effective action', () => {
    expect(describeAction({ mode: 'clear', scope: 'file' })).toBe('App reset (clear)');
    expect(describeAction({ mode: 'warm', scope: 'test', appState: '/x/auth.tar.gz' })).toBe('App reset (restore auth.tar.gz)');
  });
});

describe('start route (appResetRoute, PILOT-1064)', () => {
  it('rides on the resolved policy and takes part in equality, not satisfaction', () => {
    const p = resolveAppResetPolicy(undefined, { ...base, appResetRoute: '/settings' }, { hooksDetected: true });
    expect(p).toEqual({ mode: 'warm', scope: 'file', route: '/settings' });
    expect(appResetPolicyEquals(p, { mode: 'warm', scope: 'file' })).toBe(false);
    expect(appResetPolicyEquals(p, { mode: 'warm', scope: 'file', route: '/settings' })).toBe(true);
    // The state is what a prepared device must match; the route is one navigation away.
    expect(satisfies({ mode: 'warm', scope: 'file' }, p)).toBe(true);
  });

  it('names the route in the trace label, except when nothing resets', () => {
    expect(describeAction({ mode: 'warm', scope: 'test', route: '/settings' })).toBe('App reset (warm → /settings)');
    expect(describeAction({ mode: 'clear', scope: 'file', appState: '/x/a.tar.gz', route: '/p' })).toBe('App reset (restore a.tar.gz → /p)');
    expect(describeAction({ mode: 'none', scope: 'file', route: '/p' })).toBe('App reset (none)');
  });

  it('turns a route into the warm reset\'s in-app path', () => {
    expect(warmResetTarget('/settings?tab=2', undefined)).toBe('/settings?tab=2');
    expect(warmResetTarget('app:///settings', 'app:///')).toBe('/settings');
    expect(warmResetTarget('app://settings', 'app://')).toBe('/settings');
    expect(warmResetTarget('exp://h:8081/--/a/b', 'exp://h:8081/--/')).toBe('/a/b');
    expect(warmResetTarget('exp://h:8081/--/a', 'exp://h:8081/--')).toBe('/a');
    expect(warmResetTarget('app:///', 'app:///')).toBe('/');
    expect(warmResetTarget('other:///settings', 'app:///')).toBeUndefined();
    expect(warmResetTarget('app:///settings', undefined)).toBeUndefined();
  });

  it('builds the deep link that opens a route the way the daemon joins reset links', () => {
    expect(routeDeepLink('/settings', 'app:///')).toBe('app:///settings');
    expect(routeDeepLink('/settings', 'app://')).toBe('app://settings');
    expect(routeDeepLink('/a?b=1', 'exp://h:8081/--')).toBe('exp://h:8081/--/a?b=1');
    expect(routeDeepLink('/', 'app:///')).toBe('app:///');
    expect(routeDeepLink('https://x.test/a', undefined)).toBe('https://x.test/a');
    expect(routeDeepLink('/settings', undefined)).toBeUndefined();
  });
});

describe('parseHooksMarker', () => {
  it('ignores fields it does not know', () => {
    const m = parseHooksMarker('<node label="tapsmith-hooks:1;epoch=3;future=x;url=app:///" />');
    expect(m).toEqual({ version: 1, epoch: 3, urlPrefix: 'app:///' });
  });

  it('reads whether the hooks remount the app on every reset', () => {
    expect(parseHooksMarker('<node label="tapsmith-hooks:1;epoch=3;url=app:///;remount=1" />'))
      .toEqual({ version: 1, epoch: 3, urlPrefix: 'app:///', remount: true });
    expect(parseHooksMarker('<node label="tapsmith-hooks:1;epoch=3;url=app:///;remount=0" />')).not.toHaveProperty('remount');
  });

  it('reads the boot token and the persisted write count', () => {
    expect(parseHooksMarker('<node label="tapsmith-hooks:1;epoch=3;boot=c0ffee42;url=app:///;writes=5" />'))
      .toEqual({ version: 1, epoch: 3, boot: 'c0ffee42', urlPrefix: 'app:///', writes: 5 });
    // A malformed count is no count: the app then reports no writes.
    expect(parseHooksMarker('<node label="tapsmith-hooks:1;epoch=3;url=app:///;writes=-1" />')).not.toHaveProperty('writes');
    expect(parseHooksMarker('<node label="tapsmith-hooks:1;epoch=3;url=app:///;writes=" />')).not.toHaveProperty('writes');
  });

  it('parses the Android text attribute and the iOS label attribute', () => {
    expect(parseHooksMarker('<node text="tapsmith-hooks:1;epoch=4;url=myapp:///" class="android.widget.TextView"/>'))
      .toEqual({ version: 1, epoch: 4, urlPrefix: 'myapp:///' });
    expect(parseHooksMarker('<XCUIElementTypeStaticText label="tapsmith-hooks:1;epoch=7;url=exp://10.0.0.5:8081/--/" />'))
      .toEqual({ version: 1, epoch: 7, urlPrefix: 'exp://10.0.0.5:8081/--/' });
  });

  it('decodes XML escapes and percent-encoded errors', () => {
    const m = parseHooksMarker('<node text="tapsmith-hooks:1;epoch=2;url=a:///;err=AsyncStorage%20failed%3A%20boom&amp;x"/>');
    expect(m).toEqual({ version: 1, epoch: 2, urlPrefix: 'a:///', error: 'AsyncStorage failed: boom&x' });
  });

  it('returns undefined for missing or malformed markers', () => {
    expect(parseHooksMarker('<node text="hello"/>')).toBeUndefined();
    expect(parseHooksMarker('<node text="tapsmith-hooks:1;url=x"/>')).toBeUndefined();
    expect(parseHooksMarker('<node text="tapsmith-hooks:abc;epoch=1"/>')).toBeUndefined();
  });

  it('treats an unknown protocol version as no marker', () => {
    expect(parseHooksMarker('<node text="tapsmith-hooks:2;epoch=3;url=a:///"/>')).toBeUndefined();
    expect(parseHooksMarker('<node text="tapsmith-hooks:0;epoch=3;url=a:///"/>')).toBeUndefined();
  });
});

describe('forgetBuildCapabilities', () => {
  it('forgets what described the old build and keeps what describes the device and daemon', () => {
    const caps: ResetCapabilities = {
      hooksDetected: true,
      hooksUrlPrefix: 'old:///',
      hooksRemount: true,
      daemonWaitsForRender: true,
      isPhysical: false,
      appStateKeep: { noWrites: true, writingKeeps: 3, daemonCannotKeep: true },
    };
    forgetBuildCapabilities(caps);
    expect(caps).toEqual({ daemonWaitsForRender: true, isPhysical: false, appStateKeep: { daemonCannotKeep: true } });
  });

  it('drops appStateKeep altogether when nothing in it is left', () => {
    const caps: ResetCapabilities = { appStateKeep: { noWrites: true } };
    forgetBuildCapabilities(caps);
    expect(caps).toEqual({});
  });
});

describe('foldBackCapabilities', () => {
  it('takes the child\'s capabilities as they ended, so what a reinstall forgot stays forgotten', () => {
    const store: ResetCapabilities = { hooksDetected: true, hooksUrlPrefix: 'old:///', appStateKeep: { noWrites: true } };
    // The child was seeded from the store, then reinstalled a new build.
    foldBackCapabilities(store, { daemonWaitsForRender: true });
    expect(store).toEqual({ daemonWaitsForRender: true });
  });

  it('keeps the store object, which callers hold on to', () => {
    const store: ResetCapabilities = {};
    const same = store;
    foldBackCapabilities(store, { hooksDetected: true });
    expect(same).toBe(store);
    expect(store).toEqual({ hooksDetected: true });
  });
});

describe('resetKeptScreens', () => {
  const report = (over: Partial<AppResetReport>): AppResetReport => ({
    policy: { mode: 'warm', scope: 'test' }, origin: 'inline', modeUsed: 'warm', fellBack: false, durationMs: 1, steps: [], ...over,
  });

  it('is true after an in-app reset in an app whose hooks do not remount it', () => {
    expect(resetKeptScreens([{ report: report({ inAppReset: true }), capabilities: { hooksDetected: true } }])).toBe(true);
    // Hooks from before the remount field (no `hooksRemount` read at all).
    expect(resetKeptScreens([{ report: report({ inAppReset: true }) }])).toBe(true);
  });

  it('is false when the hooks remount the app, or the reset relaunched or cleared it', () => {
    expect(resetKeptScreens([{ report: report({ inAppReset: true }), capabilities: { hooksRemount: true } }])).toBe(false);
    expect(resetKeptScreens([{ report: report({}) }])).toBe(false);
    expect(resetKeptScreens([{ report: report({ modeUsed: 'clear' }) }])).toBe(false);
  });

  it('flags a group when any one device kept its screens', () => {
    expect(resetKeptScreens([
      { report: report({ inAppReset: true }), capabilities: { hooksRemount: true } },
      { report: report({ inAppReset: true }), capabilities: { hooksRemount: false } },
    ])).toBe(true);
  });

  it('answers for a reset satisfied by a preparation that says how it left the app', () => {
    const prepared = (inAppReset: boolean) => report({
      origin: 'prepared', satisfiedBy: { policy: { mode: 'warm', scope: 'file' }, preparedAt: 1, durationMs: 1, source: 'background preparation', inAppReset },
    });
    expect(resetKeptScreens([{ report: prepared(true) }])).toBe(true);
    expect(resetKeptScreens([{ report: prepared(true), capabilities: { hooksRemount: true } }])).toBe(false);
    expect(resetKeptScreens([{ report: prepared(false) }])).toBe(false);
  });

  it('says nothing when no reset ran (a prepared device, or none)', () => {
    expect(resetKeptScreens([{ report: report({ origin: 'prepared' }) }])).toBeUndefined();
    expect(resetKeptScreens([{ report: report({ origin: 'skipped', modeUsed: 'none' }) }])).toBeUndefined();
    expect(resetKeptScreens([])).toBeUndefined();
  });

  it('keeps the hint short enough for an MCP warning line', () => {
    expect(KEPT_SCREENS_HINT.length).toBeLessThan(500);
  });
});
