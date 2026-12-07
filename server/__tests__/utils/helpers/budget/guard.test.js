const {
  remainingNotice,
  resolveBillingTarget,
} = require("../../../../utils/helpers/budget/guard");

describe("resolveBillingTarget", () => {
  afterEach(() => {
    delete process.env.LLM_PROVIDER;
  });

  it("prefers the model router's routed provider and model", () => {
    const target = resolveBillingTarget({
      workspace: { chatProvider: "openai", chatModel: "gpt-4o" },
      routingMetadata: {
        routedTo: { provider: "anthropic", model: "claude-sonnet-4-5" },
      },
      connector: { model: "gpt-4o" },
    });
    expect(target).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
  });

  it("falls back to workspace chat settings then the connector model", () => {
    const target = resolveBillingTarget({
      workspace: { chatProvider: "openai", chatModel: "gpt-4o-mini" },
      routingMetadata: null,
      connector: { model: "gpt-4o-mini" },
      kind: "chat",
    });
    expect(target).toEqual({ provider: "openai", model: "gpt-4o-mini" });
  });

  it("uses the env provider when the workspace has none", () => {
    process.env.LLM_PROVIDER = "groq";
    const target = resolveBillingTarget({
      workspace: { chatProvider: null },
      routingMetadata: null,
      connector: { model: "llama-3.3-70b-versatile" },
    });
    expect(target.provider).toBe("groq");
  });

  it("prefers agent provider/model settings for agent billing", () => {
    const target = resolveBillingTarget({
      workspace: {
        chatProvider: "openai",
        chatModel: "gpt-4o",
        agentProvider: "anthropic",
        agentModel: "claude-haiku-4-5",
      },
      routingMetadata: null,
      connector: null,
      kind: "agent",
    });
    expect(target).toEqual({
      provider: "anthropic",
      model: "claude-haiku-4-5",
    });
  });

  it("returns nulls when nothing identifies a billing target", () => {
    const target = resolveBillingTarget({
      workspace: {},
      routingMetadata: null,
      connector: null,
    });
    expect(target).toEqual({ provider: null, model: null });
  });
});

describe("remainingNotice", () => {
  it("formats the remaining balance in USD with four decimals", () => {
    expect(remainingNotice(0.123456)).toMatch(/0\.1235/);
    expect(remainingNotice(0.123456)).toMatch(/UTC/);
  });

  it("is silent when the workspace has no budget", () => {
    expect(remainingNotice(null)).toBeNull();
    expect(remainingNotice(undefined)).toBeNull();
  });
});
