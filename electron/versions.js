'use strict';
// Tiny semver compare for "is the latest GitHub release newer than this build".
function parse(v) {
  const m = String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.');
  return [0, 1, 2].map((i) => parseInt(m[i], 10) || 0);
}
function cmpVersion(a, b) {
  const x = parse(a); const y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}
function isNewer(latest, current) { return cmpVersion(latest, current) > 0; }
module.exports = { cmpVersion, isNewer };
