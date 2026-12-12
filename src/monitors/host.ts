/** The only I/O in the headless program. Rust wakes the owner on an event, a reply or the
 * earliest deadline. A turn never waits on I/O and a sleeping service has no polling loop. */
import monitorMarks from './marks.json';

type Listener = (event: { payload: unknown }) => void;
type Timer = { run: () => void; due: number; repeat: number };
const timers = new Map<number, Timer>();
const events = new Map<string, Set<Listener>>();
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
const values = new Map<string, string>();
const output: unknown[] = [];
let sequence = 0;
let focused = false;
let hidden = true;
let online = true;

function timer(run: () => void, ms = 0, repeat = false) {
  const id = ++sequence;
  const delay = Number.isFinite(ms) ? Math.ceil(Math.max(0, ms)) : 0;
  timers.set(id, { run, due: Date.now() + delay, repeat: repeat ? Math.max(1, delay) : 0 });
  return id;
}

export { hostCall as invoke };
function hostCall(command: string, args: unknown = {}) {
  const id = ++sequence;
  output.push({ command, id, args });
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

export function listen(name: string, callback: Listener) {
  const group = events.get(name) ?? new Set<Listener>();
  events.set(name, group);
  group.add(callback);
  return Promise.resolve(() => group.delete(callback));
}

function attempt(run: () => void) {
  try { run(); } catch { output.push({ fault: true }); }
}

export function emit(name: string, payload?: unknown) {
  const listeners = [...(events.get(name) ?? [])];
  for (const listener of listeners) attempt(() => listener({ payload }));
}

export function activity(visible: boolean, front: boolean) {
  const changed = hidden === visible;
  const before = focused;
  hidden = !visible;
  focused = visible && front;
  if (changed) emit('visibilitychange');
  if (focused !== before) emit(focused ? 'focus' : 'blur');
}

export function receive({ event, payload, id, error, result, network }: {
  event?: string; payload?: unknown; id?: number; error?: unknown; result?: unknown; network?: boolean;
}) {
  if (network !== undefined && network !== online) {
    online = network;
    emit(online ? 'online' : 'offline');
  }
  if (event) emit(event, payload);
  if (id !== undefined) {
    const reply = pending.get(id);
    pending.delete(id);
    if (error) reply?.reject(error);
    else reply?.resolve(result);
  }
  const now = Date.now();
  // Newly scheduled work belongs to the next turn, even if its delay is zero.
  const ready = [...timers];
  for (const [key, task] of ready) {
    if (task.due > now || !timers.has(key)) continue;
    if (task.repeat) task.due = now + task.repeat;
    else timers.delete(key);
    attempt(task.run);
  }
}

// A separate call, after JavaScriptCore has drained all promise continuations from the turn.
export function drain() {
  const now = Date.now();
  let wait = 60_000;
  for (const { due } of timers.values()) wait = Math.min(wait, Math.max(0, due - now));
  return JSON.stringify({ wait, output: output.splice(0) });
}

export const publish = (payload: unknown) => output.push({ publish: payload });
export const respond = (reply: number, value: unknown, failed = false) => output.push({ reply, value: value ?? null, failed });
export const isPermissionGranted = async () => await hostCall('notification_permission', { request: false }) === 'granted';
export const requestPermission = () => hostCall('notification_permission', { request: true });
export const sendNotification = (message: unknown) => hostCall('notification_send', message);

const listeners = {
  addEventListener: (name: string, callback: Listener) => { void listen(name, callback); },
  removeEventListener: (name: string, callback: Listener) => { events.get(name)?.delete(callback); },
};
export function seed(settings: Record<string, string>) {
  for (const name of monitorMarks) {
    const value = settings[name];
    if (value !== undefined) values.set(name, value);
  }
}

// Only the previous notification marks use per-key storage. App settings go through savedStore,
// which already issues its own writes. Never copy arbitrary window storage into the service.
function store(name: string, value: string | null) {
  if (!monitorMarks.includes(name) || (values.get(name) ?? null) === value) return;
  if (value === null) values.delete(name);
  else values.set(name, value);
  void hostCall('saved_store_set', { name, value }).catch(() => undefined);
}

Object.assign(globalThis, listeners, {
  arborMonitor: true,
  window: globalThis,
  atob: (input: string) => {
    let data = '', bits = 0, buffer = 0;
    for (const char of input.replace(/=+$/, '')) {
      const index = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(char);
      if (index < 0) throw new Error('Invalid base64');
      buffer = (buffer << 6) | index;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        data += String.fromCharCode((buffer >>> bits) & 255);
      }
    }
    return data;
  },
  TextDecoder: class {
    decode(bytes: Uint8Array) {
      return decodeURIComponent(Array.from(bytes, (byte) => `%${byte.toString(16).padStart(2, '0')}`).join(''));
    }
  },
  document: { ...listeners, defaultView: globalThis, documentElement: { toggleAttribute() {} },
    get hidden() { return hidden; }, get visibilityState() { return hidden ? 'hidden' : 'visible'; }, hasFocus: () => focused },
  navigator: { get onLine() { return online; } },
  localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: store, removeItem: (key: string) => store(key, null) },
  setTimeout: (run: () => void, ms: number) => timer(run, ms),
  setInterval: (run: () => void, ms: number) => timer(run, ms, true),
  clearTimeout: (id: number) => timers.delete(id), clearInterval: (id: number) => timers.delete(id),
  queueMicrotask: (run: () => void) => { void Promise.resolve().then(run); },
  // No payloads, exceptions, titles or account names in native logs.
  console: { log() {}, info() {}, debug() {}, warn() {}, error() { output.push({ fault: true }); } },
  AbortSignal: { timeout: () => undefined },
  fetch: async (url: string) => {
    const data = await hostCall('status_feed', { url });
    return { ok: true, json: () => Promise.resolve(data) };
  },
});
