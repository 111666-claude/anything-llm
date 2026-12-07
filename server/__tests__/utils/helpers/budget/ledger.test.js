const {
  BudgetLedger,
  STATUS,
  FLAGS,
} = require("../../../../utils/helpers/budget/ledger");
const { utcDayKey } = require("../../../../utils/helpers/budget/day");

/**
 * In-memory LedgerStore mirroring the Prisma store's contract, so ledger
 * policy can be asserted exactly without a database.
 */
function createMemoryStore() {
  let nextId = 1;
  const rows = new Map();
  return {
    rows,
    async create(entry) {
      const row = {
        id: nextId++,
        settled_usd: null,
        flags: null,
        prompt_tokens: null,
        completion_tokens: null,
        createdAt: new Date(),
        settledAt: null,
        ...entry,
      };
      rows.set(row.request_id, row);
      return { ...row };
    },
    async update(requestId, patch) {
      const row = rows.get(requestId);
      if (!row) return null;
      Object.assign(row, patch);
      return { ...row };
    },
    async findByRequestId(requestId) {
      const row = rows.get(requestId);
      return row ? { ...row } : null;
    },
    async findForDay(workspaceId, budgetDate) {
      return [...rows.values()]
        .filter(
          (row) =>
            row.workspace_id === workspaceId &&
            row.budget_date === budgetDate
        )
        .map((row) => ({ ...row }));
    },
  };
}

const WORKSPACE = {
  id: 7,
  dailyBudgetUsd: 1.0,
  budgetUnknownPolicy: "deny",
};

/** gpt-4o-mini: $0.15/M input, $0.60/M output */
const PROVIDER = "openai";
const MODEL = "gpt-4o-mini";

function newLedger() {
  const store = createMemoryStore();
  return { ledger: new BudgetLedger(store), store };
}

describe("BudgetLedger reservation basics", () => {
  it("skips enforcement entirely when the workspace has no budget", async () => {
    const { ledger } = newLedger();
    const result = await ledger.reserve({
      workspace: { id: 1, dailyBudgetUsd: null },
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "r1",
    });
    expect(result.skipped).toBe(true);
    expect(result.allowed).toBe(true);
  });

  it("reserves a conservative hold for a known priced model and reports remaining", async () => {
    const { ledger, store } = newLedger();
    const result = await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "r1",
    });
    expect(result.allowed).toBe(true);
    expect(result.entry.status).toBe(STATUS.RESERVED);
    // Default estimate 4k prompt / 1k completion at gpt-4o-mini rates:
    // 4000*0.15/1e6 + 1000*0.60/1e6 = 0.0006 + 0.0006 = 0.0012
    expect(result.entry.reserved_usd).toBeCloseTo(0.0012, 6);
    expect(result.remaining).toBeCloseTo(1 - 0.0012, 6);
    expect(store.rows.get("r1").budget_date).toBe(utcDayKey());
  });

  it("enforces the minimum reservation floor", async () => {
    const { ledger } = newLedger();
    const result = await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "tiny",
      estimatedTokens: { prompt_tokens: 1, completion_tokens: 1 },
    });
    expect(result.allowed).toBe(true);
    expect(result.entry.reserved_usd).toBeGreaterThanOrEqual(0.001);
  });

  it("reserves zero for local/free providers", async () => {
    const { ledger } = newLedger();
    const result = await ledger.reserve({
      workspace: WORKSPACE,
      source: "agent",
      provider: "ollama",
      model: "llama3:local",
      requestId: "free1",
    });
    expect(result.allowed).toBe(true);
    expect(result.entry.reserved_usd).toBe(0);
  });
});

describe("BudgetLedger unknown-price policy", () => {
  it("denies by default when the model is not in the fixed price table", async () => {
    const { ledger, store } = newLedger();
    const result = await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: "generic-openai",
      model: "proxy-mystery",
      requestId: "unk1",
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/No fixed price/);
    // A rejected request must not leave a ledger row behind.
    expect(store.rows.has("unk1")).toBe(false);
  });

  it("allows and flags under the allow policy", async () => {
    const { ledger } = newLedger();
    const result = await ledger.reserve({
      workspace: { ...WORKSPACE, budgetUnknownPolicy: "allow" },
      source: "chat",
      provider: "generic-openai",
      model: "proxy-mystery",
      requestId: "unk2",
    });
    expect(result.allowed).toBe(true);
    expect(result.unknownPrice).toBe(true);
    expect(result.entry.reserved_usd).toBe(0);
    expect(result.entry.flags).toBe(FLAGS.UNKNOWN_PRICE);
  });
});

