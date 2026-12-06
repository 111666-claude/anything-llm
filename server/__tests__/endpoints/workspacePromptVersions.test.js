/* eslint-env jest, node */
/**
 * HTTP-level tests for the versioned prompt endpoints. Uses the real
 * flexUserRoleValid middleware (multi-user mode on) with a stubbed session
 * user so we can prove drafts and version management are unreachable for
 * regular users while admin/manager roles can run the full workflow.
 */
// utils/files resolves storage paths from STORAGE_DIR at module load time.
process.env.STORAGE_DIR = require("path").join(
  require("os").tmpdir(),
  "anythingllm-prompt-version-tests"
);
const express = require("express");

jest.mock("../../utils/prisma", () =>
  require("../helpers/inMemoryPrisma").db()
);
jest.mock("../../models/systemSettings", () => ({
  SystemSettings: {
    isMultiUserMode: jest.fn().mockResolvedValue(true),
    saneDefaultSystemPrompt: "default prompt",
  },
}));
// Auth token validation is out of scope here - the role checks are what
// matters. Mark every request as multi-user and let it through.
jest.mock("../../utils/middleware/validatedRequest", () => ({
  validatedRequest: (_req, response, next) => {
    response.locals.multiUserMode = true;
    next();
  },
}));
jest.mock("../../utils/http", () => {
  const actual = jest.requireActual("../../utils/http");
  return {
    ...actual,
    userFromSession: jest.fn(async (request) => {
      const role = request.header("x-test-role");
      if (!role) return null;
      return {
        id: Number(request.header("x-test-user-id")) || null,
        username: `${role}-user`,
        role,
      };
    }),
  };
});

const {
  workspacePromptVersionEndpoints,
} = require("../../endpoints/workspacePromptVersions");
const { ROLES } = require("../../utils/middleware/multiUserProtected");
const { db } = require("../helpers/inMemoryPrisma");

const WS_ID = 1;

let server;
let baseUrl;

const asAdmin = { "x-test-role": ROLES.admin, "x-test-user-id": "9" };
const asManager = { "x-test-role": ROLES.manager, "x-test-user-id": "8" };
const asDefaultUser = { "x-test-role": ROLES.default, "x-test-user-id": "7" };

function api(path, { method = "GET", headers = {}, body } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  workspacePromptVersionEndpoints(app);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());

beforeEach(async () => {
  db()._reset();
  await db().workspaces.create({
    data: {
      id: WS_ID,
      name: "Support Desk",
      slug: "support-desk",
      openAiPrompt: "LIVE PUBLISHED PROMPT",
      activePromptVersionId: null,
    },
  });
  await db().users.create({
    data: { id: 9, username: "admin-user", role: "admin", password: "x" },
  });
});

describe("prompt version endpoint permissions", () => {
  it("rejects regular users from every draft/version route", async () => {
    for (const [method, path, body] of [
      ["GET", "/workspace/support-desk/prompt-versions"],
      ["POST", "/workspace/support-desk/prompt-draft", { prompt: "x" }],
      ["DELETE", "/workspace/support-desk/prompt-draft"],
      ["POST", "/workspace/support-desk/prompt-publish", {}],
      [
        "POST",
        "/workspace/support-desk/prompt-rollback",
        { versionId: 1 },
      ],
    ]) {
      const res = await api(path, {
        method,
        headers: asDefaultUser,
        ...(body ? { body } : {}),
      });
      expect(res.status).toBe(401);
    }
  });

  it("does not leak a pending draft to regular users", async () => {
    const create = await api("/workspace/support-desk/prompt-draft", {
      method: "POST",
      headers: asAdmin,
      body: { prompt: "DRAFT-SECRET", summary: "wip" },
    });
    expect(create.status).toBe(200);

    // Regular users cannot read versions/drafts at all...
    const res = await api("/workspace/support-desk/prompt-versions", {
      headers: asDefaultUser,
    });
    expect(res.status).toBe(401);

    // ...and the live workspace prompt is untouched until publish.
    const workspace = await db().workspaces.findFirst({
      where: { id: WS_ID },
    });
    expect(workspace.openAiPrompt).toBe("LIVE PUBLISHED PROMPT");
  });

  it("allows managers to manage drafts", async () => {
    const res = await api("/workspace/support-desk/prompt-draft", {
      method: "POST",
      headers: asManager,
      body: { prompt: "manager draft" },
    });
    expect(res.status).toBe(200);
    const { draft } = await res.json();
    expect(draft.prompt).toBe("manager draft");
    expect(draft.status).toBe("draft");
  });
});

