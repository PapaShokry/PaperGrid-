'use strict';
/**
 * Reminder routes: due dates and expiry reminders.
 */

function register(ctx) {
  const { route, sendJson, readBody, store, reminders, need } = ctx;

  // ---------- reminders ----------
  route('GET', /^\/api\/reminders$/, async (req, res) => {
    const days = req.query.get('days');
    sendJson(res, 200, { items: reminders.collect(store, { horizonDays: days === null ? 60 : Number(days) }) });
  });
  route('POST', /^\/api\/docs\/([\w-]+)\/reminders$/, async (req, res, m) => {
    need(m[1]);
    const body = await readBody(req);
    sendJson(res, 201, reminders.add(store, m[1], body));
  });
  route('PATCH', /^\/api\/docs\/([\w-]+)\/reminders\/([\w-]+)$/, async (req, res, m) => {
    need(m[1]);
    const body = await readBody(req);
    sendJson(res, 200, reminders.update(store, m[1], m[2], body));
  });
  route('DELETE', /^\/api\/docs\/([\w-]+)\/reminders\/([\w-]+)$/, async (req, res, m) => {
    need(m[1]);
    reminders.remove(store, m[1], m[2]);
    sendJson(res, 200, { ok: true });
  });
  route('POST', /^\/api\/reminders\/ack$/, async (req, res) => {
    const body = await readBody(req);
    need(body.docId);
    reminders.ackExpiry(store, body.docId, body.key, Number(body.days) || 0);
    sendJson(res, 200, { ok: true });
  });
}

module.exports = { register };