describe("BudgetLedger settlement from recorded usage frames", () => {
  it("prices real usage and releases the unused reservation back to the balance", async () => {
    const { ledger, store } = newLedger();
    const reserve = await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "s1",
    });
    expect(reserve.entry.reserved_usd).toBeCloseTo(0.0012, 6);

    // Recorded usage frame: a small, real completion.
    // 1000 prompt * 0.15/1e6 = 0.00015; 200 completion * 0.60/1e6 = 0.00012
    const settled = await ledger.settle("s1", {
      usage: { prompt_tokens: 1000, completion_tokens: 200 },
      provider: PROVIDER,
      model: MODEL,
    });
    expect(settled.status).toBe(STATUS.SETTLED);
    expect(settled.settled_usd).toBeCloseTo(0.00027, 8);
    expect(settled.prompt_tokens).toBe(1000);
    expect(settled.completion_tokens).toBe(200);
    expect(settled.flags).toBeNull();

    // The day now counts the actual cost, not the larger hold.
    const state = await ledger.status(WORKSPACE);
    expect(state.committed).toBeCloseTo(0.00027, 8);
    expect(state.reserved).toBe(0);
    expect(state.remaining).toBeCloseTo(0.99973, 6);
    expect(store.rows.size).toBe(1);
  });

  it("keeps the full reservation and flags the row when usage is missing", async () => {
    const { ledger } = newLedger();
    await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "m1",
    });
    const settled = await ledger.settle("m1", { usage: null });
    expect(settled.status).toBe(STATUS.SETTLED);
    expect(settled.flags).toContain(FLAGS.MISSING_USAGE);
    // Conservative fallback: the held amount is charged, never zero.
    expect(settled.settled_usd).toBeCloseTo(0.0012, 6);
  });

  it("treats an all-zero usage frame as missing usage", async () => {
    const { ledger } = newLedger();
    await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "m2",
    });
    const settled = await ledger.settle("m2", {
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    });
    expect(settled.flags).toContain(FLAGS.MISSING_USAGE);
  });

  it("settles an unknown-price (allowed) row at zero with the flag retained", async () => {
    const { ledger } = newLedger();
    await ledger.reserve({
      workspace: { ...WORKSPACE, budgetUnknownPolicy: "allow" },
      source: "chat",
      provider: "generic-openai",
      model: "proxy-mystery",
      requestId: "u1",
    });
    const settled = await ledger.settle("u1", {
      usage: { prompt_tokens: 5000, completion_tokens: 500 },
    });
    expect(settled.status).toBe(STATUS.SETTLED);
    expect(settled.settled_usd).toBe(0);
    expect(settled.flags).toContain(FLAGS.UNKNOWN_PRICE);
  });

  it("caps the settled cost at the held reservation", async () => {
    const { ledger } = newLedger();
    const reserve = await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "cap1",
      estimatedTokens: { prompt_tokens: 10, completion_tokens: 10 },
    });
    const held = reserve.entry.reserved_usd; // 0.001 floor
    const settled = await ledger.settle("cap1", {
      usage: { prompt_tokens: 10_000_000, completion_tokens: 10_000_000 },
    });
    expect(settled.settled_usd).toBe(held);
  });

  it("is idempotent: double settlement cannot double count", async () => {
    const { ledger } = newLedger();
    await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "idem1",
    });
    const first = await ledger.settle("idem1", {
      usage: { prompt_tokens: 1000, completion_tokens: 200 },
    });
    const second = await ledger.settle("idem1", {
      usage: { prompt_tokens: 9999, completion_tokens: 9999 },
    });
    expect(second.settled_usd).toBe(first.settled_usd);
    const state = await ledger.status(WORKSPACE);
    expect(state.committed).toBeCloseTo(0.00027, 8);
  });

  it("resolves a concurrent settle and fail race with exactly one terminal state", async () => {
    const { ledger, store } = newLedger();
    await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "race1",
    });
    await Promise.all([
      ledger.settle("race1", {
        usage: { prompt_tokens: 1000, completion_tokens: 200 },
      }),
      ledger.fail("race1"),
    ]);
    const row = store.rows.get("race1");
    expect([STATUS.SETTLED, STATUS.FAILED]).toContain(row.status);
    // Whichever won, the row must be internally consistent and counted once.
    const state = await ledger.status(WORKSPACE);
    if (row.status === STATUS.FAILED) expect(state.spent).toBe(0);
    else expect(state.committed).toBeCloseTo(0.00027, 8);
  });
});

