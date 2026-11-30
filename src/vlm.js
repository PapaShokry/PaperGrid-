'use strict';
// Vision-language-model OCR over any OpenAI-compatible chat endpoint
// (Gemini, OpenRouter, OpenAI, Ollama, LM Studio, vLLM).
const fs = require('fs');
const path = require('path');

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

const DEFAULT_PROMPT = [
  'You are a document transcription engine. Transcribe ALL text in the image exactly as written.',
  'The document is often Arabic mixed with English (and numbers, dates, stamps, handwriting).',
  'Rules:',
  '- Keep Arabic in Arabic script and English in English. Never translate and never transliterate.',
  '- Keep the original reading order. Arabic lines read right to left, so output them in logical order.',
  '- Keep Arabic diacritics only if they are printed. Keep Arabic-Indic digits as written.',
  '- Preserve line breaks and paragraph breaks. Render tables as Markdown tables.',
  '- Include headers, footers, stamps and handwritten text. Mark unreadable parts as [illegible].',
  '- Do not describe the image and do not add commentary. Output only the transcript.'
].join('\n');

function isConfigured(settings) {
  const v = (settings && settings.vlm) || {};
  return !!(v.enabled && v.model && (v.baseUrl || (settings.ai && settings.ai.baseUrl)));
}

function resolveConn(settings) {
  const v = settings.vlm || {};
  const ai = settings.ai || {};
  // An empty VLM URL or key falls back to the AI settings, so one Gemini/OpenRouter key can serve both.
  const baseUrl = String(v.baseUrl || ai.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = v.apiKey || (!v.baseUrl ? ai.apiKey : '') || '';
  return { baseUrl, apiKey, model: v.model, prompt: String(v.prompt || '').trim() || DEFAULT_PROMPT };
}

async function transcribeImageBuffer(settings, buf, mime) {
  const conn = resolveConn(settings);
  if (!conn.baseUrl || !conn.model) throw new Error('The vision model is not configured. Set a base URL and model in Settings.');
  const url = /\/chat\/completions$/.test(conn.baseUrl) ? conn.baseUrl : conn.baseUrl + '/chat/completions';
  const body = {
    model: conn.model,
    temperature: 0,
    max_tokens: Number((settings.vlm || {}).maxTokens) || 8000,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: conn.prompt },
        { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + buf.toString('base64') } }
      ]
    }]
  };
  let res;
  try {
    res = await require('./reqlog').tracked('vlm', body.model, url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, conn.apiKey ? { Authorization: 'Bearer ' + conn.apiKey } : {}),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number((settings.vlm || {}).timeoutMs) || 240000)
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error('The vision model timed out');
    throw new Error('Could not reach the vision model endpoint: ' + err.message);
  }
  const raw = await res.text();
  if (!res.ok) {
    let detail = raw.slice(0, 300);
    try { const p = JSON.parse(raw); detail = (p.error && (p.error.message || p.error.code)) || detail; } catch (e) { /* raw */ }
    if (res.status === 401 || res.status === 403) throw new Error('The vision model key was rejected (' + res.status + ').');
    if (res.status === 404) throw new Error('Vision endpoint or model not found (' + res.status + '). Check the base URL and model name.');
    throw new Error('Vision model request failed (' + res.status + '): ' + detail);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { throw new Error('The vision endpoint returned something that is not JSON'); }
  const msg = parsed.choices && parsed.choices[0] && parsed.choices[0].message;
  let text = msg && msg.content;
  if (Array.isArray(text)) text = text.map((p) => p.text || '').join('');
  return cleanTranscript(text);
}

function cleanTranscript(text) {
  let t = String(text || '').trim();
  // models sometimes wrap the answer in a code fence
  const fence = t.match(/^```[a-z]*\n([\s\S]*?)\n```$/i);
  if (fence) t = fence[1].trim();
  return t;
}

async function transcribeFile(settings, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) throw new Error('The vision model reads PNG, JPG, WebP and GIF images. Convert ' + ext + ' files first.');
  return transcribeImageBuffer(settings, fs.readFileSync(filePath), mime);
}

async function testConnection(settings) {
  // a 1x1 white PNG: proves the endpoint accepts image input for this model
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const s = Object.assign({}, settings, { vlm: Object.assign({}, settings.vlm, { prompt: 'Reply with the single word: ready', maxTokens: 20, timeoutMs: 60000 }) });
  const reply = await transcribeImageBuffer(s, png, 'image/png');
  return { ok: true, model: (settings.vlm || {}).model, reply: reply.slice(0, 80) };
}

module.exports = { isConfigured, transcribeFile, transcribeImageBuffer, testConnection, DEFAULT_PROMPT, IMAGE_MIME };
