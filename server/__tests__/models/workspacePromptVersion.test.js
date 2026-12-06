/* eslint-env jest, node */
jest.mock("../../utils/prisma", () =>
  require("../helpers/inMemoryPrisma").db()
);

const {
  WorkspacePromptVersion,
} = require("../../models/workspacePromptVersion");
const { db } = require("../helpers/inMemoryPrisma");

const WS_ID = 1;

async function seedWorkspace(overrides = {}) {
  return db().workspaces.create({
    data: {
      id: WS_ID,
      name: "Versioned WS",
      slug: "versioned-ws",
      openAiPrompt: "LEGACY LIVE PROMPT",
      activePromptVersionId: null,
      ...overrides,
    },
  });
}

async function seedUser() {
  return db().users.create({
    data: { id: 9, username: "admin-user", role: "admin", password: "x" },
  });
}

const workspaceRow = () =>
  db()._state.tables.workspaces.find((w) => w.id === WS_ID);

beforeEach(() => db()._reset());

describe("WorkspacePromptVersion drafts", () => {
  it("creates a single draft and overwrites it on subsequent saves", async () => {
    await seedWorkspace();
    const first = await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "DRAFT ONE",
      userId: 9,
    });
    expect(first.message).toBeNull();
    expect(first.draft.status).toBe("draft");
    expect(first.draft.version).toBeUndefined();

    const second = await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "DRAFT TWO",
      summary: "reworded",
    });
    expect(second.message).toBeNull();

    const drafts = db()._state.tables.workspace_prompt_versions.filter(
      (row) => row.status === "draft"
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0].prompt).toBe("DRAFT TWO");
    expect(drafts[0].summary).toBe("reworded");
    // Operator from the first save is replaced by the latest editor when given.
    expect(second.draft.createdBy).toBeNull();
  });

  it("rejects an empty prompt", async () => {
    await seedWorkspace();
    const { draft, message } = await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "",
    });
    expect(draft).toBeNull();
    expect(message).toMatch(/non-empty/);
  });

  it("does not touch the live workspace prompt while drafting", async () => {
    await seedWorkspace();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "UNPUBLISHED DRAFT",
    });
    expect(workspaceRow().openAiPrompt).toBe("LEGACY LIVE PROMPT");
    expect(workspaceRow().activePromptVersionId).toBeNull();
  });

  it("discards a pending draft", async () => {
    await seedWorkspace();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "DRAFT",
    });
    expect(await WorkspacePromptVersion.discardDraft(WS_ID)).toBe(true);
    expect(await WorkspacePromptVersion.draft(WS_ID)).toBeNull();
    expect(await WorkspacePromptVersion.discardDraft(WS_ID)).toBe(false);
  });
});

describe("WorkspacePromptVersion publish", () => {
  it("fails cleanly when there is no draft", async () => {
    await seedWorkspace();
    const { version, message } = await WorkspacePromptVersion.publish({
      workspaceId: WS_ID,
    });
    expect(version).toBeNull();
    expect(message).toMatch(/No draft/);
  });

  it("publishes the draft, binds the workspace and records operator + summary", async () => {
    await seedWorkspace();
    await seedUser();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "PUBLISHED V1",
    });

    const { version, message } = await WorkspacePromptVersion.publish({
      workspaceId: WS_ID,
      userId: 9,
      summary: "first release",
    });

    expect(message).toBeNull();
    expect(version.status).toBe("published");
    expect(version.version).toBe(1);
    expect(version.summary).toBe("first release");
    expect(version.createdBy).toBe(9);
    expect(version.publishedAt).toBeInstanceOf(Date);
    expect(version.user.username).toBe("admin-user");

    // Workspace is bound to the new version and the live prompt is synced.
    expect(workspaceRow().openAiPrompt).toBe("PUBLISHED V1");
    expect(workspaceRow().activePromptVersionId).toBe(version.id);

    // The draft is consumed by publishing.
    expect(await WorkspacePromptVersion.draft(WS_ID)).toBeNull();
  });

  it("assigns sequential version numbers across publishes", async () => {
    await seedWorkspace();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "V1 PROMPT",
    });
    const first = await WorkspacePromptVersion.publish({ workspaceId: WS_ID });
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "V2 PROMPT",
    });
    const second = await WorkspacePromptVersion.publish({
      workspaceId: WS_ID,
    });

    expect(first.version.version).toBe(1);
    expect(second.version.version).toBe(2);
    expect(workspaceRow().openAiPrompt).toBe("V2 PROMPT");

    const versions = await WorkspacePromptVersion.published(WS_ID);
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(await WorkspacePromptVersion.activeVersion(WS_ID)).toMatchObject({
      id: second.version.id,
      version: 2,
    });
  });
});

describe("WorkspacePromptVersion rollback", () => {
  it("refuses to roll back to a version that does not exist or is a draft", async () => {
    await seedWorkspace();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "DRAFT ONLY",
    });
    const draftRow = db()._state.tables.workspace_prompt_versions[0];

    const missing = await WorkspacePromptVersion.rollback({
      workspaceId: WS_ID,
      versionId: 999,
    });
    expect(missing.version).toBeNull();

    const draftTarget = await WorkspacePromptVersion.rollback({
      workspaceId: WS_ID,
      versionId: draftRow.id,
    });
    expect(draftTarget.version).toBeNull();
  });

  it("creates a new published version restoring the target prompt", async () => {
    await seedWorkspace();
    await seedUser();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "V1 PROMPT",
    });
    const v1 = await WorkspacePromptVersion.publish({ workspaceId: WS_ID });
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "V2 PROMPT",
    });
    await WorkspacePromptVersion.publish({ workspaceId: WS_ID });

    const { version, message } = await WorkspacePromptVersion.rollback({
      workspaceId: WS_ID,
      versionId: v1.version.id,
      userId: 9,
    });

    expect(message).toBeNull();
    // History stays immutable: rollback is a new version, not a mutation.
    expect(version.version).toBe(3);
    expect(version.prompt).toBe("V1 PROMPT");
    expect(version.rollbackOfId).toBe(v1.version.id);
    expect(version.summary).toBe("Rollback to version 1");
    expect(version.createdBy).toBe(9);
    expect(version.user.username).toBe("admin-user");

    expect(workspaceRow().openAiPrompt).toBe("V1 PROMPT");
    expect(workspaceRow().activePromptVersionId).toBe(version.id);

    const versions = await WorkspacePromptVersion.published(WS_ID);
    expect(versions.map((v) => v.version)).toEqual([3, 2, 1]);
  });

  it("uses the provided change summary instead of the default", async () => {
    await seedWorkspace();
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "V1 PROMPT",
    });
    const v1 = await WorkspacePromptVersion.publish({ workspaceId: WS_ID });
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: "V2 PROMPT",
    });
    await WorkspacePromptVersion.publish({ workspaceId: WS_ID });

    const { version } = await WorkspacePromptVersion.rollback({
      workspaceId: WS_ID,
      versionId: v1.version.id,
      summary: "v2 broke tone guidelines",
    });
    expect(version.summary).toBe("v2 broke tone guidelines");
  });
});