describe("prompt version workflow over HTTP", () => {
  it("draft -> publish -> rollback records operator and summary", async () => {
    // Draft
    let res = await api("/workspace/support-desk/prompt-draft", {
      method: "POST",
      headers: asAdmin,
      body: { prompt: "V1 PROMPT" },
    });
    expect(res.status).toBe(200);

    // Publish
    res = await api("/workspace/support-desk/prompt-publish", {
      method: "POST",
      headers: asAdmin,
      body: { summary: "initial release" },
    });
    expect(res.status).toBe(200);
    const { version: v1 } = await res.json();
    expect(v1.version).toBe(1);
    expect(v1.summary).toBe("initial release");

    // Publish a second version
    await api("/workspace/support-desk/prompt-draft", {
      method: "POST",
      headers: asAdmin,
      body: { prompt: "V2 PROMPT" },
    });
    res = await api("/workspace/support-desk/prompt-publish", {
      method: "POST",
      headers: asAdmin,
      body: {},
    });
    const { version: v2 } = await res.json();
    expect(v2.version).toBe(2);

    // Listing shows both versions, no pending draft, active = v2
    res = await api("/workspace/support-desk/prompt-versions", {
      headers: asAdmin,
    });
    const listing = await res.json();
    expect(listing.draft).toBeNull();
    expect(listing.activeVersionId).toBe(v2.id);
    expect(listing.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(listing.versions[1].user.username).toBe("admin-user");

    // Rollback to v1
    res = await api("/workspace/support-desk/prompt-rollback", {
      method: "POST",
      headers: asAdmin,
      body: { versionId: v1.id, summary: "reverting v2" },
    });
    expect(res.status).toBe(200);
    const { version: v3 } = await res.json();
    expect(v3.version).toBe(3);
    expect(v3.prompt).toBe("V1 PROMPT");
    expect(v3.rollbackOfId).toBe(v1.id);
    expect(v3.summary).toBe("reverting v2");

    // Workspace is bound to the rollback version.
    const workspace = await db().workspaces.findFirst({
      where: { id: WS_ID },
    });
    expect(workspace.openAiPrompt).toBe("V1 PROMPT");
    expect(workspace.activePromptVersionId).toBe(v3.id);

    // Audit events were logged with the operator.
    const events = db()._state.tables.event_logs;
    expect(events.map((e) => e.event)).toEqual([
      "workspace_prompt_published",
      "workspace_prompt_published",
      "workspace_prompt_rollback",
    ]);
    expect(events.every((e) => e.userId === 9)).toBe(true);
  });

  it("returns 400 when publishing with no draft or rolling back to an unknown version", async () => {
    let res = await api("/workspace/support-desk/prompt-publish", {
      method: "POST",
      headers: asAdmin,
      body: {},
    });
    expect(res.status).toBe(400);

    res = await api("/workspace/support-desk/prompt-rollback", {
      method: "POST",
      headers: asAdmin,
      body: { versionId: 12345 },
    });
    expect(res.status).toBe(400);

    res = await api("/workspace/support-desk/prompt-rollback", {
      method: "POST",
      headers: asAdmin,
      body: {},
    });
    expect(res.status).toBe(400);
  });

  it("discards a draft", async () => {
    await api("/workspace/support-desk/prompt-draft", {
      method: "POST",
      headers: asAdmin,
      body: { prompt: "soon discarded" },
    });
    const res = await api("/workspace/support-desk/prompt-draft", {
      method: "DELETE",
      headers: asAdmin,
    });
    expect(res.status).toBe(200);
    const { discarded } = await res.json();
    expect(discarded).toBe(true);

    const listing = await (
      await api("/workspace/support-desk/prompt-versions", { headers: asAdmin })
    ).json();
    expect(listing.draft).toBeNull();
  });
});
