/**
 * `device.sendPush()` payloads: the typed, cross-platform push a
 * test writes, and the two forms the daemon delivers — an APNs payload for an
 * iOS simulator's `simctl push`, and the intent extras of the FCM message
 * Android apps receive from Google Play services.
 */

// ─── Types ───

/** A push notification for `device.sendPush()`. */
export interface PushNotification {
  /** The notification's title. */
  title?: string
  /** The notification's text. */
  body?: string
  /**
   * The app's own data: FCM data keys on Android, top-level payload keys
   * beside `aps` on iOS. Values are strings, as FCM requires; `JSON.stringify`
   * anything else.
   */
  data?: Record<string, string>
  /**
   * Extra APNs payload, deep-merged over the one built from the fields above,
   * e.g. `{ aps: { badge: 3, sound: 'default' } }`, or `{ body: {...} }` for
   * the data Expo's push service nests under `body`.
   */
  ios?: Record<string, unknown>
  /** Android-only parts of the FCM message. */
  android?: {
    /** The notification channel to post on (`android_channel_id`). */
    channelId?: string
    /**
     * Raw FCM message extras, set last so they override anything built
     * (e.g. `{ 'gcm.n.image': 'https://…' }`).
     */
    extras?: Record<string, string>
  }
}

// ─── Validation ───

/** Data keys FCM refuses, and `aps`, which would replace the APNs dictionary. */
const RESERVED_DATA_KEYS = new Set(['from', 'notification', 'message_type', 'collapse_key', 'aps']);
const RESERVED_DATA_PREFIXES = ['google.', 'gcm.'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireStringValues(record: unknown, name: string): asserts record is Record<string, string> {
  if (!isPlainObject(record)) throw new Error(`sendPush(): \`${name}\` must be an object of strings`);
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== 'string') {
      throw new Error(
        `sendPush(): ${name}.${key} must be a string, not ${value === null ? 'null' : typeof value}. `
        + 'Push data values are strings (FCM carries nothing else); JSON.stringify anything structured.',
      );
    }
  }
}

/** Throw a clear error for a push the platforms could not carry. */
export function validatePush(push: PushNotification): void {
  if (!isPlainObject(push)) {
    throw new Error('sendPush() needs a notification object, e.g. { title: "Order shipped", body: "Arrives Friday" }');
  }
  for (const field of ['title', 'body'] as const) {
    if (push[field] !== undefined && typeof push[field] !== 'string') {
      throw new Error(`sendPush(): \`${field}\` must be a string`);
    }
  }
  if (push.data !== undefined) {
    requireStringValues(push.data, 'data');
    for (const key of Object.keys(push.data)) {
      if (key === '') throw new Error('sendPush(): `data` has an empty key');
      if (RESERVED_DATA_KEYS.has(key) || RESERVED_DATA_PREFIXES.some((p) => key.startsWith(p))) {
        throw new Error(
          `sendPush(): data key "${key}" is reserved (FCM refuses "from", "notification", "message_type", `
          + '"collapse_key" and keys starting with "google." or "gcm."; "aps" is the APNs dictionary). '
          + 'Use another key, or set raw message fields through `ios` or `android.extras`.',
        );
      }
    }
  }
  if (push.ios !== undefined && !isPlainObject(push.ios)) {
    throw new Error('sendPush(): `ios` must be an object (extra APNs payload)');
  }
  if (push.android !== undefined) {
    if (!isPlainObject(push.android)) throw new Error('sendPush(): `android` must be an object');
    if (push.android.channelId !== undefined && typeof push.android.channelId !== 'string') {
      throw new Error('sendPush(): android.channelId must be a string');
    }
    if (push.android.extras !== undefined) requireStringValues(push.android.extras, 'android.extras');
  }
}

// ─── Payloads ───

/** Whether the push shows a notification (it has a title or a body). */
function hasAlert(push: PushNotification): boolean {
  return push.title !== undefined || push.body !== undefined;
}

function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = out[key];
    // defineProperty keeps an own `__proto__` key (from JSON.parse) as data.
    Object.defineProperty(out, key, {
      value: isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * The APNs payload: `aps.alert` from the title and body, or
 * `content-available` (a background push) when there is neither; the data
 * keys beside `aps`; then `ios` merged over it all.
 */
export function apnsPayload(push: PushNotification): Record<string, unknown> {
  const alert: Record<string, string> = {};
  if (push.title !== undefined) alert.title = push.title;
  if (push.body !== undefined) alert.body = push.body;
  const aps = hasAlert(push) ? { alert } : { 'content-available': 1 };
  const payload: Record<string, unknown> = { aps, ...push.data };
  return push.ios ? deepMerge(payload, push.ios) : payload;
}

/**
 * The FCM message's intent extras, as Google Play services delivers them: the
 * message metadata, the `gcm.n.*` notification keys when the push has a title
 * or body (a data-only message otherwise), the data keys, then
 * `android.extras`. `messageId` must be unique per push: the Firebase SDK
 * drops a message whose id it has just seen.
 */
export function fcmExtras(push: PushNotification, messageId: string, sentAt: number): Record<string, string> {
  const extras: Record<string, string> = {
    'google.message_id': messageId,
    'google.sent_time': String(sentAt),
    'google.delivered_priority': 'high',
    'google.original_priority': 'high',
  };
  if (hasAlert(push)) {
    extras['gcm.n.e'] = '1';
    if (push.title !== undefined) extras['gcm.n.title'] = push.title;
    if (push.body !== undefined) extras['gcm.n.body'] = push.body;
  }
  if (push.android?.channelId !== undefined) extras['gcm.n.android_channel_id'] = push.android.channelId;
  return { ...extras, ...push.data, ...push.android?.extras };
}

/** The push as the trace's action row shows it. */
export function pushDetail(push: PushNotification): string {
  const text = push.title ?? push.body;
  if (text !== undefined) return JSON.stringify(text);
  const keys = Object.keys(push.data ?? {});
  return keys.length ? `background push (data: ${keys.join(', ')})` : 'background push';
}