describe("BudgetLedger failure and cross-day handling", () => {
  it("releases the full hold when the request failed before spend", async () => {
    const { ledger } = newLedger();
    await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "f1",
    });
    const failed = await ledger.fail("f1");
    expect(failed.status).toBe(STATUS.FAILED);
    expect(failed.flags).toBe(FLAGS.REQUEST_FAILED);
    const state = await ledger.status(WORKSPACE);
    expect(state.spent).toBe(0);
    expect(state.remaining).toBe(1);
  });

  it("marks a completion settling on a later UTC day without moving the charge", async () => {
    const { ledger, store } = newLedger();
    await ledger.reserve({
      workspace: WORKSPACE,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "xd1",
    });
    // Backdate the reservation to yesterday's UTC day.
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    store.rows.get("xd1").budget_date = yesterday;

    const settled = await ledger.settle("xd1", {
      usage: { prompt_tokens: 1000, completion_tokens: 200 },
    });
    expect(settled.budget_date).toBe(yesterday);
    expect(settled.flags).toContain(FLAGS.CROSS_DAY);

    // Today's balance is untouched; the charge stays on yesterday's row.
    const today = await ledger.status(WORKSPACE);
    expect(today.budgetDate).toBe(utcDayKey());
    expect(today.spent).toBe(0);
  });
});

describe("BudgetLedger concurrent requests cannot jointly exceed the cap", () => {
  it("serializes two parallel reservations against the same UTC day", async () => {
    const { ledger, store } = newLedger();
    const tightWorkspace = {
      id: 9,
      dailyBudgetUsd: 0.0015,
      budgetUnknownPolicy: "deny",
    };

    // Fire both reservations before either settles. Each wants the default
    // 0.0012 hold, so the first fits and the second must be rejected even
    // though the budget alone would cover either one in isolation.
    const [first, second] = await Promise.all([
      ledger.reserve({
        workspace: tightWorkspace,
        source: "chat",
        provider: PROVIDER,
        model: MODEL,
        requestId: "c1",
      }),
      ledger.reserve({
        workspace: tightWorkspace,
        source: "chat",
        provider: PROVIDER,
        model: MODEL,
        requestId: "c2",
      }),
    ]);

    const allowed = [first, second].filter((r) => r.allowed);
    const rejected = [first, second].filter((r) => !r.allowed);
    expect(allowed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatch(/reservation/);
    // The rejection reports the real remaining balance, never a negative one.
    expect(rejected[0].remaining).toBeGreaterThanOrEqual(0);

    // The ledger must never show more committed+reserved than the budget.
    const state = await ledger.status(tightWorkspace);
    expect(state.spent).toBeLessThanOrEqual(tightWorkspace.dailyBudgetUsd);
    expect(store.rows.size).toBe(1);
  });

  it("settling the first request frees room for a waiting second request", async () => {
    const { ledger } = newLedger();
    // Budget covers two full default holds (0.0012 each) but not both at once
    // once the first is fully reserved.
    const workspace = {
      id: 10,
      dailyBudgetUsd: 0.002,
      budgetUnknownPolicy: "deny",
    };

    const first = await ledger.reserve({
      workspace,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "w1",
    });
    expect(first.allowed).toBe(true);

    // While the hold is open the budget is fully consumed.
    const blocked = await ledger.reserve({
      workspace,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "w2-blocked",
    });
    expect(blocked.allowed).toBe(false);

    // Real usage was far smaller than the estimate, so settlement releases room.
    await ledger.settle("w1", {
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    const second = await ledger.reserve({
      workspace,
      source: "chat",
      provider: PROVIDER,
      model: MODEL,
      requestId: "w2",
    });
    expect(second.allowed).toBe(true);

    // Reconciliation: both rows together never exceed the daily cap.
    const state = await ledger.status(workspace);
    expect(state.committed + state.reserved).toBeLessThanOrEqual(
      workspace.dailyBudgetUsd
    );
  });

  it("reconciles a full reserve -> settle -> reserve sequence across many rows", async () => {
    const { ledger, store } = newLedger();
    const requestIds = ["a", "b", "c", "d", "e"];
    for (const requestId of requestIds) {
      const reservation = await ledger.reserve({
        workspace: WORKSPACE,
        source: "chat",
        provider: PROVIDER,
        model: MODEL,
        requestId,
      });
      expect(reservation.allowed).toBe(true);
      await ledger.settle(requestId, {
        usage: { prompt_tokens: 2000, completion_tokens: 500 },
      });
    }
    // 2000*0.15/1e6 + 500*0.60/1e6 = 0.0003 + 0.0003 = 0.0006 each
    const state = await ledger.status(WORKSPACE);
    expect(state.committed).toBeCloseTo(0.003, 8);
    expect(state.reserved).toBe(0);
    expect(store.rows.size).toBe(5);
    for (const row of store.rows.values())
      expect(row.status).toBe(STATUS.SETTLED);
  });
});
