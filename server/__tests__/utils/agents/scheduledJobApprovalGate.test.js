process.env.NODE_ENV = "test";
process.env.SCHEDULED_JOB_TOOL_APPROVAL_POLL_MS = "5";

jest.mock("../../../utils/agents/protectedTools", () => ({
  // Only the fake email tool is protected in these tests; the fake browser
  // tool stays unprotected so the auto-approve path is exercised too.
  isProtectedTool: (name) => name === "fake-send-email",
  PROTECTED_TOOLS: new Set(["fake-send-email"]),
}));

jest.mock("../../../models/scheduledJobToolApproval", () => {
  const mockRows = new Map();
  let mockSeq = 0;
  return {
    __reset: () => {
      mockRows.clear();
      mockSeq = 0;
    },
    ScheduledJobToolApproval: {
      statuses: {
        pending: "pending",
        approved: "approved",
        denied: "denied",
        expired: "expired",
      },
      pollIntervalMs: 5,
      create: jest.fn(
        async ({ runId, toolName, args, ttlMs }) => {
          mockSeq += 1;
          const envTtl = Number(process.env.MOCK_APPROVAL_TTL_MS);
          const effectiveTtl =
            ttlMs ?? (Number.isFinite(envTtl) ? envTtl : 500);
          const row = {
            id: mockSeq,
            runId,
            toolName,
            argsSummary: `${toolName}(${Object.keys(args).join(",")})`,
            argsJson: JSON.stringify(args),
            status: "pending",
            expiresAt: new Date(Date.now() + effectiveTtl),
            decidedAt: null,
            decidedBy: null,
            decisionNote: null,
          };
          mockRows.set(row.id, row);
          return { ...row };
        }
      ),
      get: jest.fn(async ({ id }) =>
        mockRows.has(id) ? { ...mockRows.get(id) } : null
      ),
      decide: jest.fn(async (id, status) => {
        const row = mockRows.get(id);
        if (!row || row.status !== "pending") return null;
        row.status = status;
        row.decidedAt = new Date();
        return { ...row };
      }),
      expireDue: jest.fn(async () => {
        let count = 0;
        for (const row of mockRows.values()) {
          if (row.status === "pending" && row.expiresAt <= new Date()) {
            row.status = "expired";
            row.decidedAt = new Date();
            count += 1;
          }
        }
        return count;
      }),
      expireForRun: jest.fn(async (runId) => {
        let count = 0;
        for (const row of mockRows.values()) {
          if (row.runId === runId && row.status === "pending") {
            row.status = "expired";
            row.decidedAt = new Date();
            count += 1;
          }
        }
        return count;
      }),
      expireAllPending: jest.fn(async () => {
        let count = 0;
        for (const row of mockRows.values()) {
          if (row.status === "pending") {
            row.status = "expired";
            count += 1;
          }
        }
        return count;
      }),
    },
  };
});

jest.mock("../../../models/scheduledJobRun", () => {
  const runs = new Map();
  return {
    __reset: () => runs.clear(),
    __setRun: (id, status) => runs.set(id, { id, status }),
    ScheduledJobRun: {
      statuses: {
        queued: "queued",
        running: "running",
        waiting_approval: "waiting_approval",
        completed: "completed",
        failed: "failed",
      },
      nonTerminalStatuses: ["queued", "running", "waiting_approval"],
      get: jest.fn(async ({ id }) => runs.get(id) || null),
      markWaitingApproval: jest.fn(async (id) => {
        const run = runs.get(id);
        if (run?.status === "running") {
          run.status = "waiting_approval";
          return true;
        }
        return false;
      }),
      resumeRunning: jest.fn(async (id) => {
        const run = runs.get(id);
        if (run?.status === "waiting_approval") {
          run.status = "running";
          return true;
        }
        return false;
      }),
    },
  };
});

const {
  ScheduledJobToolApproval,
} = require("../../../models/scheduledJobToolApproval");
const scheduledJobRunMock = require("../../../models/scheduledJobRun");
const { ScheduledJobRun } = scheduledJobRunMock;
const {
  installScheduledJobApprovalGate,
} = require("../../../utils/agents/scheduledJobApprovalGate");

const RUN_ID = 42;
const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimal aibitat-like object. The fake protected email tool performs the
 * observable "send" and itself consults requestToolApproval — exactly like the
 * real gmail/outlook send plugins do.
 */
function buildAibitat() {
  const sent = [];
  const functions = new Map();

  functions.set("fake-send-email", {
    name: "fake-send-email",
    handler: async function (args) {
      const approval = await this.super.requestToolApproval({
        skillName: "fake-send-email",
        payload: args,
        description: "Send fake email",
      });
      if (!approval.approved) return approval.message;
      sent.push({ args, at: Date.now() });
      return `sent to ${args.to}`;
    },
  });

  functions.set("web-browsing", {
    name: "web-browsing",
    handler: async function () {
      const approval = await this.super.requestToolApproval({
        skillName: "web-browsing",
      });
      return approval.approved ? "browsed" : "blocked";
    },
  });

  const aibitat = {
    functions,
    requestToolApproval: null,
  };
  installScheduledJobApprovalGate(aibitat, { runId: RUN_ID, log: () => {} });

  return {
    aibitat,
    sent,
    call: (name, args) =>
      functions.get(name).handler.call(
        { super: aibitat, name, caller: "agent" },
        args
      ),
  };
}

