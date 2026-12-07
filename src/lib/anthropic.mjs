import { consumeUsage } from '../ops/budget.mjs';

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2026-10-21';
// Generation routes default to the current Sonnet tier when neither the route nor the account names
// a Claude model. The cheap-task path (src/ai/anthropic-task.mjs) keeps its own Haiku default; this
// module serves the main generation path (post generation / naturalization review), where the
// quality bar is the Sonnet class.
export const ANTHROPIC_GENERATION_DEFAULT_MODEL = 'claude-sonnet-5-5';
// Output caps below this made Claude's structured replies truncate in practice (the research-triage
// rollout needed 8192 for a 20-item JSON answer). max_tokens is a ceiling, not a target - the API
// bills what is actually generated - so generation routes never go below it.
export const ANTHROPIC_MIN_MAX_TOKENS = 8192;
// Anthropic's structured-output JSON Schema support does not accept these constraint keywords.
// They are removed from the schema sent to the API and enforced locally after parsing instead, so
// callers keep the same contract they have with the strict OpenAI/Groq paths. Shared with
// src/ai/anthropic-task.mjs, which re-exports these helpers.
const UNSUPPORTED_SCHEMA_KEYS = new Set(['maxItems', 'minimum', 'maximum']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function anthropicApiKey() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    const error = new Error('Missing ANTHROPIC_API_KEY.');
    error.code = 'ANTHROPIC_KEY_MISSING';
    throw error;
  }
  return key;
}

export function sanitizeSchema(value) {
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

export function validateAgainstSchema(value, schema, path = '$') {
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

// Model resolution for generation routes, aligned with the cheap-task priority in
// src/ai/anthropic-task.mjs (explicit argument, then account config, then environment) with two
// generation-specific twists: a non-Claude argument (e.g. an OpenAI model id that leaked in through
// the generic fallback chain in resolveGenerationModel) is never sent to Anthropic - it falls
// through to the account's configured Claude model - and the final default is the Sonnet tier
// rather than Haiku, because this module backs quality-sensitive generation.
export function resolveAnthropicGenerationModel(account, model) {
  if (typeof model === 'string' && model.startsWith('claude')) return model;
  return account?.ai?.anthropicModel || process.env.ANTHROPIC_MODEL || ANTHROPIC_GENERATION_DEFAULT_MODEL;
}

function messagesText(parsed) {
  if (!Array.isArray(parsed?.content)) return '';
  return parsed.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

async function messagesRequest(body, { retries = 2 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(`${ANTHROPIC_BASE}/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': anthropicApiKey(),
          'anthropic-version': ANTHROPIC_VERSION,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });
    } catch (error) {
      if (attempt >= retries) throw error;
      await sleep(Math.min(750 * (2 ** attempt), 8_000));
      continue;
    }
    const parsed = await response.json().catch(() => ({}));
    if (response.ok) return parsed;
    if ((response.status === 429 || response.status >= 500) && attempt < retries) {
      const retryAfter = Number(response.headers.get('retry-after') || 0);
      await sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : Math.min(750 * (2 ** attempt), 8_000));
      continue;
    }
    const error = new Error(parsed?.error?.message || `Anthropic API failed with ${response.status}`);
    error.status = response.status;
    error.body = parsed;
    throw error;
  }
}

// The Anthropic counterpart of openaiRequest for the generation path, with the same accounting
// contract: the API key is checked BEFORE any budget is consumed (a missing key is not a spend),
// then exactly one 'anthropic' budget unit is charged per logical call - against the isolated
// dry-run preview bucket when meta.dryRun is set, mirroring openaiRequest, so previews can never
// exhaust the account's live generation budget. Returns the concatenated text blocks; JSON parsing
// and post-hoc schema validation stay with the caller, exactly as outputText/parseJsonText do for
// the OpenAI path. Refusals and max_tokens truncations are provider failures, never usable output.
export async function anthropicGenerationRequest({ model, system, user, schema, maxOutputTokens } = {}, meta = {}) {
  anthropicApiKey(); // Fail before consuming budget if the key is simply absent.
  if (meta.accountId && meta.account) {
    // Same reserved-suffix defense as openaiRequest: account ids are free-form config keys used
    // directly as budget-state object keys, so a real account literally named
    // "<x>::dry-run-preview" would otherwise collide with account <x>'s preview counter.
    if (String(meta.accountId).includes('::dry-run-preview')) {
      throw new Error(`Account id "${meta.accountId}" uses the reserved "::dry-run-preview" suffix; rename it in config/accounts.json.`);
    }
    const budgetAccountId = meta.dryRun ? `${meta.accountId}::dry-run-preview` : meta.accountId;
    // Failover calls (Phase 3: an OpenAI credits/quota failure re-served here) are marked in the
    // usage ledger so an operator can tell a routed Anthropic call from a failed-over one.
    await consumeUsage(budgetAccountId, meta.account, 'anthropic', {
      operation: meta.operation || 'anthropic-generation',
      dryRun: Boolean(meta.dryRun),
      ...(meta.failover ? { failover: true, failoverFrom: meta.failoverFrom || 'openai' } : {})
    });
  }

  const body = {
    model: resolveAnthropicGenerationModel(meta.account, model),
    max_tokens: Math.max(ANTHROPIC_MIN_MAX_TOKENS, Number(maxOutputTokens) || ANTHROPIC_MIN_MAX_TOKENS),
    system: String(system || ''),
    messages: [{ role: 'user', content: String(user || '') }]
  };
  if (schema) body.output_config = { format: { type: 'json_schema', schema: sanitizeSchema(schema) } };

  const parsed = await messagesRequest(body, { retries: Number(meta.retries ?? 2) });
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
  return messagesText(parsed);
}

export const __test = {
  anthropicApiKey,
  sanitizeSchema,
  validateAgainstSchema,
  resolveAnthropicGenerationModel,
  messagesText,
  ANTHROPIC_VERSION,
  ANTHROPIC_GENERATION_DEFAULT_MODEL,
  ANTHROPIC_MIN_MAX_TOKENS
};
