// Publishes the bridge's live state to Supabase so /admin/whatsapp can show it:
// the pairing code (and when it expires), whether the socket is linked, and the last error.
// The bridge is the only writer; the site only reads.

import { supabaseFromEnv } from './auth-supabase.js';

const BUCKET = process.env.BRIDGE_BUCKET || 'bridge';
const OBJECT = 'state.json';

let supabase = null;
let timer = null;
let state = { status: 'starting', at: new Date().toISOString() };

function client() {
  if (!supabase) supabase = supabaseFromEnv();
  return supabase;
}

async function write() {
  try {
    await client()
      .storage.from(BUCKET)
      .upload(OBJECT, new Blob([JSON.stringify(state)], { type: 'application/json' }), {
        upsert: true,
        contentType: 'application/json',
      });
  } catch (e) {
    console.error('state publish failed:', e.message);
  }
}

export function publish(patch) {
  state = { ...state, ...patch, at: new Date().toISOString() };
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    write();
  }, 400);
}

// pair.json remembers when a pairing code was last handed out, so the 10-minute window
// survives a restart. Nothing else reads it.
export async function readPairState() {
  try {
    const { data, error } = await client().storage.from(BUCKET).download('pair.json');
    if (error || !data) return null;
    return JSON.parse(await data.text());
  } catch (e) {
    return null;
  }
}

export async function writePairState(obj) {
  try {
    await client()
      .storage.from(BUCKET)
      .upload('pair.json', new Blob([JSON.stringify(obj)], { type: 'application/json' }), {
        upsert: true,
        contentType: 'application/json',
      });
  } catch (e) {
    console.error('pair state write failed:', e.message);
  }
}

// A heartbeat every minute, so the admin page can tell a live bridge from a dead one.
export function startHeartbeat() {
  setInterval(() => {
    if (state.status !== 'pairing') publish({ status: state.status });
  }, 60_000);
}
