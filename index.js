// WhatsApp Web bridge for wassit.net
// Links a spare number by QR (WhatsApp Web multi-device), forwards every inbound text to the
// wassit engine at /api/whatsapp/bridge, and sends the reply back over the same socket.
//
// The engine, the guard, the lead logging and the bot texts stay on the site: this process is
// only the transport. It is deliberately small and it stops cleanly if the session is banned.

import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import { useSupabaseAuthState } from './auth-supabase.js';
import { publish, startHeartbeat, readPairRequest } from './publish.js';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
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

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// A small health endpoint: free hosts that require a bound port keep the process alive.
if (PORT) {
  http
    .createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('wassit bridge alive\n');
    })
    .listen(PORT, () => log('health server on', PORT));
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
    return null;
  }
  return body;
}

async function start() {
  const { state, saveCreds, hadSession } = await useSupabaseAuthState();
  log(hadSession ? 'linked session found in Supabase — reconnecting without a new QR' : 'no linked session yet');
  startHeartbeat();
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

  // Pairing-code mode: on the same phone you cannot scan your own screen, so the bridge asks
  // WhatsApp for an 8-character code. Codes are asked for only on the first boot and when
  // someone presses the button on /admin/whatsapp, and at most 3 in a row: hammering the
  // pairing endpoint for hours gets the number rate-limited or flagged.
  const pairPhone = (process.env.PAIR_PHONE || '').replace(/[^0-9]/g, '');
  if (pairPhone && !state.creds.registered) {
    let pairing = false;
    let lastRequest = null;

    const requestCodes = async (why) => {
      if (pairing) return;
      pairing = true;
      log('pairing requested:', why);
      for (let i = 0; i < 5; i++) {
        try {
          const code = await sock.requestPairingCode(pairPhone);
          const expiresAt = new Date(Date.now() + 60_000).toISOString();
          log('PAIRING CODE for +' + pairPhone + ':', code, '(valid ~60s)');
          publish({ status: 'pairing', phone: pairPhone, code, expiresAt, attempt: i + 1, note: null, error: null });
          log('WhatsApp on that phone -> Linked devices -> Link with phone number -> type the code');
        } catch (e) {
          log('pairing code failed', e.message);
          break;
        }
        await new Promise((r) => setTimeout(r, 55_000));
      }
      pairing = false;
      publish({ status: 'pair_idle', code: null, expiresAt: null, note: 'سالات السلسلة (5 أكواد). طلب كود جديد من /admin/whatsapp.' });
    };

    setTimeout(() => requestCodes('first boot'), 3000);

    // On-demand: /admin/whatsapp writes pair.json (bucket bridge) when the button is pressed.
    setInterval(async () => {
      try {
        const req = await readPairRequest();
        if (!req || !req.at) return;
        if (lastRequest && new Date(req.at) <= new Date(lastRequest)) return;
        lastRequest = req.at;
        if (!pairing) requestCodes('requested on /admin/whatsapp');
      } catch (e) {}
    }, 10_000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      log('SCAN THIS QR WITH THE SPARE PHONE (WhatsApp → Linked devices → Link a device)');
      qrcode.generate(qr, { small: true });
      publish({ status: 'pairing', qr });
    }
    if (connection === 'open') {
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
      publish({ status: 'reconnecting', error: `connection closed (${code})` });
      log('connection closed', code, '— retrying in 5s');
      setTimeout(() => start().catch((e) => stop('restart failed: ' + e.message)), 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      if (!m.message || m.key.fromMe) continue;
      const jid = m.key.remoteJid || '';
      if (!jid.endsWith('@s.whatsapp.net')) continue; // groups and channels are out of scope
      const text =
        m.message.conversation ||
        (m.message.extendedTextMessage && m.message.extendedTextMessage.text) ||
        '';
      if (!String(text).trim()) continue;
      const from = jid.split('@')[0].replace(/[^0-9]/g, '');
      log('in', from, JSON.stringify(text).slice(0, 120));
      try {
        const answer = await askEngine(from, text, m.key.id);
        if (answer && answer.reply) {
          await sock.sendMessage(jid, { text: answer.reply });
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
