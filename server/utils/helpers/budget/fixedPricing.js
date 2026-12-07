/**
 * Fixed, version-controlled model price table used by the per-workspace daily
 * budget ledger.
 *
 * Unlike `utils/helpers/modelPricing`, which fetches live prices from
 * models.dev, this table is intentionally static: a budget must be auditable
 * against exactly the rates that were in force when a request was settled, so
 * prices never change out from under an operator between releases. Adding or
 * re-pricing a model means editing this file (and adding a test).
 *
 * Rates are USD per 1,000,000 tokens, matching the models.dev cost shape used
 * elsewhere in the codebase. Only the fields the ledger actually bills
 * (`input`, `output`) are required; cached-token and reasoning surcharges are
 * not represented here and fall through to the matching base rate.
 */

/**
 * @typedef {Object} FixedModelPrice
 * @property {number} input - USD per 1M prompt tokens
 * @property {number} output - USD per 1M completion tokens
 */

/**
 * AnythingLLM provider slug -> model id -> price.
 * Provider/model pairs NOT listed here have an unknown price and are handled
 * explicitly by the ledger (never silently billed as zero).
 *
 * @type {Record<string, Record<string, FixedModelPrice>>}
 */
const FIXED_PRICE_TABLE = Object.freeze({
  openai: Object.freeze({
    "gpt-4o": Object.freeze({ input: 2.5, output: 10.0 }),
    "gpt-4o-mini": Object.freeze({ input: 0.15, output: 0.6 }),
    "gpt-4.1": Object.freeze({ input: 2.0, output: 8.0 }),
    "gpt-4.1-mini": Object.freeze({ input: 0.4, output: 1.6 }),
    "gpt-4.1-nano": Object.freeze({ input: 0.1, output: 0.4 }),
    "o4-mini": Object.freeze({ input: 1.1, output: 4.4 }),
    "gpt-5": Object.freeze({ input: 1.25, output: 10.0 }),
  }),
  anthropic: Object.freeze({
    "claude-sonnet-4-5": Object.freeze({ input: 3.0, output: 15.0 }),
    "claude-opus-4-5": Object.freeze({ input: 5.0, output: 25.0 }),
    "claude-haiku-4-5": Object.freeze({ input: 1.0, output: 5.0 }),
  }),
  gemini: Object.freeze({
    "gemini-2.5-pro": Object.freeze({ input: 1.25, output: 10.0 }),
    "gemini-2.5-flash": Object.freeze({ input: 0.3, output: 2.5 }),
  }),
  deepseek: Object.freeze({
    "deepseek-chat": Object.freeze({ input: 0.27, output: 1.1 }),
    "deepseek-reasoner": Object.freeze({ input: 0.55, output: 2.19 }),
  }),
  groq: Object.freeze({
    "llama-3.3-70b-versatile": Object.freeze({
      input: 0.59,
      output: 0.79,
    }),
  }),
});

/**
 * Providers whose models run entirely on the operator's own infrastructure.
 * They generate no billable API spend, so they always resolve to a zero
 * price rather than an "unknown" one. Keep this aligned with
 * `modelPricing.FREE_PROVIDERS`; only the locally-hostable slugs are included.
 */
const FREE_PROVIDERS = Object.freeze([
  "ollama",
  "lmstudio",
  "localai",
  "koboldcpp",
  "textgenwebui",
  "omlx",
  "lemonade",
  "llmman",
  "foundry",
]);

function isNonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Looks up the fixed price for a provider/model pair.
 *
 * Matching is case-insensitive on the model id because connectors do not
 * canonicalize model names. The provider slug must match exactly.
 *
 * @param {string|null|undefined} providerSlug - AnythingLLM provider slug
 * @param {string|null|undefined} model - model id used for the completion
 * @returns {{price: FixedModelPrice, free: boolean}|null}
 *   - `{price, free: false}` for a priced model
 *   - `{price: {input: 0, output: 0}, free: true}` for a local/free provider
 *   - `null` when the price is genuinely unknown. Callers must NOT bill zero:
 *     the ledger's unknown-price policy decides what happens instead.
 */
function lookupPrice(providerSlug = null, model = null) {
  if (!providerSlug || typeof providerSlug !== "string") return null;

  if (FREE_PROVIDERS.includes(providerSlug))
    return { price: { input: 0, output: 0 }, free: true };

  const providerTable = FIXED_PRICE_TABLE[providerSlug];
  if (!providerTable || !model || typeof model !== "string") return null;

  if (providerTable[model]) return { price: providerTable[model], free: false };

  const lowerModel = model.toLowerCase();
  const pricedEntry = Object.keys(providerTable).find(
    (candidate) => candidate.toLowerCase() === lowerModel
  );
  if (pricedEntry) return { price: providerTable[pricedEntry], free: false };

  return null;
}

/**
 * Calculates the USD cost of a usage record against a fixed price.
 *
 * Token counts are coerced to non-negative numbers; a missing count is treated
 * as zero tokens for that side (the ledger separately tracks whether usage
 * data was present at all). Costs are rounded to whole microcents to avoid
 * floating-point drift accumulating across a day's requests.
 *
 * @param {FixedModelPrice} price
 * @param {{prompt_tokens?: number, completion_tokens?: number}} usage
 * @returns {{inputCost: number, outputCost: number, totalCost: number}}
 */
function priceUsage(price, usage = {}) {
  const promptTokens = Number(usage?.prompt_tokens);
  const completionTokens = Number(usage?.completion_tokens);
  const safePrompt = isNonNegativeFinite(promptTokens) ? promptTokens : 0;
  const safeCompletion = isNonNegativeFinite(completionTokens)
    ? completionTokens
    : 0;

  const round = (value) => Math.round(value * 1_000_000) / 1_000_000;
  const inputCost = round((safePrompt / 1_000_000) * price.input);
  const outputCost = round((safeCompletion / 1_000_000) * price.output);
  return {
    inputCost,
    outputCost,
    totalCost: round(inputCost + outputCost),
  };
}

module.exports = {
  FIXED_PRICE_TABLE,
  FREE_PROVIDERS,
  lookupPrice,
  priceUsage,
};
