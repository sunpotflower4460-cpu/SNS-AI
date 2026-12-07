import { consumeUsage } from '../ops/budget.mjs';
import { parseJsonText } from '../lib/openai.mjs';
import { anthropicApiKey, sanitizeSchema, validateAgainstSchema, __test as anthropicLibTest } from '../lib/anthropic.mjs';

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = anthropicLibTest.ANTHROPIC_VERSION;
const DEFAULT_MODEL = 'claude-haiku-5-5';

// The key check and the structured-output schema helpers (strip unsupported constraint keywords
// before sending, enforce them locally after parsing) are shared with the generation path in
// src/lib/anthropic.mjs; this module keeps only the cheap-task specifics (Haiku default, the
// per-task budget operation name, no dry-run preview bucket).
const apiKey = anthropicApiKey;

function resolveModel(account, model) {
  return model || account?.ai?.anthropicModel || process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
}

function responseText(parsed) {
  if (!Array.isArray(parsed?.content)) return '';
  return parsed.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

// Anthropic implementation of the same cheap-task interface Groq/OpenAI implement
// (src/ai/groq.mjs, src/ai/openai-task.mjs), for triage-style tasks only. It uses the Messages API
// directly with fetch (no SDK, matching this repository's zero-dependency style) and goes through
// the same budget guard as every other provider, under its own 'anthropic' kind /
// budgets.anthropicCallsPerDay limit. Unlike Groq it does not set temperature: the caller contract
// for these tasks does not require it, and the omission keeps the request to the fields this
// integration deliberately supports.
export async function runAnthropicTask(accountId, account, task, { system, user, schema, model, maxOutputTokens } = {}) {
  apiKey(); // Fail before consuming budget if the key is simply absent - a missing key is not a spend.
  await consumeUsage(accountId, account, 'anthropic', { operation: `anthropic:${task}` });

  const body = {
    model: resolveModel(account, model),
    max_tokens: Number(maxOutputTokens || 8192),
    system: String(system || ''),
    messages: [{ role: 'user', content: String(user || '') }]
  };
  if (schema) body.output_config = { format: { type: 'json_schema', schema: sanitizeSchema(schema) } };

  const response = await fetch(`${ANTHROPIC_BASE}/v1/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey(),
      'anthropic-version': ANTHROPIC_VERSION,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const parsed = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(parsed?.error?.message || `Anthropic API failed with ${response.status}`);
    error.status = response.status;
    error.body = parsed;
    throw error;
  }
  // A refusal or a token-truncated reply is not a usable task result, even if the partial content
  // happens to parse - treat both as provider failures so runAiTask can fall forward.
  if (parsed.stop_reason === 'refusal') {
    const error = new Error('Anthropic refused the request.');
    error.code = 'ANTHROPIC_REFUSAL';
    error.body = parsed;
    throw error;
  }
  if (parsed.stop_reason === 'max_tokens') {
    const error = new Error('Anthropic response was truncated by max_tokens.');
    error.code = 'ANTHROPIC_TRUNCATED';
    error.body = parsed;
    throw error;
  }

  const text = responseText(parsed);
  if (schema) {
    const data = parseJsonText(text);
    validateAgainstSchema(data, schema);
    return { data, raw: parsed };
  }
  return { text, raw: parsed };
}

export const __test = { apiKey, resolveModel, sanitizeSchema, validateAgainstSchema, DEFAULT_MODEL, ANTHROPIC_VERSION };
