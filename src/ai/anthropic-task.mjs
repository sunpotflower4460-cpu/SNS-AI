import { consumeUsage } from '../ops/budget.mjs';
import { parseJsonText } from '../lib/openai.mjs';

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2026-10-21';
const DEFAULT_MODEL = 'claude-haiku-5-5';
// Anthropic's structured-output JSON Schema support does not accept these constraint keywords.
// They are removed from the schema sent to the API and enforced locally after parsing instead, so
// callers keep the same contract they have with the strict OpenAI/Groq paths.
const UNSUPPORTED_SCHEMA_KEYS = new Set(['maxItems', 'minimum', 'maximum']);

function apiKey() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    const error = new Error('Missing ANTHROPIC_API_KEY.');
    error.code = 'ANTHROPIC_KEY_MISSING';
    throw error;
  }
  return key;
}

function resolveModel(account, model) {
  return model || account?.ai?.anthropicModel || process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
}

function sanitizeSchema(value) {
  if (Array.isArray(value)) return value.map((entry) => sanitizeSchema(entry));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    result[key] = sanitizeSchema(entry);
  }
  return result;
}

function schemaValidationError(message, path) {
  const error = new Error(`Anthropic response failed schema validation at ${path}: ${message}`);
  error.code = 'ANTHROPIC_SCHEMA_VALIDATION';
  error.path = path;
  return error;
}

function validateAgainstSchema(value, schema, path = '$') {
  if (!schema || typeof schema !== 'object') return;

  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) {
      throw schemaValidationError(`value ${value} is below minimum ${schema.minimum}`, path);
    }
    if (schema.maximum != null && value > schema.maximum) {
      throw schemaValidationError(`value ${value} is above maximum ${schema.maximum}`, path);
    }
  }

  if (Array.isArray(value)) {
    if (schema.maxItems != null && value.length > schema.maxItems) {
      throw schemaValidationError(`array has ${value.length} items, above maxItems ${schema.maxItems}`, path);
    }
    if (schema.items) value.forEach((entry, index) => validateAgainstSchema(entry, schema.items, `${path}[${index}]`));
    return;
  }

  if (value && typeof value === 'object' && schema.properties && typeof schema.properties === 'object') {
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (Object.hasOwn(value, key)) validateAgainstSchema(value[key], propertySchema, `${path}.${key}`);
    }
  }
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
