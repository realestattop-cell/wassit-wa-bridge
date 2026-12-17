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

// A heartbeat every minute, so the admin page can tell a live bridge from a dead one.
export function startHeartbeat() {
  setInterval(() => {
    if (state.status !== 'pairing') publish({ status: state.status });
  }, 60_000);
}
