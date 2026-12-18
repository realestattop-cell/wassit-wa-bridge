// This module loads first, so the process-wide guards live here: a transient error in one
// socket callback must never take the bridge (and its linked session) down.
process.on('unhandledRejection', (e) => console.error('unhandled rejection (kept running):', (e && e.message) || e));
process.on('uncaughtException', (e) => console.error('uncaught exception (kept running):', (e && e.message) || e));

// Baileys auth state kept in Supabase Storage instead of the local disk.
// Free hosts wipe the disk on every restart, so the linked-device session has to live outside
// the container: one private object, `auth.json`, in the `bridge` bucket.

import { createClient } from '@supabase/supabase-js';
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';

const BUCKET = process.env.BRIDGE_BUCKET || 'bridge';
const OBJECT = process.env.BRIDGE_AUTH_OBJECT || 'auth.json';

export function supabaseFromEnv() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for the auth store');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function ensureBucket(supabase) {
  const { error } = await supabase.storage.createBucket(BUCKET, { public: false });
  // "already exists" is the normal case
  if (error && !/already exists|duplicate/i.test(error.message)) {
    console.warn('bucket check:', error.message);
  }
}

async function loadBlob(supabase) {
  const { data, error } = await supabase.storage.from(BUCKET).download(OBJECT);
  if (error || !data) return null;
  return await data.text();
}

async function saveBlob(supabase, text) {
  const { error } = await supabase.storage.from(BUCKET).upload(OBJECT, new Blob([text], { type: 'application/json' }), {
    upsert: true,
    contentType: 'application/json',
  });
  if (error) {
    // A transient storage error must never kill the bridge: the linked session is still in
    // Supabase and the next creds update saves again. Log it and carry on.
    console.error('auth save failed (kept running):', error.message || JSON.stringify(error).slice(0, 200));
    return false;
  }
  return true;
}

export async function useSupabaseAuthState() {
  const supabase = supabaseFromEnv();
  await ensureBucket(supabase);

  const raw = await loadBlob(supabase);
  const parsed = raw ? JSON.parse(raw, BufferJSON.reviver) : {};
  const creds = parsed.creds || initAuthCreds();
  const store = parsed.keys || {};

  let timer = null;
  let writing = null;
  async function flush() {
    const payload = JSON.stringify({ creds, keys: store }, BufferJSON.replacer);
    writing = saveBlob(supabase, payload).finally(() => {
      writing = null;
    });
    return writing;
  }
  // Batch rapid key writes (WhatsApp writes dozens of keys during a handshake).
  function scheduleSave() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch((e) => console.error(e.message));
    }, 1200);
  }

  const keys = {
    get: async (type, ids) => {
      const out = {};
      for (const id of ids) {
        let value = store[type] && store[type][id];
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        out[id] = value || null;
      }
      return out;
    },
    set: async (data) => {
      for (const type of Object.keys(data)) {
        store[type] = store[type] || {};
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];
          if (value) store[type][id] = value;
          else delete store[type][id];
        }
      }
      scheduleSave();
    },
  };

  return {
    state: { creds, keys },
    saveCreds: async () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (writing) await writing.catch(() => {});
      await flush();
    },
    supabase,
    // For the startup log: is a linked session already stored?
    hadSession: Boolean(parsed.creds && parsed.creds.me),
  };
}
