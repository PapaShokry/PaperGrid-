'use strict';
/** OpenAI-compatible chat client: summaries, metadata enrichment and connection tests. */
const util = require('./util');

function isConfigured(settings) {
  const ai = (settings && settings.ai) || {};
  if (!ai.enabled) return false;
  if (!ai.model) return false;
  if (!ai.baseUrl) return false;
  // A local server (Ollama, LM Studio, vLLM) usually needs no key.
  return true;
}

function endpointFor(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('No AI base URL configured');
  if (/\/chat\/completions$/.test(base)) return base;
  return base + '/chat/completions';
}

async function chat(settings, messages, opts) {
  const ai = (settings && settings.ai) || {};
  const options = opts || {};
  if (!isConfigured(settings)) throw new Error('AI is turned off. Add an API key and model in Settings.');
  const url = endpointFor(ai.baseUrl);
  const body = {
    model: ai.model,
    messages,
    temperature: options.temperature === undefined ? 0.2 : options.temperature
  };
  if (options.maxTokens) body.max_tokens = options.maxTokens;
  if (options.json) body.response_format = { type: 'json_object' };
  let res;
  try {
    res = await require('./reqlog').tracked('ai', body.model, url, {
      method: 'POST',
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        ai.apiKey ? { Authorization: 'Bearer ' + ai.apiKey } : {}
      ),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs || 90000)
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error('The AI request timed out');
    throw new Error('Could not reach the AI endpoint: ' + err.message);
  }
  const raw = await res.text();
  if (!res.ok) {
    let detail = raw.slice(0, 300);
    try {
      const parsed = JSON.parse(raw);
      detail = (parsed.error && (parsed.error.message || parsed.error.code)) || detail;
    } catch (e) { /* keep raw */ }
    if (res.status === 401 || res.status === 403) throw new Error('The AI API key was rejected (' + res.status + '). Check the key in Settings.');
    if (res.status === 404) throw new Error('AI endpoint or model not found (' + res.status + '). Check the base URL and model name.');
    throw new Error('AI request failed (' + res.status + '): ' + detail);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error('The AI endpoint returned something that is not JSON');
  }
  const choice = parsed.choices && parsed.choices[0];
  const content = choice && choice.message && choice.message.content;
  if (!content) throw new Error('The AI response had no text content');
  return { text: String(content).trim(), model: parsed.model || ai.model, usage: parsed.usage || null };
}

function docHeader(doc) {
  const bits = ['File name: ' + (doc.name || '')];
  if (doc.relPath) bits.push('Folder: ' + doc.relPath);
  if (doc.correspondent) bits.push('Correspondent: ' + doc.correspondent);
  if (doc.docType) bits.push('Document type: ' + doc.docType);
  if (doc.docDate) bits.push('Document date: ' + String(doc.docDate).slice(0, 10));
  if (doc.amount !== null && doc.amount !== undefined) bits.push('Amount: ' + doc.amount);
  if (doc.tags && doc.tags.length) bits.push('Tags: ' + doc.tags.join(', '));
  return bits.join('\n');
}

async function summarizeDoc(doc, text, settings) {
  const ai = settings.ai || {};
  const maxChars = Math.min(Number(ai.maxChars) || 12000, 60000);
  const body = String(text || '').slice(0, maxChars);
  if (!body.trim()) throw new Error('There is no extracted text to summarise. Run OCR first.');
  const messages = [
    {
      role: 'system',
      content: 'You summarise business and personal documents for a document archive. Be factual and concise. Never invent details that are not in the text. Reply in the language the document is written in.'
    },
    {
      role: 'user',
      content: docHeader(doc) + '\n\nDocument text:\n"""\n' + body + '\n"""\n\nWrite a summary of 2 to 4 sentences. Then, on a new line, list up to 5 key facts as short bullet lines starting with "- ". Include exact names, dates and amounts when present. Plain text only, no headings.'
    }
  ];
  const res = await chat(settings, messages, { temperature: 0.2, maxTokens: 500 });
  return res.text;
}

function parseJsonLoose(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  return JSON.parse(s);
}

async function enrichDoc(doc, text, settings, known) {
  const ai = settings.ai || {};
  const maxChars = Math.min(Number(ai.maxChars) || 12000, 60000);
  const body = String(text || '').slice(0, maxChars);
  const k = known || {};
  const messages = [
    {
      role: 'system',
      content: 'You extract metadata from documents. Reply with a single JSON object and nothing else. Use null when a value is not clearly present in the text. Never invent values.'
    },
    {
      role: 'user',
      content: 'Existing correspondents: ' + (k.correspondents || []).slice(0, 60).join(', ') +
        '\nExisting document types: ' + (k.docTypes || []).slice(0, 40).join(', ') +
        '\nExisting tags: ' + (k.tags || []).slice(0, 60).join(', ') +
        '\n\n' + docHeader(doc) + '\n\nDocument text:\n"""\n' + body + '\n"""\n\n' +
        'Return JSON with exactly these keys: ' +
        '{"title": short human title, "correspondent": company or person the document is from or to, ' +
        '"docType": kind of document such as Invoice, Receipt, Contract, Statement, Letter, Report, ID, Manual, ' +
        '"docDate": document date as YYYY-MM-DD, "amount": total amount as a number or null, ' +
        '"currency": three letter currency code or null, "tags": array of 1 to 5 short lowercase tags}. ' +
        'Prefer an existing value from the lists above when one fits.'
    }
  ];
  const res = await chat(settings, messages, { temperature: 0, maxTokens: 400, json: true });
  let parsed;
  try {
    parsed = parseJsonLoose(res.text);
  } catch (err) {
    throw new Error('The AI reply was not valid JSON');
  }
  const out = {};
  if (parsed.title && String(parsed.title).trim()) out.title = String(parsed.title).trim().slice(0, 200);
  if (parsed.correspondent) out.correspondent = String(parsed.correspondent).trim().slice(0, 120);
  if (parsed.docType) out.docType = String(parsed.docType).trim().slice(0, 80);
  if (parsed.docDate) {
    const d = util.parseDateLoose(parsed.docDate);
    if (d) out.docDate = d;
  }
  const amount = util.parseAmount(parsed.amount);
  if (amount !== null) out.amount = amount;
  if (parsed.currency) out.currency = String(parsed.currency).trim().toUpperCase().slice(0, 6);
  if (Array.isArray(parsed.tags)) {
    out.tags = parsed.tags
      .map((t) => String(t || '').trim().toLowerCase())
      .filter((t) => t && t.length <= 40)
      .slice(0, 6);
  }
  return out;
}

async function testConnection(settings) {
  const res = await chat(settings, [
    { role: 'system', content: 'Reply with the single word: ready' },
    { role: 'user', content: 'ping' }
  ], { temperature: 0, maxTokens: 10, timeoutMs: 30000 });
  return { ok: true, model: res.model, reply: res.text.slice(0, 80) };
}

module.exports = { chat, summarizeDoc, enrichDoc, testConnection, isConfigured, endpointFor, parseJsonLoose };
