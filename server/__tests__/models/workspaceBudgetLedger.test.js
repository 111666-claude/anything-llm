process.env.NODE_ENV = "test";

jest.mock("../../utils/prisma", () => ({
  workspace_budget_ledger: {
    create: jest.fn(),
    update: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
}));

const prisma = require("../../utils/prisma");
const { WorkspaceBudgetLedger } = require("../../models/workspaceBudgetLedger");

const ENTRY = {
  workspace_id: 3,
  budget_date: "2026-06-10",
  request_id: "req-xyz",
  source: "chat",
  provider: "openai",
  model: "gpt-4o-mini",
  status: "reserved",
  reserved_usd: 0.0012,
  settled_usd: null,
  flags: null,
  prompt_tokens: null,
  completion_tokens: null,
};

beforeEach(() => jest.clearAllMocks());

describe("WorkspaceBudgetLedger.create", () => {
  it("maps the ledger entry onto Prisma create data", async () => {
    prisma.workspace_budget_ledger.create.mockResolvedValue({ id: 1, ...ENTRY });
    await WorkspaceBudgetLedger.create(ENTRY);

    const { data } = prisma.workspace_budget_ledger.create.mock.calls[0][0];
    expect(data).toMatchObject({
      workspace_id: 3,
      budget_date: "2026-06-10",
      request_id: "req-xyz",
      source: "chat",
      provider: "openai",
      model: "gpt-4o-mini",
      status: "reserved",
      reserved_usd: 0.0012,
      settled_usd: null,
      flags: null,
      prompt_tokens: null,
      completion_tokens: null,
    });
  });

  it("coerces numeric-string fields and preserves nulls", async () => {
    prisma.workspace_budget_ledger.create.mockResolvedValue({});
    await WorkspaceBudgetLedger.create({
      ...ENTRY,
      workspace_id: "9",
      reserved_usd: "0.5",
      prompt_tokens: "100",
    });
    const { data } = prisma.workspace_budget_ledger.create.mock.calls[0][0];
    expect(data.workspace_id).toBe(9);
    expect(data.reserved_usd).toBe(0.5);
    expect(data.prompt_tokens).toBe(100);
    expect(data.settled_usd).toBeNull();
  });
});

describe("WorkspaceBudgetLedger.update", () => {
  it("writes a settlement patch keyed by request_id", async () => {
    prisma.workspace_budget_ledger.update.mockResolvedValue({ id: 1 });
    const settledAt = new Date();
    await WorkspaceBudgetLedger.update("req-xyz", {
      status: "settled",
      settled_usd: 0.00027,
      prompt_tokens: 1000,
      completion_tokens: 200,
      flags: null,
      settledAt,
    });

    expect(prisma.workspace_budget_ledger.update).toHaveBeenCalledWith({
      where: { request_id: "req-xyz" },
      data: {
        status: "settled",
        settled_usd: 0.00027,
        prompt_tokens: 1000,
        completion_tokens: 200,
        flags: null,
        settledAt,
      },
    });
  });

  it("returns null instead of throwing when the row update fails", async () => {
    prisma.workspace_budget_ledger.update.mockRejectedValue(
      new Error("row gone")
    );
    const result = await WorkspaceBudgetLedger.update("missing", {
      status: "failed",
    });
    expect(result).toBeNull();
  });

  it("omits fields absent from the patch", async () => {
    prisma.workspace_budget_ledger.update.mockResolvedValue({});
    await WorkspaceBudgetLedger.update("req-xyz", { status: "failed" });
    const { data } = prisma.workspace_budget_ledger.update.mock.calls[0][0];
    expect(data).toEqual({ status: "failed" });
  });
});

describe("WorkspaceBudgetLedger reads", () => {
  it("finds a single row by request_id", async () => {
    prisma.workspace_budget_ledger.findUnique.mockResolvedValue(ENTRY);
    const row = await WorkspaceBudgetLedger.findByRequestId("req-xyz");
    expect(prisma.workspace_budget_ledger.findUnique).toHaveBeenCalledWith({
      where: { request_id: "req-xyz" },
    });
    expect(row.request_id).toBe("req-xyz");
  });

  it("lists all rows for a workspace and UTC day", async () => {
    prisma.workspace_budget_ledger.findMany.mockResolvedValue([ENTRY]);
    const rows = await WorkspaceBudgetLedger.findForDay(3, "2026-06-10");
    expect(prisma.workspace_budget_ledger.findMany).toHaveBeenCalledWith({
      where: { workspace_id: 3, budget_date: "2026-06-10" },
    });
    expect(rows).toHaveLength(1);
  });
});
