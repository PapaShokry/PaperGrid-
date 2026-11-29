'use strict';
// Shared text helpers: Arabic-aware normalisation and tokenising, used by rules, charts and learning.

const TASHKEEL = /[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g;

function normAr(s) {
  return String(s || '')
    .replace(TASHKEEL, '')
    .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .toLowerCase();
}

const STOP = new Set((
  'the and for with that this from are was were has have had not but you your our their its his her they them will would can could ' +
  'all any one two new per via out off into than then also more most such only over under about after before between ' +
  'page pages date total amount no tel fax www http https com pdf ' +
  '\u0641\u064A \u0645\u0646 \u0639\u0644\u0649 \u0627\u0644\u0649 \u0627\u0644\u064A \u0639\u0646 \u0647\u0630\u0627 \u0647\u0630\u0647 \u0630\u0644\u0643 \u062A\u0644\u0643 \u0627\u0644\u062A\u064A \u0627\u0644\u0630\u064A \u0627\u0644\u0630\u064A\u0646 ' +
  '\u0643\u0627\u0646 \u0643\u0627\u0646\u062A \u0647\u0648 \u0647\u064A \u0647\u0645 \u0627\u0646 \u0627\u0646\u0647 \u0627\u0646\u0647\u0627 \u0645\u0627 \u0644\u0627 \u0644\u0645 \u0644\u0646 \u0642\u062F \u0628\u0639\u062F \u0642\u0628\u0644 \u0643\u0644 \u0628\u064A\u0646 ' +
  '\u0639\u0646\u062F \u062D\u062A\u0649 \u0645\u0639 \u0627\u0648 \u0648\u0642\u062F \u0644\u0643\u0644 \u0644\u0647 \u0628\u0647 \u0628\u0647\u0627 \u0644\u0647\u0627 \u0645\u0646\u0647 \u0645\u0646\u0647\u0627 \u0643\u0645\u0627 \u0627\u0630\u0627 \u062B\u0645 \u0627\u064A \u0627\u0644\u0627'
).split(/\s+/));

// Lower-cased, normalised word tokens; drops numbers, very short words and stop words.
function tokens(text, opts) {
  const o = opts || {};
  const min = o.min || 3;
  const out = [];
  const s = normAr(text);
  const re = /[\p{L}\p{N}]+/gu;
  let m;
  while ((m = re.exec(s))) {
    const w = m[0];
    if (w.length < min || /^\d+$/.test(w) || STOP.has(w)) continue;
    out.push(w);
  }
  return out;
}

module.exports = { normAr, tokens, STOP };
