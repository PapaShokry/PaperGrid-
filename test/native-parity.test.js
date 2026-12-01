'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const bin = path.join(__dirname, '..', 'core', 'target', 'release', process.platform === 'win32' ? 'pgcore.exe' : 'pgcore');
const run = (...args) => spawnSync(bin, args, { encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL' });
const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const fails = (...args) => { const r = run(...args); assert.notEqual(r.status, 0, 'expected a refusal: ' + args.join(' ')); return r.stderr; };

test('Native settings, registries, fields, views, rules and file actions work on the real binary', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-native-parity-'));
  try {
    const source = path.join(base, 'legacy');
    fs.mkdirSync(source);
    const documents = [
      { id: 'a', name: 'فاتورة الكهرباء.pdf', relPath: 'فواتير/فاتورة الكهرباء.pdf', ext: '.pdf', kind: 'pdf',
        excerpt: 'شركة الكهرباء January', summary: '', notes: '', tags: ['Utilities'], correspondent: null, docType: null,
        docDate: '2026-01-31', amount: 250, size: 2048, mtime: 0, versions: [{ n: 1 }] },
      { id: 'b', name: 'عقد.docx', relPath: 'عقود/عقد.docx', ext: '.docx', kind: 'doc', excerpt: 'Contract text',
        summary: '', notes: '', tags: [], correspondent: 'Acme', docType: 'Contract', docDate: null, amount: null, size: 512, mtime: 0, versions: [] }
    ];
    const raw = JSON.stringify({ version: 1, documents, settings: { theme: 'light' } });
    fs.writeFileSync(path.join(source, 'db.json'), raw);
    const data = path.join(base, 'native');
    ok('native-import', '--source', source, '--output', data);
    const json = (name, body) => { const file = path.join(base, name + '.json'); fs.writeFileSync(file, JSON.stringify(body)); return file; };

    // ---------- settings ----------
    const start = ok('parity-settings', '--data-dir', data);
    assert.equal(start.settings.port, 8737);
    assert.equal(start.settings.ai.model, 'gpt-4o-mini');
    assert.equal(start.revision, 1);
    const saved = ok('parity-settings-patch', '--data-dir', data, '--revision', '1', '--patch-file', json('s1', { watch: false, ocrMaxPages: 8, ai: { enabled: true, apiKey: 'sk-live-secret' }, reminders: { leadDays: [1, 30] } }));
    assert.equal(saved.revision, 2);
    assert.equal(saved.settings.watch, false);
    assert.equal(saved.settings.ocrMaxPages, 8);
    assert.equal(saved.settings.reminders.leadDays.join(','), '30,1');
    assert.equal(saved.settings.ai.apiKey, '', 'a stored key is never echoed');
    assert.equal(saved.secretsSet['ai.apiKey'], true);
    assert.ok(!JSON.stringify(saved).includes('sk-live-secret'));
    fails('parity-settings-patch', '--data-dir', data, '--revision', '1', '--patch-file', json('s2', { watch: true }));
    fails('parity-settings-patch', '--data-dir', data, '--patch-file', json('s3', { port: 70000 }));
    fails('parity-settings-patch', '--data-dir', data, '--patch-file', json('s4', { skin: 'neon' }));

    // ---------- registries ----------
    const tag = ok('parity-registry-add', '--data-dir', data, '--kind', 'tags', '--name', 'Utilities');
    assert.equal(tag.created, true);
    assert.equal(ok('parity-registry-add', '--data-dir', data, '--kind', 'tags', '--name', 'utilities').created, false, 'names deduplicate');
    const corr = ok('parity-registry-add', '--data-dir', data, '--kind', 'correspondents', '--name', 'Acme');
    const tagId = tag.entry.id;
    const renamed = ok('parity-registry-rename', '--data-dir', data, '--kind', 'tags', '--id', tagId, '--name', 'Bills');
    assert.equal(renamed.entry.name, 'Bills');
    assert.equal(renamed.affected.length, 1, 'the document that still carries the old name is reported');
    assert.deepEqual(renamed.affected[0].patch.tags, ['Bills']);
    assert.equal(renamed.affected[0].id, 'a');
    assert.equal(typeof renamed.affected[0].revision, 'number');
    const corrRenamed = ok('parity-registry-rename', '--data-dir', data, '--kind', 'correspondents', '--id', corr.entry.id, '--name', 'Acme Corp');
    assert.deepEqual(corrRenamed.affected[0].patch, { correspondent: 'Acme Corp' });
    const listed = ok('parity-registries', '--data-dir', data);
    assert.equal(listed.tags.length, 1);
    assert.equal(listed.correspondents.length, 1);
    assert.deepEqual(listed.docTypes, []);
    fails('parity-registry-add', '--data-dir', data, '--kind', 'colours', '--name', 'red');
    fails('parity-registry-delete', '--data-dir', data, '--kind', 'tags', '--id', 'missing');

    // ---------- fields ----------
    const fields = ok('parity-fields', '--data-dir', data).fields;
    assert.equal(fields.length, 17);
    assert.equal(fields[0].id, 'name');
    fails('parity-field-delete', '--data-dir', data, '--id', 'name');
    fails('parity-field-update', '--data-dir', data, '--id', 'name', '--body-file', json('f1', { name: 'Title' }));
    assert.equal(ok('parity-field-update', '--data-dir', data, '--id', 'name', '--body-file', json('f2', { width: 999 })).width, 900);
    const added = ok('parity-field-add', '--data-dir', data, '--body-file', json('f3', { name: 'Contract value', type: 'number', width: 120 }));
    assert.equal(added.builtin, false);
    fails('parity-field-add', '--data-dir', data, '--body-file', json('f4', { name: 'contract VALUE' }));
    assert.equal(ok('parity-field-delete', '--data-dir', data, '--id', added.id).deleted, true);

    // ---------- views ----------
    assert.equal(ok('parity-views', '--data-dir', data).views.length, 2);
    const view = ok('parity-view-add', '--data-dir', data, '--body-file', json('v1', { name: 'Unpaid', filters: [{ field: 'amount', op: 'gt', value: 0 }] }));
    assert.equal(ok('parity-view-update', '--data-dir', data, '--id', view.id, '--body-file', json('v2', { name: 'Unpaid invoices' })).name, 'Unpaid invoices');
    assert.equal(ok('parity-view-delete', '--data-dir', data, '--id', view.id).deleted, true);
    fails('parity-view-update', '--data-dir', data, '--id', 'view_all', '--body-file', json('v3', { filters: 'all' }));

    // ---------- rules ----------
    fails('parity-rule-add', '--data-dir', data, '--body-file', json('r0', { name: 'No conditions' }));
    const rule = ok('parity-rule-add', '--data-dir', data, '--body-file', json('r1', {
      name: 'Invoices', conditions: [{ field: 'ext', op: 'is', value: 'pdf' }],
      actions: { docType: 'Invoice', addTags: 'bills, 2026', expiryDays: 30 }
    }));
    assert.deepEqual(rule.actions.addTags, ['bills', '2026']);
    const dry = ok('parity-rule-test', '--data-dir', data, '--body-file', json('r2', {
      conditions: [{ field: 'ext', op: 'is', value: 'pdf' }], actions: { docType: 'Invoice' }
    }));
    assert.equal(dry.matches, 1);
    assert.equal(dry.sample[0].id, 'a');
    const plan = ok('parity-rules-plan', '--data-dir', data);
    assert.equal(plan.changed, 1);
    assert.equal(plan.items[0].id, 'a');
    assert.equal(plan.items[0].patch.docType, 'Invoice');
    assert.deepEqual(plan.items[0].patch.tags, ['Utilities', 'bills', '2026'], 'the plan carries the merged tag list the edit path stores');
    assert.equal(plan.items[0].revision, 0);
    assert.match(plan.items[0].patch.expiryDate, /^2026-03-02T00:00:00\.000Z$/);
    const arabic = ok('parity-rule-test', '--data-dir', data, '--body-file', json('r3', {
      conditions: [{ field: 'name', op: 'contains', value: 'فاتوره' }], actions: {}
    }));
    assert.equal(arabic.matches, 1, 'Arabic spelling variants still match');
    assert.equal(ok('parity-rule-update', '--data-dir', data, '--id', rule.id, '--body-file', json('r4', { enabled: false })).enabled, false);
    assert.equal(ok('parity-rules-plan', '--data-dir', data).changed, 0, 'a disabled rule plans nothing');
    assert.equal(ok('parity-rule-delete', '--data-dir', data, '--id', rule.id).deleted, true);

    // ---------- file actions ----------
    const root = path.join(base, 'watched');
    fs.mkdirSync(path.join(root, 'فواتير'), { recursive: true });
    const file = path.join(root, 'فاتورة.pdf');
    fs.writeFileSync(file, 'one');
    const renamedFile = ok('files-rename', '--root', root, '--path', file, '--name', 'فاتورة الكهرباء.pdf');
    assert.equal(renamedFile.file.name, 'فاتورة الكهرباء.pdf');
    assert.equal(renamedFile.file.kind, 'pdf');
    const moved = ok('files-move', '--root', root, '--path', path.join(root, 'فاتورة الكهرباء.pdf'), '--folder', 'فواتير/2026');
    assert.equal(moved.file.relPath, 'فواتير/2026/فاتورة الكهرباء.pdf');
    assert.ok(fs.existsSync(path.join(root, 'فواتير/2026/فاتورة الكهرباء.pdf')));
    fails('files-rename', '--root', root, '--path', path.join(root, 'فواتير/2026/فاتورة الكهرباء.pdf'), '--name', '../escape.pdf');
    const outside = path.join(base, 'outside.pdf');
    fs.writeFileSync(outside, 'x');
    fails('files-rename', '--root', root, '--path', outside, '--name', 'stolen.pdf');
    const trashed = ok('files-trash', '--data-dir', data, '--root', root, '--path', path.join(root, 'فواتير/2026/فاتورة الكهرباء.pdf'), '--id', 'doc_a', '--name', 'فاتورة الكهرباء.pdf');
    assert.equal(fs.existsSync(path.join(root, 'فواتير/2026/فاتورة الكهرباء.pdf')), false);
    assert.ok(trashed.trashPath.includes('doc_a__'));
    const restored = ok('files-restore', '--trash-path', trashed.trashPath, '--root', root, '--dest', path.join(root, 'فواتير/2026/فاتورة الكهرباء.pdf'));
    assert.equal(restored.restored, true);
    assert.ok(fs.existsSync(path.join(root, 'فواتير/2026/فاتورة الكهرباء.pdf')));
    fails('files-restore', '--trash-path', trashed.trashPath, '--root', root, '--dest', path.join(base, 'outside-restore.pdf'));

    assert.equal(fs.readFileSync(path.join(source, 'db.json'), 'utf8'), raw, 'the imported snapshot is never rewritten');
  } finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
});
