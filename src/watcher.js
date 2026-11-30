'use strict';
/** Watches folders and reports file changes. */
const fs = require('fs');
const util = require('./util');

// Watches every root folder and asks the indexer for an incremental scan after changes settle.
class Watcher {
  constructor(store, indexer, log) {
    this.store = store;
    this.indexer = indexer;
    this.log = log || (() => {});
    this.watchers = [];
    this.timers = new Map();
    this.poll = null;
    this.active = false;
  }

  start() {
    this.stop();
    this.active = true;
    for (const root of this.store.db.roots) this._watch(root);
    if (process.platform === 'linux') {
      this.poll = setInterval(() => this._pollAll(), 60000);
      if (this.poll.unref) this.poll.unref();
    }
  }

  _watch(root) {
    if (!this.active) return;
    if (!fs.existsSync(root.path)) return;
    try {
      const w = fs.watch(root.path, { recursive: true, persistent: false }, (evt, name) => {
        if (name && util.isNoiseFile(require('path').basename(String(name)))) return;
        this._schedule(root.id);
      });
      w.on('error', () => {});
      this.watchers.push(w);
    } catch (err) {
      this.log('Watch unavailable for ' + root.path + ': ' + err.message);
    }
  }

  _schedule(rootId) {
    if (!this.active) return;
    const existing = this.timers.get(rootId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(rootId);
      if (!this.active) return;
      if (!this.store.db.settings.watch) return;
      // Never drop a change. While a scan runs, try again shortly. Right after a scan, our own reads can raise
      // events, so scan only when a cheap look at names, sizes and dates shows something really changed.
      const L = require('./applog');
      if (this.indexer.scanning.size || this.store.bulk) { L.log('debug', 'watch', 'change seen while scanning, retrying', { rootId }); this._schedule(rootId); return; }
      const recent = Date.now() - (this.indexer.lastScanEnd || 0) < 60000;
      const run = () => this.indexer.scan(rootId, {}).catch((err) => this.log('Rescan failed: ' + err.message));
      if (!recent) { L.log('info', 'watch', 'folder changed, scanning', { rootId }); run(); return; }
      this.indexer.hasChanges(rootId).then((changed) => { L.log('debug', 'watch', changed ? 'real change after a scan, scanning' : 'only read events after a scan, skipped', { rootId }); if (changed) run(); }).catch(() => {});
    }, 10000);
    if (timer.unref) timer.unref();
    this.timers.set(rootId, timer);
  }

  _pollAll() {
    if (!this.active) return;
    for (const root of this.store.db.roots) this._schedule(root.id);
  }

  refresh() {
    if (this.active) this.start();
  }

  stop() {
    this.active = false;
    for (const w of this.watchers) {
      try { w.close(); } catch (e) { /* ignore */ }
    }
    this.watchers = [];
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (this.poll) {
      clearInterval(this.poll);
      this.poll = null;
    }
  }
}

module.exports = { Watcher };
