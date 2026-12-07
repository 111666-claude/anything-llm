/* eslint-env jest */

// Replace the singleton ledger with an in-memory implementation matching the
// production contract so plugin behavior is tested without a database.
const mockReserve = jest.fn();
const mockSettle = jest.fn();
const mockFail = jest.fn();
jest.mock("../../../../../utils/helpers/budget/guard", () => ({
  ledger: () => ({
    reserve: (...args) => mockReserve(...args),
    settle: (...args) => mockSettle(...args),
    fail: (...args) => mockFail(...args),
  }),
  remainingNotice: (remaining) =>
    remaining === null ? null : `remaining $${remaining}`,
}));

const { budgetEnforcer } = require("../../../../../utils/agents/aibitat/plugins/budget-enforcer");

/** Minimal AIbitat stand-in with the surface the plugin touches. */
function fakeAibitat() {
  return {
    provider: "openai",
    model: "gpt-4o-mini",
    _aborted: false,
    providerInstance: {
      model: "gpt-4o-mini",
      getCumulativeUsage: jest
        .fn()
        .mockReturnValue({ prompt_tokens: 1000, completion_tokens: 200 }),
    },
    socket: { send: jest.fn() },
    introspect: jest.fn(),
    abort: jest.fn(),
    terminate: jest.fn(),
    onTerminate: jest.fn(),
    onError: jest.fn(),
    reply: jest.fn().mockResolvedValue("agent answer"),
  };
}

const WORKSPACE = { id: 3, dailyBudgetUsd: 1.0, budgetUnknownPolicy: "deny" };

function install(workspace = WORKSPACE) {
  const aibitat = fakeAibitat();
  budgetEnforcer.plugin({ workspace, source: "agent" }).setup(aibitat);
  return aibitat;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockReserve.mockResolvedValue({
    skipped: false,
    allowed: true,
    entry: { request_id: "req-1" },
    remaining: 0.9,
  });
  mockSettle.mockResolvedValue({ status: "settled" });
  mockFail.mockResolvedValue({ status: "failed" });
});

describe("budget-enforcer plugin", () => {
  it("is a no-op when the workspace has no budget configured", () => {
    const aibitat = fakeAibitat();
    const originalReply = aibitat.reply;
    budgetEnforcer
      .plugin({ workspace: { id: 1, dailyBudgetUsd: null } })
      .setup(aibitat);
    expect(aibitat.reply).toBe(originalReply);
    expect(mockReserve).not.toHaveBeenCalled();
  });

  it("reserves before each reply and settles with cumulative usage after", async () => {
    const aibitat = install();
    const result = await aibitat.reply({ from: "USER", to: "AGENT" });

    expect(result).toBe("agent answer");
    expect(mockReserve).toHaveBeenCalledTimes(1);
    expect(mockReserve).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: WORKSPACE,
        source: "agent",
        provider: "openai",
        model: "gpt-4o-mini",
      })
    );
    expect(mockSettle).toHaveBeenCalledWith("req-1", {
      usage: { prompt_tokens: 1000, completion_tokens: 200 },
      provider: "openai",
      model: "gpt-4o-mini",
    });
    // The remaining-balance notice is surfaced to the user.
    expect(aibitat.introspect).toHaveBeenCalledWith("remaining $0.9");
  });

  it("does not call the model when the reservation is rejected, and notifies the user", async () => {
    mockReserve.mockResolvedValue({
      allowed: false,
      reason: "budget exhausted",
      remaining: 0,
    });
    const aibitat = fakeAibitat();
    const originalReply = aibitat.reply;
    budgetEnforcer.plugin({ workspace: WORKSPACE }).setup(aibitat);

    const result = await aibitat.reply({ from: "USER", to: "AGENT" });

    expect(result).toBeNull();
    expect(originalReply).not.toHaveBeenCalled(); // wrapped original never ran
    expect(aibitat.abort).toHaveBeenCalled();
    // terminate must fire so the ephemeral HTTP handler's waitForClose resolves.
    expect(aibitat.terminate).toHaveBeenCalled();
    expect(mockSettle).not.toHaveBeenCalled();
    const failureFrame = JSON.parse(aibitat.socket.send.mock.calls[0][0]);
    expect(failureFrame).toEqual({
      type: "wssFailure",
      content: "budget exhausted",
    });
  });

  it("releases the hold and rethrows when the wrapped reply throws", async () => {
    const boom = new Error("provider down");
    const failing = fakeAibitat();
    failing.reply = jest.fn().mockRejectedValue(boom);
    budgetEnforcer.plugin({ workspace: WORKSPACE }).setup(failing);

    await expect(
      failing.reply({ from: "USER", to: "AGENT" })
    ).rejects.toThrow("provider down");
    expect(mockFail).toHaveBeenCalledWith("req-1");
    expect(mockSettle).not.toHaveBeenCalled();
  });

  it("releases the hold when the run was aborted mid-completion", async () => {
    const aborting = fakeAibitat();
    aborting.reply = jest.fn().mockImplementation(async () => {
      aborting._aborted = true;
      return null;
    });
    budgetEnforcer.plugin({ workspace: WORKSPACE }).setup(aborting);

    const result = await aborting.reply({ from: "USER", to: "AGENT" });
    expect(result).toBeNull();
    expect(mockFail).toHaveBeenCalledWith("req-1");
    expect(mockSettle).not.toHaveBeenCalled();
  });

  it("passes straight through to the original reply when enforcement is skipped", async () => {
    mockReserve.mockResolvedValue({ skipped: true, allowed: true });
    const aibitat = install();
    await aibitat.reply({ from: "USER", to: "AGENT" });
    expect(mockSettle).not.toHaveBeenCalled();
    expect(mockFail).not.toHaveBeenCalled();
  });
});
