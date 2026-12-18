// WhatsApp Web bridge for wassit.net
// Links a spare number by QR (WhatsApp Web multi-device), forwards every inbound text to the
// wassit engine at /api/whatsapp/bridge, and sends the reply back over the same socket.
//
// The engine, the guard, the lead logging and the bot texts stay on the site: this process is
// only the transport. It is deliberately small and it stops cleanly if the session is banned.

import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import { useSupabaseAuthState } from './auth-supabase.js';
import { publish, startHeartbeat, readPairState, writePairState } from './publish.js';
import { handleHealth } from './health.js';
import { handleSend } from './send-route.js';
import pino from 'pino';
import http from 'node:http';
import fs from 'node:fs';

const API = process.env.BRIDGE_API || 'https://wassit-app.vercel.app/api/whatsapp/bridge';
const KEY = process.env.BRIDGE_KEY || '';
const AUTH_DIR = process.env.AUTH_DIR || './auth';
const PORT = Number(process.env.PORT || 0); // optional: a tiny health server for hosts that need a port

if (!KEY) {
  console.error('BRIDGE_KEY is missing. Copy .env.example to .env and set it (same value as on Vercel).');
  process.exit(1);
}

let state_has_code = false;

// Diagnostics, exposed on /health so a silent failure is visible instead of invisible.
const diag = {
  startedAt: new Date().toISOString(),
  lastEventAt: null,
  upserts: 0,
  lastUpsert: null,
  lastEngine: null,
  lastInbound: null,
  lastSend: null,
  lastSkip: null,
  lastGreeting: null,
};

// The bridge is a long-lived socket: a transient error in one callback must not take the
// whole process (and the linked session) down with it.
process.on('unhandledRejection', (e) => log('unhandled rejection (kept running):', (e && e.message) || e));
process.on('uncaughtException', (e) => log('uncaught exception (kept running):', (e && e.message) || e));

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// The only way a pairing code is ever requested: this server. Nothing is requested
// automatically, not on boot and not on a reconnect, so the number is never hammered.
let sockRef = null;
let authKeys = null; // the Baileys key store, for resolving LID -> phone number
let sockReady = false; // true once the socket has offered a QR or is open: the only state where WhatsApp answers a pairing request
let latestQr = null;
const PAIR_COOLDOWN_MS = 10 * 60 * 1000;
let lastCodeAt = null;

if (PORT) {
  http
    .createServer(async (req, res) => {
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('wassit bridge alive\n');
      }
      if (req.method === 'GET' && req.url === '/health') return handleHealth(sockRef, send, diag, API);
      if (req.method === 'POST' && req.url === '/send') return handleSend(req, res, sockRef, send, diag, log);

      if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' });
      if (req.headers['x-bridge-key'] !== KEY) return send(403, { error: 'forbidden' });

      if (req.url === '/pair-code') {
        const phone = (process.env.PAIR_PHONE || '').replace(/[^0-9]/g, '');
        if (!phone) return send(400, { error: 'no_pair_phone' });
        if (!sockRef || !sockReady) {
          return send(503, {
            error: 'socket_not_open',
            detail: 'the WhatsApp socket is not open yet — nothing was asked of WhatsApp, retry in a few seconds',
            retry_in_seconds: 15,
          });
        }
        const waited = lastCodeAt ? Date.now() - new Date(lastCodeAt).getTime() : PAIR_COOLDOWN_MS;
        if (waited < PAIR_COOLDOWN_MS) {
          return send(429, {
            error: 'rate_limited',
            wait_seconds: Math.ceil((PAIR_COOLDOWN_MS - waited) / 1000),
            last_code_at: lastCodeAt,
            code: null,
          });
        }
        try {
          const code = await sockRef.requestPairingCode(phone);
          lastCodeAt = new Date().toISOString();
          state_has_code = true;
          const expiresAt = new Date(Date.now() + 60_000).toISOString();
          log('PAIRING CODE requested through the API for +' + phone + ':', code);
          publish({ status: 'pairing', phone, code, expiresAt, nextCodeAt: new Date(Date.now() + PAIR_COOLDOWN_MS).toISOString(), note: null, error: null });
          await writePairState({ lastCodeAt });
          return send(200, { code, expires_at: expiresAt, phone });
        } catch (e) {
          // A refusal (rate-overlimit, etc.) also starts the 10-minute window: pressing again
          // straight away would only keep the number flagged.
          log('pairing code failed', e.message);
          // A closed socket means WhatsApp was never asked: no cooldown, just a retry hint.
          if (/Connection Closed|connection closed|not open|timed out|Socket/i.test(e.message || '')) {
            return send(503, { error: 'socket_not_open', detail: e.message, retry_in_seconds: 15 });
          }
          // A real refusal (rate-overlimit etc.) costs the number, so it starts the window too.
          lastCodeAt = new Date().toISOString();
          state_has_code = false;
          publish({ status: 'pair_idle', note: 'واتساب رفض طلب الكود (' + e.message + '). ما كنعاودوش قبل 10 دقايق.' });
          await writePairState({ lastCodeAt });
          return send(502, { error: 'pairing_failed', detail: e.message, retry_in_seconds: Math.ceil(PAIR_COOLDOWN_MS / 1000) });
        }
      }

      if (req.url === '/qr') {
        if (!latestQr) return send(404, { error: 'no_qr', detail: 'the socket has not offered a QR yet' });
        return send(200, { qr: latestQr });
      }

      return send(404, { error: 'not_found' });
    })
    .listen(PORT, () => log('api server on', PORT));
}

