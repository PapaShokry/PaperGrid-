'use strict';
// LLM provider presets. Every entry speaks the OpenAI-compatible /chat/completions API, which is what
// PaperGrid's AI, vision and embedding settings use. Free-tier terms change often: the "free" text is a
// snapshot from the source named in SOURCE, not a promise. Always check the provider's own page (keyUrl).
const SOURCE = { name: 'llms.free provider list, verified 2026-11-28', url: 'https://llms.free/data/providers.csv' };

const PROVIDERS = [
  { id: 'ollama', name: 'Ollama (this PC)', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:3b', local: true, keyRequired: false, free: 'Free, runs on your PC', keyUrl: 'https://ollama.com/download', note: 'Use Local models in Tools to install and pull models from inside PaperGrid.' },
  { id: 'lmstudio', name: 'LM Studio (this PC)', baseUrl: 'http://127.0.0.1:1234/v1', model: '', local: true, keyRequired: false, free: 'Free, runs on your PC', keyUrl: 'https://lmstudio.ai/', note: 'Start the local server in LM Studio, then pick the loaded model name.' },
  { id: 'llamacpp', name: 'llama.cpp / vLLM / any local server', baseUrl: 'http://127.0.0.1:8080/v1', model: '', local: true, keyRequired: false, free: 'Free, runs on your PC', keyUrl: '', note: 'Any server that exposes /v1/chat/completions works. Change the URL if your port differs.' },
  { id: 'google-ai-studio', name: 'Google AI Studio (Gemini)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', free: 'Free tier, no card. Limits per model, reset 00:00 Pacific', keyUrl: 'https://aistudio.google.com/apikey', note: 'Unpaid free-tier data can be used by Google to improve its products. Handles images (vision) and embeddings.', vision: true, embeddings: true },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b', free: 'Free tier, no card. About 30 requests/min, 1,000/day', keyUrl: 'https://console.groq.com/keys', note: 'Very fast. Free-plan limits differ per model.' },
  { id: 'openrouter', name: 'OpenRouter (free models)', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemma-4-31b-it:free', free: 'Free models marked :free. About 20 requests/min, 50/day without credit', keyUrl: 'https://openrouter.ai/keys', note: 'One key for hundreds of models. Only ids ending in :free cost nothing.', vision: true },
  { id: 'cerebras', name: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'llama3.1-8b', free: 'Trial credits ($5 for 30 days, per source)', keyUrl: 'https://cloud.cerebras.ai/', note: 'Credits, not a permanent free tier.' },
  { id: 'sambanova', name: 'SambaNova Cloud', baseUrl: 'https://api.sambanova.ai/v1', model: 'gpt-oss-120b', free: 'Free tier, no card. About 20 requests/min, 20/day', keyUrl: 'https://cloud.sambanova.ai/apis', note: 'Small daily request cap.' },
  { id: 'nvidia-nim', name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'google/gemma-3-12b-it', free: 'Free tier, no card. Limits not published by NVIDIA', keyUrl: 'https://build.nvidia.com/', note: 'Good for trying many open models.' },
  { id: 'cohere', name: 'Cohere (trial key)', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'command-a-03-2025', free: 'Trial key. About 20 requests/min, 1,000/month. Not for production use', keyUrl: 'https://dashboard.cohere.com/api-keys', note: 'Trial terms forbid commercial use.', embeddings: true },
  { id: 'zai', name: 'Z.AI (GLM)', baseUrl: 'https://api.z.ai/api/paas/v4', model: 'glm-4.7-flash', free: 'Flash models are $0, with a concurrency cap', keyUrl: 'https://z.ai/manage-apikey/apikey-list', note: 'Free only for the Flash models.' },
  { id: 'cloudflare', name: 'Cloudflare Workers AI', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/YOUR_ACCOUNT_ID/ai/v1', model: '@cf/meta/llama-3.1-8b-instruct-fast', free: 'Free tier: 10,000 Neurons per day, no card', keyUrl: 'https://dash.cloudflare.com/profile/api-tokens', note: 'Replace YOUR_ACCOUNT_ID in the URL with your Cloudflare account id.', needsEdit: true },
  { id: 'ovhcloud', name: 'OVHcloud AI Endpoints', baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', model: 'gpt-oss-20b', free: 'About 2 requests/min per IP without a key', keyUrl: 'https://www.ovhcloud.com/en/public-cloud/ai-endpoints/', note: 'Works with no key at a very low rate.', keyRequired: false },
  { id: 'llm7', name: 'LLM7.io (community gateway)', baseUrl: 'https://api.llm7.io/v1', model: 'Qwen3.8-Flash', free: 'Keyless or free token', keyUrl: 'https://llm7.io/', note: 'Third-party gateway. Do not send private documents here.', keyRequired: false, caution: true },
  { id: 'huggingface', name: 'Hugging Face Inference Providers', baseUrl: 'https://router.huggingface.co/v1', model: 'meta-llama/Llama-3.1-8B-Instruct', free: 'Monthly credits, then paid', keyUrl: 'https://huggingface.co/settings/tokens', note: 'Uses credits on your Hugging Face account.' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', free: 'Paid (a free tier may be listed on new accounts)', keyUrl: 'https://platform.openai.com/api-keys', note: 'Vision and embeddings supported.', vision: true, embeddings: true },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', free: 'Paid, top-up balance only', keyUrl: 'https://platform.deepseek.com/api_keys', note: 'Cheap, text only.' },
  { id: 'mistral', name: 'Mistral La Plateforme', baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-small-latest', free: 'Paid. The source reports no API on the free plan', keyUrl: 'https://console.mistral.ai/api-keys', note: 'Check the current plan page.', embeddings: true }
];

const RETIRED = [{ name: 'GitHub Models', note: 'Retired 30 July 2026 according to GitHub Docs, so it is not offered.', url: 'https://docs.github.com/en/github-models' }];

function list() {
  return { source: SOURCE, providers: PROVIDERS, retired: RETIRED };
}

// Ask any OpenAI-compatible server which models it offers. Never throws: returns { ok, models, error }.
async function listModels(baseUrl, apiKey) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!/^https?:\/\//i.test(base)) return { ok: false, models: [], error: 'Enter a base URL first.' };
  try {
    const res = await fetch(base + '/models', {
      headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
      signal: AbortSignal.timeout(15000)
    });
    if (res.status === 401 || res.status === 403) return { ok: false, models: [], error: 'The key was rejected (' + res.status + ').' };
    if (!res.ok) return { ok: false, models: [], error: 'The server answered ' + res.status + ' for /models. Type the model name by hand.' };
    const j = await res.json();
    const arr = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : []);
    const models = arr.map((m) => String(m.id || m.name || '')).filter(Boolean).sort();
    return { ok: true, models };
  } catch (err) {
    return { ok: false, models: [], error: 'Could not reach ' + base + ': ' + err.message };
  }
}

module.exports = { list, listModels, PROVIDERS, SOURCE };
