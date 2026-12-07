const {
  FIXED_PRICE_TABLE,
  FREE_PROVIDERS,
  lookupPrice,
  priceUsage,
} = require("../../../../utils/helpers/budget/fixedPricing");

describe("fixedPricing.lookupPrice", () => {
  it("returns the configured price for a known provider/model", () => {
    const quote = lookupPrice("openai", "gpt-4o-mini");
    expect(quote).toEqual({
      price: FIXED_PRICE_TABLE.openai["gpt-4o-mini"],
      free: false,
    });
  });

  it("matches model ids case-insensitively", () => {
    const quote = lookupPrice("openai", "GPT-4O-MINI");
    expect(quote.free).toBe(false);
    expect(quote.price).toEqual(FIXED_PRICE_TABLE.openai["gpt-4o-mini"]);
  });

  it("resolves local providers to a zero price, never unknown", () => {
    for (const provider of FREE_PROVIDERS) {
      expect(lookupPrice(provider, "any-local-model")).toEqual({
        price: { input: 0, output: 0 },
        free: true,
      });
    }
  });

  it("returns null for a priced provider with an unlisted model", () => {
    expect(lookupPrice("openai", "gpt-totally-new-999")).toBeNull();
  });

  it("returns null for an unknown provider slug", () => {
    expect(lookupPrice("mystery-cloud", "some-model")).toBeNull();
  });

  it("returns null for missing provider or model arguments", () => {
    expect(lookupPrice(null, "gpt-4o")).toBeNull();
    expect(lookupPrice(undefined, undefined)).toBeNull();
    expect(lookupPrice("openai", null)).toBeNull();
    expect(lookupPrice("openai", "")).toBeNull();
  });

  it("never lets unknown prices silently resolve to zero", () => {
    // The whole point of the fixed table: a lookup miss must be distinguishable
    // from a genuinely free model so the ledger can apply its policy.
    expect(lookupPrice("generic-openai", "proxy-model")).toBeNull();
    expect(lookupPrice("openai", "gpt-totally-new-999")).toBeNull();
  });
});

describe("fixedPricing.priceUsage", () => {
  const price = { input: 2.0, output: 8.0 }; // USD per 1M tokens

  it("bills prompt and completion tokens at their respective rates", () => {
    // 1,000,000 prompt = $2.00; 500,000 completion = $4.00
    const cost = priceUsage(price, {
      prompt_tokens: 1_000_000,
      completion_tokens: 500_000,
    });
    expect(cost.inputCost).toBeCloseTo(2.0, 6);
    expect(cost.outputCost).toBeCloseTo(4.0, 6);
    expect(cost.totalCost).toBeCloseTo(6.0, 6);
  });

  it("coerces missing/garbage token counts to zero", () => {
    const cost = priceUsage(price, {
      prompt_tokens: "nope",
      completion_tokens: -50,
    });
    expect(cost.totalCost).toBe(0);
  });

  it("treats absent usage as zero tokens", () => {
    expect(priceUsage(price).totalCost).toBe(0);
    expect(priceUsage(price, null).totalCost).toBe(0);
  });

  it("rounds to microcents so floating point tails do not accumulate", () => {
    // 333,333 prompt tokens at $2/M -> 0.666666, rounded to 6 dp
    const cost = priceUsage(price, { prompt_tokens: 333_333 });
    expect(cost.inputCost).toBe(0.666666);
    expect(String(cost.inputCost).split(".")[1].length).toBeLessThanOrEqual(6);
  });

  it("prices a real small request exactly as the ledger will bill it", () => {
    // gpt-4o-mini: $0.15/M input, $0.60/M output
    const mini = FIXED_PRICE_TABLE.openai["gpt-4o-mini"];
    const cost = priceUsage(mini, {
      prompt_tokens: 12_500,
      completion_tokens: 800,
    });
    // 12_500 * 0.15/1e6 = 0.001875; 800 * 0.60/1e6 = 0.00048
    expect(cost.inputCost).toBeCloseTo(0.001875, 8);
    expect(cost.outputCost).toBeCloseTo(0.00048, 8);
    expect(cost.totalCost).toBeCloseTo(0.002355, 8);
  });
});