// The bot's own lines come from the database (w_bot_texts), so Mji can change any of them in
// /admin without a deploy. Cached for a minute; a failed fetch falls back to the last copy.
let textsCache = { at: 0, map: {} };
async function botTexts() {
  if (Date.now() - textsCache.at < 60_000) return textsCache.map;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return textsCache.map;
  try {
    const r = await fetch(url + '/rest/v1/w_bot_texts?select=key,body_ar', {
      headers: { apikey: key, Authorization: 'Bearer ' + key },
    });
    if (r.ok) {
      const rows = await r.json();
      const map = {};
      for (const row of rows) map[row.key] = row.body_ar || '';
      textsCache = { at: Date.now(), map };
    } else {
      log('texts fetch status', r.status);
    }
  } catch (e) {
    log('texts fetch failed', e.message);
  }
  return textsCache.map;
}

// A greeting is answered as a greeting, before anything else, from the database rows
// salam_reply + welcome. Only a message that is nothing but a greeting matches.
const SALAM_RE = /^(?:السلام\s*عليكم(?:\s*ورحمة\s*الله(?:\s*وبركاته)?)?|سلام|salam|salem|صباح\s*(?:الخير|النور)|مساء\s*(?:الخير|النور)|bonjour|bonsoir|hello|hi|هاي|أهلا|اهلا|مرحبا)[\s!.،؟?🌸🌿👋🙏😊]*$/i;

async function greetingReply(text) {
  const t = String(text || '').trim();
  if (!SALAM_RE.test(t)) return null;
  const texts = await botTexts();
  const salam = texts.salam_reply || 'وعليكم السلام ورحمة الله تعالى وبركاته 🌸';
  const welcome = texts.welcome || 'مرحبا بيك فوسيط.نت 🌿 أنا مساعد Mji فالتجزئات و البقع. واش كتقلب على أرض باش تسكن، ولا استثمار، ولا باش تبني؟';
  return salam + '\n\n' + welcome;
}

// The phone number behind an inbound chat. WhatsApp now addresses many chats by LID
// (a privacy id like 276450015977625@lid) instead of the phone-number jid, so resolve
// the number the engine needs: the jid itself, the alt jid, or the stored LID mapping.
async function resolvePhone(jid, altJid) {
  const digits = (s) => String(s || '').split('@')[0].replace(/[^0-9]/g, '');
  if (jid.endsWith('@s.whatsapp.net')) return digits(jid);
  if (String(altJid).endsWith('@s.whatsapp.net')) return digits(altJid);
  const lid = jid.split('@')[0];
  try {
    if (authKeys) {
      const map = await authKeys.get('lid-mapping', [lid + '_reverse', lid]);
      const pn = map[lid + '_reverse'] || map[lid];
      if (pn) return digits(pn);
    }
  } catch (e) {
    log('lid lookup failed', e.message);
  }
  return digits(jid);
}

function stop(reason) {
  log('STOPPING:', reason);
  try {
    fs.writeFileSync('./STOPPED', `${new Date().toISOString()} ${reason}\n`);
  } catch (e) {}
  process.exit(1);
}

