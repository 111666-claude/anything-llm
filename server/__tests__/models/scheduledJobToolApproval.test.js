process.env.NODE_ENV = "test";
process.env.SCHEDULED_JOB_TOOL_APPROVAL_POLL_MS = "10";

jest.mock("../../utils/prisma", () => {
  // Minimal in-memory table so compare-and-swap semantics (filtered
  // updateMany) are exercised the same way Prisma applies them.
  const rows = new Map();
  let seq = 0;
  const now = () => new Date();
  return {
    __reset: () => {
      rows.clear();
      seq = 0;
    },
    scheduled_job_tool_approvals: {
      create: jest.fn(async ({ data }) => {
        seq += 1;
        const row = { id: seq, decidedAt: null, decidedBy: null, decisionNote: null, ...data };
        rows.set(row.id, row);
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where }) => {
        for (const row of rows.values()) {
          if (Object.entries(where).every(([k, v]) => row[k] === v))
            return { ...row };
        }
        return null;
      }),
      findMany: jest.fn(async ({ where = {}, orderBy } = {}) => {
        let out = [...rows.values()].filter((row) =>
          Object.entries(where).every(([k, v]) => {
            if (v && typeof v === "object" && "lte" in v)
              return row[k] <= v.lte;
            return row[k] === v;
          })
        );
        const dir = orderBy?.id === "desc" ? -1 : 1;
        out = out.sort((a, b) => (a.id - b.id) * dir);
        return out.map((r) => ({ ...r }));
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        for (const row of rows.values()) {
          const matches = Object.entries(where).every(([k, v]) => {
            if (v && typeof v === "object" && "lte" in v)
              return row[k] <= v.lte;
            return row[k] === v;
          });
          if (matches) {
            Object.assign(row, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
  };
});

const prisma = require("../../utils/prisma");
const {
  ScheduledJobToolApproval,
  summarizeArgs,
} = require("../../models/scheduledJobToolApproval");

describe("summarizeArgs", () => {
  it("renders scalar fields and collapses arrays/objects", () => {
    const summary = summarizeArgs("fake-send-email", {
      to: "a@example.com",
      attachments: ["/tmp/a", "/tmp/b"],
      meta: { x: 1 },
    });
    expect(summary).toContain("fake-send-email(");
    expect(summary).toContain("to: a@example.com");
    expect(summary).toContain("attachments: [2 item(s)]");
    expect(summary).toContain("meta: {1 field(s)}");
  });

  it("never throws on odd input", () => {
    expect(summarizeArgs("t", null)).toBe("t()");
    expect(summarizeArgs("t", "raw-string")).toContain("raw-string");
  });

  it("truncates oversized summaries", () => {
    const big = "x".repeat(5000);
    expect(summarizeArgs("t", { body: big }).length).toBeLessThanOrEqual(501);
  });
});

describe("ScheduledJobToolApproval lifecycle", () => {
  beforeEach(() => prisma.__reset());

  const createPending = async (overrides = {}) =>
    ScheduledJobToolApproval.create({
      runId: 1,
      toolName: "fake-send-email",
      args: { to: "a@example.com", subject: "Hi" },
      ttlMs: 50,
      ...overrides,
    });

  it("creates a pending row with a bounded summary and JSON args", async () => {
    const row = await createPending();
    expect(row.status).toBe("pending");
    expect(row.toolName).toBe("fake-send-email");
    expect(row.argsSummary).toContain("to: a@example.com");
    expect(JSON.parse(row.argsJson)).toMatchObject({ to: "a@example.com" });
    expect(row.expiresAt).toBeInstanceOf(Date);
  });

  it("approve compare-and-swap resumes the row exactly once under a two-user race", async () => {
    const row = await createPending({ ttlMs: 60_000 });

    // Two authorized users decide concurrently.
    const [first, second] = await Promise.all([
      ScheduledJobToolApproval.decide(row.id, "approved", { decidedBy: 7 }),
      ScheduledJobToolApproval.decide(row.id, "approved", { decidedBy: 8 }),
    ]);

    expect(first).not.toBeNull();
    expect(first.status).toBe("approved");
    expect(first.decidedBy).toBe(7);
    // The second writer lost the CAS — zero pending rows matched.
    expect(second).toBeNull();

    const stored = await ScheduledJobToolApproval.get({ id: row.id });
    expect(stored.status).toBe("approved");
    expect(stored.decidedBy).toBe(7);
    expect(stored.decidedAt).toBeInstanceOf(Date);
  });

  it("an approve racing a deny still leaves exactly one terminal decision", async () => {
    const row = await createPending({ ttlMs: 60_000 });
    const [a, b] = await Promise.all([
      ScheduledJobToolApproval.decide(row.id, "approved"),
      ScheduledJobToolApproval.decide(row.id, "denied"),
    ]);
    const winner = a ?? b;
    const loser = a ? b : a;
    expect(loser).toBeNull();
    expect(["approved", "denied"]).toContain(winner.status);

    const stored = await ScheduledJobToolApproval.get({ id: row.id });
    expect(stored.status).toBe(winner.status);
    // A second, later decision can never flip a terminal row.
    expect(
      await ScheduledJobToolApproval.decide(row.id, "approved")
    ).toBeNull();
  });

  it("expireDue only touches rows past their deadline", async () => {
    const due = await createPending({ ttlMs: -1 });
    const fresh = await createPending({ runId: 2, ttlMs: 60_000 });

    const count = await ScheduledJobToolApproval.expireDue();
    expect(count).toBe(1);
    expect((await ScheduledJobToolApproval.get({ id: due.id })).status).toBe(
      "expired"
    );
    expect(
      (await ScheduledJobToolApproval.get({ id: fresh.id })).status
    ).toBe("pending");
  });

  it("expireAllPending expires every row regardless of TTL (restart recovery)", async () => {
    await createPending({ ttlMs: 60_000 });
    await createPending({ runId: 2, ttlMs: 60_000 });
    const count = await ScheduledJobToolApproval.expireAllPending();
    expect(count).toBe(2);
    const remaining = await ScheduledJobToolApproval.where({
      status: "pending",
    });
    expect(remaining).toHaveLength(0);
  });

  it("expireForRun only expires that run's pending rows", async () => {
    const a = await createPending({ runId: 1, ttlMs: 60_000 });
    const b = await createPending({ runId: 2, ttlMs: 60_000 });
    const count = await ScheduledJobToolApproval.expireForRun(1);
    expect(count).toBe(1);
    expect((await ScheduledJobToolApproval.get({ id: a.id })).status).toBe(
      "expired"
    );
    expect((await ScheduledJobToolApproval.get({ id: b.id })).status).toBe(
      "pending"
    );
  });

  it("rejects invalid decision statuses", async () => {
    const row = await createPending();
    await expect(
      ScheduledJobToolApproval.decide(row.id, "maybe")
    ).rejects.toThrow();
  });
});
