// POST /send — the only outbound path besides a reply. Used to prove the linked session can send.
export function handleSend(req, res, sockRef, send, diag, log) {
  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });
  req.on('end', async () => {
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch (e) {}
    const to = String(body.to || '').replace(/[^0-9]/g, '');
    const text = String(body.text || '').slice(0, 2000);
    if (!to || !text) return send(400, { error: 'to_and_text_required' });
    if (!sockRef || !sockRef.user) return send(503, { error: 'socket_not_open' });
    try {
      const r = await sockRef.sendMessage(to + '@s.whatsapp.net', { text });
      diag.lastSend = { at: new Date().toISOString(), to, ok: true, id: (r && r.key && r.key.id) || null };
      log('sent to', to, 'id', diag.lastSend.id);
      return send(200, { ok: true, id: diag.lastSend.id, to });
    } catch (e) {
      diag.lastSend = { at: new Date().toISOString(), to, ok: false, error: e.message };
      log('send failed to', to, e.message);
      return send(502, { ok: false, error: e.message, to });
    }
  });
}