async function askEngine(from, text, messageId) {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-key': KEY },
    body: JSON.stringify({ from, text, messageId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    log('engine error', res.status, JSON.stringify(body).slice(0, 200));
    diag.lastEngine = { at: new Date().toISOString(), ok: false, status: res.status, body: JSON.stringify(body).slice(0, 300) };
    return null;
  }
  return body;
}

async function start() {
  const { state, saveCreds, hadSession } = await useSupabaseAuthState();
  authKeys = state.keys;
  log(hadSession ? 'linked session found in Supabase — reconnecting without a new QR' : 'no linked session yet');
  startHeartbeat();
  try {
    const prev = await readPairState();
    if (prev && prev.lastCodeAt) lastCodeAt = prev.lastCodeAt;
  } catch (e) {}
  publish({ status: 'connecting', linked: hadSession });
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  // No pairing request happens here on purpose: the socket just connects, and a code is
  // asked for only when someone calls POST /pair-code on this server.
  sockRef = sock;

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    diag.lastEventAt = new Date().toISOString();
    log('connection.update', connection || (qr ? 'qr' : 'update'),
      lastDisconnect && lastDisconnect.error && lastDisconnect.error.output ? 'code ' + lastDisconnect.error.output.statusCode : '');
    if (qr) {
      sockReady = true;
      // Held in memory and served on demand from POST /qr. Nothing is printed or shown
      // unless someone asks, so a stray reconnect never starts a pairing attempt.
      latestQr = qr;
      log('QR available (not shown): request it from /admin/whatsapp if you want to pair that way');
      if (!state_has_code) publish({ status: 'pair_idle', note: 'الجسر واصل، ما كاين حتى طلب. طلب كود من /admin/whatsapp.' });
    }
    if (connection === 'open') {
      sockReady = true;
      log('connected as', sock.user && sock.user.id);
      publish({ status: 'linked', linked: true, jid: (sock.user && sock.user.id) || null, code: null, qr: null, error: null });
    }
    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
      // 401 = logged out / banned: never loop on it, the number needs a human decision.
      if (code === DisconnectReason.loggedOut || code === 401 || code === 403) {
        publish({ status: 'stopped', error: `session ended (status ${code}) — logged out or banned` });
        stop(`session ended (status ${code}) — the number was logged out or banned`);
      }
      sockReady = false;
      state_has_code = false;
      publish({ status: 'pair_idle', note: 'السوكيت تسد (' + code + ') و عاود كيتصل. ما تسالش حتى كود — طلب كود جديد من /admin/whatsapp.' });
      log('connection closed', code, '— retrying in 5s');
      setTimeout(() => start().catch((e) => stop('restart failed: ' + e.message)), 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    diag.upserts += 1;
    diag.lastEventAt = new Date().toISOString();
    diag.lastUpsert = {
      at: diag.lastEventAt,
      type,
      count: messages.length,
      sample: messages.slice(0, 3).map((m) => ({
        jid: (m.key && m.key.remoteJid) || null,
        fromMe: Boolean(m.key && m.key.fromMe),
        keys: m.message ? Object.keys(m.message).slice(0, 3) : [],
      })),
    };
    log('upsert', type, 'count', messages.length, JSON.stringify(diag.lastUpsert.sample).slice(0, 200));
    if (type !== 'notify' && type !== 'append') return;
    for (const m of messages) {
      if (!m.message || m.key.fromMe) continue;
      const jid = m.key.remoteJid || '';
      const altJid = (m.key && (m.key.remoteJidAlt || m.key.senderPn)) || '';
      // A DM arrives either as a phone-number jid or, with WhatsApp's privacy addressing,
      // as a LID jid. Both are real DMs and both must reach the engine.
      if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) {
        diag.lastSkip = { at: new Date().toISOString(), jid, reason: 'non-dm' };
        log('skip non-dm jid', jid);
        continue;
      }
      const text =
        m.message.conversation ||
        (m.message.extendedTextMessage && m.message.extendedTextMessage.text) ||
        (m.message.buttonsResponseMessage && m.message.buttonsResponseMessage.selectedDisplayText) ||
        (m.message.listResponseMessage && m.message.listResponseMessage.title) ||
        '';
      if (!String(text).trim()) {
        diag.lastSkip = { at: new Date().toISOString(), jid, reason: 'no-text', keys: Object.keys(m.message).join(',') };
        log('skip no-text message from', jid, Object.keys(m.message).join(','));
        continue;
      }
      const from = await resolvePhone(jid, altJid);
      diag.lastInbound = { at: new Date().toISOString(), from, jid, alt: altJid || null, text: String(text).slice(0, 200) };
      log('in', from, 'via', jid, JSON.stringify(text).slice(0, 120));
      try {
        const greet = await greetingReply(text);
        if (greet) diag.lastGreeting = { at: new Date().toISOString(), from, text: String(text).slice(0, 80) };
        const answer = greet ? { reply: greet, stage: 'greeting' } : await askEngine(from, text, m.key.id);
        diag.lastEngine = { at: new Date().toISOString(), ok: Boolean(answer), reply: answer && answer.reply ? String(answer.reply).slice(0, 200) : null, stage: answer && answer.stage, blocked: answer && answer.blocked };
        if (answer && answer.reply) {
          try {
            await sock.sendMessage(jid, { text: answer.reply });
          } catch (e) {
            const pn = from + '@s.whatsapp.net';
            log('reply to', jid, 'failed:', e.message, '— retrying to', pn);
            await sock.sendMessage(pn, { text: answer.reply });
          }
          diag.lastSend = { at: new Date().toISOString(), jid, ok: true };
          log('out', from, JSON.stringify(answer.reply).slice(0, 120), '| stage', answer.stage);
        } else {
          log('no reply for', from, JSON.stringify(answer).slice(0, 120));
        }
      } catch (e) {
        log('send failed', from, e.message);
      }
    }
  });
}

start().catch((e) => stop('start failed: ' + e.message));
