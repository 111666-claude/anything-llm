/* eslint-env jest */
const express = require("express");
const http = require("http");

jest.mock("../../utils/middleware/validatedRequest", () => ({
  validatedRequest: (_req, _res, next) => next(),
}));
jest.mock("../../utils/middleware/multiUserProtected", () => ({
  isSingleUserMode: (_req, _res, next) => next(),
}));
jest.mock("../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn().mockResolvedValue() },
}));
jest.mock("../../utils/BackgroundWorkers", () => ({
  BackgroundService: class {
    addScheduledJob = jest.fn();
    syncScheduledJob = jest.fn();
    removeScheduledJob = jest.fn();
    killRun = jest.fn();
    enqueueScheduledJob = jest.fn();
  },
}));

const mockApprovals = new Map();
let mockSeq = 0;
const reset = () => {
  mockApprovals.clear();
  mockSeq = 0;
};
const seed = (data) => {
  mockSeq += 1;
  const row = {
    id: mockSeq,
    runId: 1,
    toolName: "fake-send-email",
    argsSummary: "fake-send-email(to: a@example.com)",
    argsJson: JSON.stringify({ to: "a@example.com" }),
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000),
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    ...data,
  };
  mockApprovals.set(row.id, row);
  return { ...row };
};

jest.mock("../../models/scheduledJobToolApproval", () => ({
  ScheduledJobToolApproval: {
    statuses: {
      pending: "pending",
      approved: "approved",
      denied: "denied",
      expired: "expired",
    },
    where: jest.fn(async (clause = {}) =>
      [...mockApprovals.values()].filter((r) =>
        Object.entries(clause).every(([k, v]) => r[k] === v)
      )
    ),
    get: jest.fn(async ({ id }) => mockApprovals.get(id) || null),
    decide: jest.fn(async (id, status, opts = {}) => {
      const row = mockApprovals.get(id);
      if (!row || row.status !== "pending") return null;
      row.status = status;
      row.decidedAt = new Date();
      row.decidedBy = opts.decidedBy ?? null;
      if (opts.note) row.decisionNote = opts.note;
      return { ...row };
    }),
    expireForRun: jest.fn(async (runId) => {
      let n = 0;
      for (const row of mockApprovals.values())
        if (row.runId === runId && row.status === "pending") {
          row.status = "expired";
          n += 1;
        }
      return n;
    }),
  },
}));

jest.mock("../../models/scheduledJob", () => ({
  ScheduledJob: { get: jest.fn(async () => ({ id: 1, name: "j" })) },
}));
jest.mock("../../models/scheduledJobRun", () => ({
  ScheduledJobRun: {
    get: jest.fn(async ({ id }) =>
      id === 1
        ? { id: 1, jobId: 1, status: "waiting_approval" }
        : null
    ),
    where: jest.fn(async () => []),
    kill: jest.fn(async () => ({})),
    markRead: jest.fn(async () => true),
  },
}));

const {
  scheduledJobEndpoints,
} = require("../../endpoints/scheduledJobs");
const {
  ScheduledJobToolApproval,
} = require("../../models/scheduledJobToolApproval");

let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  scheduledJobEndpoints(app);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(
  () =>
    new Promise((resolve) => {
      server.close(resolve);
    })
);

async function call(method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

describe("scheduled job approval endpoints", () => {
  beforeEach(() => reset());

  it("lists only pending approvals", async () => {
    seed();
    seed({ status: "approved" });
    const res = await call("GET", "/scheduled-jobs/approvals");
    expect(res.status).toBe(200);
    expect(res.body.approvals).toHaveLength(1);
    expect(res.body.approvals[0].status).toBe("pending");
  });

  it("approves a pending request and records the note", async () => {
    const row = seed();
    const res = await call(
      "POST",
      `/scheduled-jobs/approvals/${row.id}/approve`,
      { note: "ok" }
    );
    expect(res.status).toBe(200);
    expect(res.body.approval.status).toBe("approved");
    expect(res.body.approval.decisionNote).toBe("ok");
  });

  it("denies a pending request", async () => {
    const row = seed();
    const res = await call(
      "POST",
      `/scheduled-jobs/approvals/${row.id}/deny`,
      {}
    );
    expect(res.status).toBe(200);
    expect(res.body.approval.status).toBe("denied");
  });

  it("rejects unknown decisions", async () => {
    const row = seed();
    const res = await call(
      "POST",
      `/scheduled-jobs/approvals/${row.id}/maybe`,
      {}
    );
    expect(res.status).toBe(400);
  });

  it("404s on a missing approval", async () => {
    const res = await call(
      "POST",
      "/scheduled-jobs/approvals/999/approve",
      {}
    );
    expect(res.status).toBe(404);
  });

  it("409s when two users race — the second decision cannot take effect", async () => {
    const row = seed();
    const [first, second] = await Promise.all([
      call("POST", `/scheduled-jobs/approvals/${row.id}/approve`, {}),
      call("POST", `/scheduled-jobs/approvals/${row.id}/deny`, {}),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const stored = await ScheduledJobToolApproval.get({ id: row.id });
    expect(["approved", "denied"]).toContain(stored.status);

    const again = await call(
      "POST",
      `/scheduled-jobs/approvals/${row.id}/approve`,
      {}
    );
    expect(again.status).toBe(409);
  });

  it("exposes approvals on the run detail payload", async () => {
    seed({ runId: 1 });
    const res = await call("GET", "/scheduled-jobs/runs/1");
    expect(res.status).toBe(200);
    expect(res.body.approvals).toHaveLength(1);
  });

  it("expires pending approvals when a waiting run is killed", async () => {
    const row = seed({ runId: 1 });
    const res = await call("POST", "/scheduled-jobs/runs/1/kill", {});
    expect(res.status).toBe(200);
    expect(ScheduledJobToolApproval.expireForRun).toHaveBeenCalledWith(1);
    const stored = await ScheduledJobToolApproval.get({ id: row.id });
    expect(stored.status).toBe("expired");
  });
});