describe("scheduled job approval gate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.MOCK_APPROVAL_TTL_MS;
    require("../../../models/scheduledJobToolApproval").__reset();
    scheduledJobRunMock.__reset();
    scheduledJobRunMock.__setRun(RUN_ID, "running");
  });

  it("auto-approves non-protected tools without creating an approval row", async () => {
    const { call } = buildAibitat();
    const result = await call("web-browsing", {});
    expect(result).toBe("browsed");
    expect(ScheduledJobToolApproval.create).not.toHaveBeenCalled();
  });

  it("pauses a protected call, then resumes the same invocation exactly once after approval", async () => {
    const { call, sent } = buildAibitat();
    const args = {
      to: "boss@example.com",
      subject: "Report",
      body: "done",
    };

    const invocation = call("fake-send-email", args);
    await flush();

    // One pending approval exists and the run is parked waiting_approval.
    const pending = await ScheduledJobToolApproval.get({ id: 1 });
    expect(pending.status).toBe("pending");
    expect(pending.toolName).toBe("fake-send-email");
    expect(pending.argsSummary).toContain("to");
    expect(ScheduledJobRun.markWaitingApproval).toHaveBeenCalledWith(RUN_ID);

    // An authorized user approves.
    await ScheduledJobToolApproval.decide(1, "approved", { decidedBy: 1 });
    const result = await invocation;

    expect(result).toBe("sent to boss@example.com");
    expect(sent).toHaveLength(1);
    // Resumed with the exact original arguments.
    expect(sent[0].args).toEqual(args);
    expect(ScheduledJobRun.resumeRunning).toHaveBeenCalledWith(RUN_ID);
  });

  it("never sends when denied and leaves the run able to continue", async () => {
    const { call, sent } = buildAibitat();
    const invocation = call("fake-send-email", { to: "x@example.com" });
    await flush();
    await ScheduledJobToolApproval.decide(1, "denied");
    const result = await invocation;

    expect(sent).toHaveLength(0);
    expect(result).toMatch(/rejected/);
  });

  it("never sends when the approval expires (TTL)", async () => {
    process.env.MOCK_APPROVAL_TTL_MS = "15";
    const { call, sent } = buildAibitat();
    const invocation = call("fake-send-email", { to: "late@example.com" });
    // Wait past the TTL; the worker self-expires the row on its next poll.
    await flush(40);
    const result = await invocation;

    expect(sent).toHaveLength(0);
    expect(result).toMatch(/expired|terminated/);
    const row = await ScheduledJobToolApproval.get({ id: 1 });
    expect(row.status).toBe("expired");
  });

  it("treats a run that goes terminal mid-wait (kill/delete/restart) as a hard refusal", async () => {
    const { call, sent } = buildAibitat();
    const invocation = call("fake-send-email", { to: "gone@example.com" });
    await flush();

    // The run row is killed/failed (also what cold-start recovery does).
    scheduledJobRunMock.__setRun(RUN_ID, "failed");
    const result = await invocation;

    expect(sent).toHaveLength(0);
    expect(result).toMatch(/terminated|expired/);

    // Even a late approval cannot execute: the row was expired and the run
    // never returns to running.
    const pending = await ScheduledJobToolApproval.get({ id: 1 });
    expect(pending.status).toBe("expired");
    expect(await ScheduledJobToolApproval.decide(1, "approved")).toBeNull();
  });

  it("a second decide() after approval cannot re-send (one-shot decision)", async () => {
    const { call, sent } = buildAibitat();
    const invocation = call("fake-send-email", { to: "once@example.com" });
    await flush();
    await ScheduledJobToolApproval.decide(1, "approved");
    await invocation;

    // Any later decision is a no-op CAS miss.
    expect(await ScheduledJobToolApproval.decide(1, "denied")).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("invokes the onApprovalCreated hook once per paused call", async () => {
    const onApprovalCreated = jest.fn();
    const functions = new Map();
    const sent = [];
    functions.set("fake-send-email", {
      name: "fake-send-email",
      handler: async function (args) {
        const approval = await this.super.requestToolApproval({
          skillName: "fake-send-email",
        });
        if (!approval.approved) return approval.message;
        sent.push(args);
        return "sent";
      },
    });
    const aibitat = { functions, requestToolApproval: null };
    installScheduledJobApprovalGate(aibitat, {
      runId: RUN_ID,
      log: () => {},
      onApprovalCreated,
    });

    const invocation = functions
      .get("fake-send-email")
      .handler.call(
        { super: aibitat, name: "fake-send-email", caller: "agent" },
        { to: "hook@example.com" }
      );
    await flush();
    expect(onApprovalCreated).toHaveBeenCalledTimes(1);
    expect(onApprovalCreated.mock.calls[0][0]).toMatchObject({
      toolName: "fake-send-email",
      status: "pending",
    });

    await ScheduledJobToolApproval.decide(1, "denied");
    await invocation;
    // The hook fires on creation only — not again after the decision.
    expect(onApprovalCreated).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
  });
});
