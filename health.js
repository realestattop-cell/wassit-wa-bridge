// GET /health — a live, non-sensitive view of the socket and the message pipeline.
export function handleHealth(sockRef, send, diag, api) {
  const ws = sockRef && sockRef.ws;
  return send(200, {
    ok: Boolean(sockRef && sockRef.user),
    started_at: diag.startedAt,
    me: (sockRef && sockRef.user && sockRef.user.id) || null,
    ws_state: ws && typeof ws.readyState !== 'undefined' ? ws.readyState : null,
    last_event_at: diag.lastEventAt,
    upserts: diag.upserts,
    last_upsert: diag.lastUpsert,
    last_inbound: diag.lastInbound,
    last_engine: diag.lastEngine,
    last_send: diag.lastSend,
    last_skip: diag.lastSkip,
    last_greeting: diag.lastGreeting,
    engine_api: api,
  });
}
