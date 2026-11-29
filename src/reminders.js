'use strict';
/** Reminders and expiry alarms for documents. */
const util = require('./util');
const { spawn } = require('child_process');

const DAY = 86400000;

// Everything that needs attention: custom alarms that are due, and expiry dates inside their lead time.
function collect(store, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const horizon = (o.horizonDays === undefined ? 60 : o.horizonDays) * DAY;
  const lead = Math.max(0, ...((store.db.settings.reminders && store.db.settings.reminders.leadDays) || [30]));
  const out = [];
  for (const doc of store.docs.values()) {
    if (doc.trashed) continue;
    for (const r of doc.reminders || []) {
      if (r.done) continue;
      const at = new Date(r.at).getTime();
      if (isNaN(at)) continue;
      if (at - now > horizon) continue;
      out.push({ key: 'rem:' + r.id, kind: 'custom', docId: doc.id, name: doc.name, label: r.label || 'Reminder', at: new Date(at).toISOString(), reminderId: r.id, overdue: at < now, daysLeft: Math.ceil((at - now) / DAY), notified: !!r.notifiedAt, snoozedUntil: r.snoozedUntil || null });
    }
    if (doc.expiryDate) {
      const at = new Date(doc.expiryDate).getTime();
      if (!isNaN(at) && at - now <= Math.max(lead * DAY, 0) && at - now <= horizon) {
        const key = 'exp:' + doc.id + ':' + String(doc.expiryDate).slice(0, 10);
        const ack = (doc.remindersAck || {})[key];
        if (ack && ack.dismissed && (!ack.until || new Date(ack.until).getTime() > now)) continue;
        out.push({ key, kind: 'expiry', docId: doc.id, name: doc.name, label: 'Expires', at: new Date(at).toISOString(), overdue: at < now, daysLeft: Math.ceil((at - now) / DAY), notified: !!(ack && ack.notified) });
      }
    }
  }
  out.sort((a, b) => new Date(a.at) - new Date(b.at));
  return out;
}

function add(store, docId, input) {
  const doc = store.getDoc(docId);
  if (!doc) return null;
  const at = new Date(input.at);
  if (isNaN(at.getTime())) {
    const err = new Error('Pick a valid date and time for the reminder');
    err.status = 400;
    throw err;
  }
  const r = { id: util.newId('rem'), at: at.toISOString(), label: String(input.label || '').slice(0, 200), done: false, createdAt: util.nowIso() };
  store.updateDoc(docId, { reminders: (doc.reminders || []).concat([r]) });
  store.log(docId, 'reminder', 'Reminder set for ' + r.at.slice(0, 16).replace('T', ' ') + (r.label ? ': ' + r.label : ''));
  return r;
}

function update(store, docId, remId, patch) {
  const doc = store.getDoc(docId);
  if (!doc) return null;
  const list = (doc.reminders || []).map((r) => {
    if (r.id !== remId) return r;
    const n = Object.assign({}, r);
    if (patch.done !== undefined) n.done = !!patch.done;
    if (patch.label !== undefined) n.label = String(patch.label).slice(0, 200);
    if (patch.at) { const d = new Date(patch.at); if (!isNaN(d.getTime())) { n.at = d.toISOString(); n.notifiedAt = null; } }
    if (patch.snoozeMinutes) { n.at = new Date(Date.now() + Number(patch.snoozeMinutes) * 60000).toISOString(); n.notifiedAt = null; }
    return n;
  });
  return store.updateDoc(docId, { reminders: list });
}

function remove(store, docId, remId) {
  const doc = store.getDoc(docId);
  if (!doc) return null;
  return store.updateDoc(docId, { reminders: (doc.reminders || []).filter((r) => r.id !== remId) });
}

// Dismiss an expiry alert (until a date, or for good), or snooze it.
function ackExpiry(store, docId, key, untilDays) {
  const doc = store.getDoc(docId);
  if (!doc) return null;
  const ack = Object.assign({}, doc.remindersAck || {});
  ack[key] = { at: util.nowIso(), until: untilDays ? new Date(Date.now() + untilDays * DAY).toISOString() : null, notified: true, dismissed: true };
  return store.updateDoc(docId, { remindersAck: ack });
}

function desktopNotify(title, body) {
  if (process.platform !== 'win32') return;
  const t = String(title).replace(/'/g, "''").slice(0, 120);
  const b = String(body).replace(/'/g, "''").slice(0, 240);
  const script = "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; " +
    "$n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; " +
    "$n.ShowBalloonTip(15000, '" + t + "', '" + b + "', [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Seconds 16; $n.Dispose()";
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  } catch (e) { /* ignore */ }
}

// Fire notifications for anything newly due. Returns the items that fired.
function tick(store, notify) {
  const cfg = store.db.settings.reminders || {};
  if (cfg.enabled === false) return [];
  const fired = [];
  const now = Date.now();
  for (const item of collect(store, { now, horizonDays: 0 })) {
    if (item.notified) continue;
    if (item.kind === 'custom' && new Date(item.at).getTime() > now) continue;
    const doc = store.getDoc(item.docId);
    if (item.kind === 'custom') {
      update(store, item.docId, item.reminderId, {});
      store.updateDoc(item.docId, { reminders: doc.reminders.map((r) => (r.id === item.reminderId ? Object.assign({}, r, { notifiedAt: util.nowIso() }) : r)) });
    } else {
      const ack = Object.assign({}, doc.remindersAck || {});
      ack[item.key] = Object.assign({}, ack[item.key] || {}, { notified: true, at: util.nowIso() });
      store.updateDoc(item.docId, { remindersAck: ack });
    }
    fired.push(item);
    if (cfg.desktop !== false) desktopNotify('PaperGrid: ' + item.label, item.name);
    if (notify) notify(item);
  }
  // expiry items inside their lead window but not yet due also get a one-off heads up
  const lead = (cfg.leadDays || []).slice().sort((a, b) => b - a);
  for (const item of collect(store, { now, horizonDays: Math.max(0, ...lead) })) {
    if (item.kind !== 'expiry' || item.notified) continue;
    const doc = store.getDoc(item.docId);
    const ack = Object.assign({}, doc.remindersAck || {});
    ack[item.key] = Object.assign({}, ack[item.key] || {}, { notified: true, at: util.nowIso() });
    store.updateDoc(item.docId, { remindersAck: ack });
    fired.push(item);
    if (cfg.desktop !== false) desktopNotify('PaperGrid: expires in ' + item.daysLeft + ' days', item.name);
    if (notify) notify(item);
  }
  return fired;
}

module.exports = { collect, add, update, remove, ackExpiry, tick };
