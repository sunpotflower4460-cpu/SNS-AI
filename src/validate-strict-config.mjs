import { loadConfig, mergeSection } from './lib/config.mjs';
import { assertPublicHttpsUrl } from './lib/http.mjs';
import { validateConfig } from './validate-config.mjs';
import { X_MAX_IMAGE_BYTES } from './providers/x.mjs';
import { loadBrandsFile, validateBrands } from './brands/registry.mjs';
import { loadBudgetPolicy } from './budget/governor.mjs';
import { readFile } from 'node:fs/promises';

const MEDIA_STRATEGIES = new Set(['none', 'fixed', 'external', 'pool', 'endpoint', 'generate', 'auto', 'hunter']);
// The values resolveMedia() actually branches on for `strategy: auto`. A typo here does not error where
// it is written - it falls through every branch and resurfaces later as the misleading
// "Unsupported media strategy: auto" (see src/lib/media.mjs).
const INSTAGRAM_DECISIONS = new Set(['none', 'library', 'search', 'generate']);

// Delegates to the same mergeSection the runtime actually uses (src/lib/config.mjs), instead of a
// separate shallow merge, so a partial per-account override of a nested sub-object (safety.anomalyBrake,
// generation.naturalization, media.qa, monetization.affiliate) is validated against what the runtime
// will actually see, not a copy that dropped the untouched sibling defaults.
function merged(config, account, key) {
  return mergeSection(config.defaults, account, key);
}

function strictPositiveInteger(errors, id, label, value) {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    errors.push(`${id}: ${label} must be a positive integer`);
  }
}

function strictNonNegativeInteger(errors, id, label, value) {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    errors.push(`${id}: ${label} must be a non-negative integer`);
  }
}

function strictNonNegativeNumber(errors, id, label, value) {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    errors.push(`${id}: ${label} must be a non-negative finite number`);
  }
}

function strictBoolean(errors, id, label, value) {
  if (value == null) return;
  if (typeof value !== 'boolean') errors.push(`${id}: ${label} must be a boolean`);
}

function strictRange(errors, id, label, value, min, max) {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    errors.push(`${id}: ${label} must be a number in ${min}..${max}`);
  }
}

function strictObject(errors, id, label, value) {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${id}: ${label} must be an object`);
    return false;
  }
  return true;
}

function validHttps(value) {
  if (typeof value !== 'string') return false;
  try {
    assertPublicHttpsUrl(value);
    return true;
  } catch {
    return false;
  }
}

export function validateStrictConfig(config) {
  const errors = [...validateConfig(config)];
  for (const [id, account] of Object.entries(config.accounts || {})) {
    if (!account || typeof account !== 'object' || Array.isArray(account)) continue;
    strictBoolean(errors, id, 'enabled', account.enabled);
    if (account.credentialKey != null && (typeof account.credentialKey !== 'string' || !account.credentialKey.trim())) {
      errors.push(`${id}: credentialKey must be a non-empty string`);
    }

    const generation = merged(config, account, 'generation');
    strictPositiveInteger(errors, id, 'generation.maxChars', generation.maxChars);
    if (strictObject(errors, id, 'generation.naturalization', generation.naturalization) && generation.naturalization) {
      const naturalization = generation.naturalization;
      strictBoolean(errors, id, 'generation.naturalization.enabled', naturalization.enabled);
      strictBoolean(errors, id, 'generation.naturalization.deepReview', naturalization.deepReview);
      strictBoolean(errors, id, 'generation.naturalization.reviewAlways', naturalization.reviewAlways);
      strictRange(errors, id, 'generation.naturalization.minNaturalness', naturalization.minNaturalness, 0, 100);
      strictRange(errors, id, 'generation.naturalization.maxAiPatternRisk', naturalization.maxAiPatternRisk, 0, 100);
      strictRange(errors, id, 'generation.naturalization.minVoiceFit', naturalization.minVoiceFit, 0, 100);
      if (naturalization.maxIssues != null && (typeof naturalization.maxIssues !== 'number' || !Number.isInteger(naturalization.maxIssues) || naturalization.maxIssues < 1 || naturalization.maxIssues > 8)) {
        errors.push(`${id}: generation.naturalization.maxIssues must be an integer 1..8`);
      }
      if (naturalization.model != null && typeof naturalization.model !== 'string') {
        errors.push(`${id}: generation.naturalization.model must be a string`);
      }
      if (naturalization.provider != null && typeof naturalization.provider !== 'string') {
        errors.push(`${id}: generation.naturalization.provider must be a string`);
      }
    }

    const safety = merged(config, account, 'safety');
    // These two are the fail-closed knobs: src/lib/safety.mjs coerces a non-number maxPostsPerDay to 0
    // (blocks every slot) and a non-number minMinutesBetweenPosts to Infinity (never posts again). The
    // resulting `rate-limited` status is deliberately not fatal, so a `"2"` typed as a string here would
    // leave every workflow green while nothing is ever published. The loose validator's Number() coercion
    // accepts strings, so this strict type check is the only thing that catches it.
    strictNonNegativeInteger(errors, id, 'safety.maxPostsPerDay', safety.maxPostsPerDay);
    strictNonNegativeNumber(errors, id, 'safety.minMinutesBetweenPosts', safety.minMinutesBetweenPosts);
    strictNonNegativeInteger(errors, id, 'safety.maxLinks', safety.maxLinks);
    strictNonNegativeInteger(errors, id, 'safety.maxHashtags', safety.maxHashtags);
    strictBoolean(errors, id, 'safety.moderation', safety.moderation);
    strictObject(errors, id, 'safety.anomalyBrake', safety.anomalyBrake);
    strictBoolean(errors, id, 'safety.anomalyBrake.enabled', safety.anomalyBrake?.enabled);

    const analytics = merged(config, account, 'analytics');
    strictBoolean(errors, id, 'analytics.enabled', analytics.enabled);
    strictPositiveInteger(errors, id, 'analytics.maxAgeDays', analytics.maxAgeDays);
    if (analytics.enabled !== false) {
      if (!Array.isArray(analytics.checkpointsMinutes) || analytics.checkpointsMinutes.length === 0) {
        errors.push(`${id}: analytics.checkpointsMinutes must contain at least one checkpoint when analytics is enabled`);
      } else {
        for (const value of analytics.checkpointsMinutes) strictPositiveInteger(errors, id, 'analytics.checkpointsMinutes[]', value);
      }
    }

    const learning = merged(config, account, 'learning');
    strictBoolean(errors, id, 'learning.enabled', learning.enabled);
    strictBoolean(errors, id, 'learning.adaptiveSchedule', learning.adaptiveSchedule);

    const research = merged(config, account, 'research');
    strictBoolean(errors, id, 'research.webSearch', research.webSearch);
    strictBoolean(errors, id, 'research.trendIntelligence', research.trendIntelligence);

    const resilience = merged(config, account, 'resilience');
    strictBoolean(errors, id, 'resilience.enabled', resilience.enabled);

    const budgets = merged(config, account, 'budgets');
    strictBoolean(errors, id, 'budgets.enabled', budgets.enabled);
    if (budgets.enabled !== false) {
      for (const key of ['openaiCallsPerDay', 'webSearchCallsPerDay', 'mediaCallsPerDay', 'imageGenerationsPerDay', 'videoGenerationsPerDay', 'groqCallsPerDay', 'anthropicCallsPerDay']) {
        strictNonNegativeInteger(errors, id, `budgets.${key}`, budgets[key]);
      }
    }

    const ai = merged(config, account, 'ai');
    strictBoolean(errors, id, 'ai.allowFallback', ai.allowFallback);
    if (ai.providers != null && !(Array.isArray(ai.providers) && ai.providers.every((name) => typeof name === 'string'))) {
      errors.push(`${id}: ai.providers must be an array of strings`);
    }
    if (ai.groqModel != null && typeof ai.groqModel !== 'string') errors.push(`${id}: ai.groqModel must be a string`);
    if (ai.openaiTriageModel != null && typeof ai.openaiTriageModel !== 'string') errors.push(`${id}: ai.openaiTriageModel must be a string`);
    if (ai.anthropicModel != null && typeof ai.anthropicModel !== 'string') errors.push(`${id}: ai.anthropicModel must be a string`);
    // Anthropic has its own paid API surface, so selecting it anywhere (account-wide providers, a
    // per-task provider list, a router tier, or the naturalization deep review) without a daily cap
    // would silently opt the account into uncapped Claude spend. Require the cap explicitly
    // instead of inheriting that risk.
    const providerLists = [ai.providers, ...Object.values(ai.tasks && typeof ai.tasks === 'object' ? ai.tasks : {}).map((task) => task?.providers)];
    const anthropicSelected = providerLists.some((list) => Array.isArray(list) && list.includes('anthropic'))
      || Object.values(ai.router && typeof ai.router === 'object' ? ai.router : {}).some((route) => route?.provider === 'anthropic')
      || generation.naturalization?.provider === 'anthropic';
    if (budgets.enabled !== false && anthropicSelected && budgets.anthropicCallsPerDay == null) {
      errors.push(`${id}: budgets.anthropicCallsPerDay is required when Anthropic is selected`);
    }

    const linkPolicy = merged(config, account, 'linkPolicy');
    strictBoolean(errors, id, 'linkPolicy.preferNoLink', linkPolicy.preferNoLink);
    strictBoolean(errors, id, 'linkPolicy.includeSourceUrl', linkPolicy.includeSourceUrl);
    if (linkPolicy.maxUrlPostsPerWeek != null) strictNonNegativeInteger(errors, id, 'linkPolicy.maxUrlPostsPerWeek', linkPolicy.maxUrlPostsPerWeek);
    if (linkPolicy.maxUrlPostsPerDay != null) strictNonNegativeInteger(errors, id, 'linkPolicy.maxUrlPostsPerDay', linkPolicy.maxUrlPostsPerDay);
    if (linkPolicy.purposes != null && !(Array.isArray(linkPolicy.purposes) && linkPolicy.purposes.every((value) => typeof value === 'string'))) {
      errors.push(`${id}: linkPolicy.purposes must be an array of strings`);
    }

    const directFetch = merged(config, account, 'research').directFetch === true;
    if (directFetch) {
      strictPositiveInteger(errors, id, 'research.minDirectCandidates', merged(config, account, 'research').minDirectCandidates);
      strictPositiveInteger(errors, id, 'research.maxTriageCandidates', merged(config, account, 'research').maxTriageCandidates);
    }

    const experiments = merged(config, account, 'experiments');
    strictBoolean(errors, id, 'experiments.enabled', experiments.enabled);

    const artist = merged(config, account, 'artist');
    if (artist.hybridMode != null) strictBoolean(errors, id, 'artist.hybridMode', artist.hybridMode);
    if (artist.maxDirectPromotionShare != null && (typeof artist.maxDirectPromotionShare !== 'number' || artist.maxDirectPromotionShare < 0 || artist.maxDirectPromotionShare > 1)) {
      errors.push(`${id}: artist.maxDirectPromotionShare must be 0..1`);
    }

    const media = merged(config, account, 'media');
    const strategy = media.strategy || 'none';
    if (!MEDIA_STRATEGIES.has(strategy)) errors.push(`${id}: unsupported media.strategy "${strategy}"`);
    strictBoolean(errors, id, 'media.internalImageGeneration', media.internalImageGeneration);
    strictBoolean(errors, id, 'media.internalVideoGeneration', media.internalVideoGeneration);
    strictBoolean(errors, id, 'media.acquireFromCanonical', media.acquireFromCanonical);
    if (media.defaultInstagramDecision != null && !INSTAGRAM_DECISIONS.has(media.defaultInstagramDecision)) {
      errors.push(`${id}: unsupported media.defaultInstagramDecision "${media.defaultInstagramDecision}" (expected ${[...INSTAGRAM_DECISIONS].join(', ')})`);
    }
    // Type-checked first so a malformed value (e.g. "15MB", null) can't slip past via Number() -> NaN,
    // where `NaN > X_MAX_IMAGE_BYTES` is false and the guard below would silently pass.
    strictNonNegativeInteger(errors, id, 'media.maxHostedImageBytes', media.maxHostedImageBytes);
    if (account.platform === 'x' && strategy !== 'none' && (media.type || 'image') === 'image'
      && typeof media.maxHostedImageBytes === 'number' && media.maxHostedImageBytes > X_MAX_IMAGE_BYTES) {
      errors.push(`${id}: media.maxHostedImageBytes is ${media.maxHostedImageBytes}, above X's ${X_MAX_IMAGE_BYTES}-byte image upload limit; an image between the two can never be published`);
    }
    if (strictObject(errors, id, 'media.qa', media.qa) && media.qa) {
      strictBoolean(errors, id, 'media.qa.enabled', media.qa.enabled);
      strictBoolean(errors, id, 'media.qa.selectedSemanticReview', media.qa.selectedSemanticReview);
    }

    if (media.endpoint != null && media.endpoint !== '' && !validHttps(media.endpoint)) {
      errors.push(`${id}: media.endpoint must be a valid HTTPS URL to a public network destination`);
    }
    if (['fixed', 'external'].includes(strategy) && media.url != null && media.url !== '' && !validHttps(media.url)) {
      errors.push(`${id}: media.url must be a valid HTTPS URL to a public network destination for ${strategy}`);
    }

    if (media.internalImageGeneration === true && strategy === 'hunter') {
      errors.push(`${id}: media.strategy hunter forbids internalImageGeneration=true (AI images must not stand in for product photos)`);
    }

    const configuredUrls = media.urls ?? media.libraryUrls ?? [];
    if (!Array.isArray(configuredUrls)) {
      errors.push(`${id}: media.urls must be an array`);
    } else {
      for (const [index, url] of configuredUrls.entries()) {
        if (url && !validHttps(url)) errors.push(`${id}: media.urls[${index}] must be a valid HTTPS URL to a public network destination`);
      }
    }
  }

  // Two accounts sharing one credentialKey silently post both accounts' content through the same
  // provider identity - the kind of mistake that is invisible in config review and obvious only after
  // the wrong thing has been published. Grouped by the RESOLVED key (account.credentialKey || id, same
  // fallback doctor.mjs uses at runtime) - an account with no explicit credentialKey still resolves to
  // one keyed by its own id, and that can collide with another account's explicit credentialKey.
  const byCredential = new Map();
  for (const [id, account] of Object.entries(config.accounts || {})) {
    if (!account || typeof account !== 'object') continue;
    const explicit = typeof account.credentialKey === 'string' ? account.credentialKey.trim() : '';
    const key = explicit || id;
    if (!byCredential.has(key)) byCredential.set(key, []);
    byCredential.get(key).push(id);
  }
  for (const [key, ids] of byCredential) {
    if (ids.length > 1) errors.push(`credentialKey "${key}" is shared by ${ids.join(', ')}; each account needs its own credential entry`);
  }

  return [...new Set(errors)];
}

export async function validateRepositoryPolicies(config) {
  const errors = [];
  const brandsFile = await loadBrandsFile();
  errors.push(...validateBrands(brandsFile, Object.keys(config?.accounts || {})));
  const policy = await loadBudgetPolicy();
  if (!(Number(policy.monthlyBudgetUsd) > 0)) errors.push('budget-policy monthlyBudgetUsd must be a positive number');
  const warn = Number(policy.warningThreshold);
  const conservative = Number(policy.conservativeThreshold);
  const hard = Number(policy.hardStopThreshold);
  if (!(warn > 0 && warn < conservative && conservative < hard && hard < 1)) {
    errors.push('budget-policy thresholds must satisfy 0 < warning < conservative < hardStop < 1');
  }
  if (!Array.isArray(policy.protectedOperations) || !policy.protectedOperations.includes('safety')) {
    errors.push('budget-policy must protect safety operations');
  }
  const mediaPolicy = JSON.parse(await readFile(new URL('../config/media-policy.json', import.meta.url), 'utf8'));
  if (mediaPolicy.aiImageGenerationAsProductFallback !== false) errors.push('media-policy must not use AI image generation as a product-image fallback');
  if (mediaPolicy.failClosedOnAmbiguousEntity !== true) errors.push('media-policy must fail closed on ambiguous entity matches');
  return [...new Set(errors)];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = await loadConfig();
  const errors = [...validateStrictConfig(config), ...await validateRepositoryPolicies(config)];
  if (errors.length) {
    console.error(errors.map((error) => `- ${error}`).join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Config OK: ${Object.keys(config.accounts).length} accounts.`);
  }
}
