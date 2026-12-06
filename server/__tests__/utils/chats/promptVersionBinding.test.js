/* eslint-env jest, node */
/**
 * End-to-end-ish verification of versioned workspace prompts against a fake
 * model: two fixed published versions, concurrent in-flight streams and one
 * rollback. Asserts on the exact system prompts the fake model receives.
 *
 * The chat lifecycle mirrors server/utils/chats/stream.js: each turn fetches
 * the workspace once at start, resolves the system prompt once, and only
 * later sends messages to the LLM connector - so a publish landing mid-stream
 * must not change what an already-started stream sends.
 */
jest.mock("../../../utils/prisma", () =>
  require("../../helpers/inMemoryPrisma").db()
);
jest.mock("../../../utils/memories", () => ({
  promptWithMemories: jest.fn(async ({ systemPrompt }) => systemPrompt),
}));

const { chatPrompt } = require("../../../utils/chats");
const {
  WorkspacePromptVersion,
} = require("../../../models/workspacePromptVersion");
const { db } = require("../../helpers/inMemoryPrisma");

const WS_ID = 1;
const ADMIN_ID = 9;

const V1_PROMPT = "V1-RULES: answer for {workspace.name} at {company}.";
const V2_PROMPT = "V2-RULES: terse answers for {workspace.name} at {company}.";
const DRAFT_PROMPT = "DRAFT-SECRET: never shipped";

/** Fake LLM connector: records every message batch it is asked to complete. */
const fakeModel = {
  requests: [],
  async getChatCompletion(messages) {
    this.requests.push(messages);
    return { textResponse: "ok", metrics: {} };
  },
  systemPrompts() {
    return this.requests.map(
      (messages) => messages.find((m) => m.role === "system")?.content
    );
  },
};

/**
 * Start a chat turn the way the stream endpoint does: snapshot the workspace
 * and resolve the system prompt once, up front.
 */
async function beginChatTurn(message) {
  const workspace = await db().workspaces.findFirst({ where: { id: WS_ID } });
  const systemPrompt = await chatPrompt(workspace, null, {
    skipMemories: true,
  });
  return { systemPrompt, message };
}

/** Finish a previously started turn by calling the model. */
async function completeChatTurn(turn) {
  return fakeModel.getChatCompletion([
    { role: "system", content: turn.systemPrompt },
    { role: "user", content: turn.message },
  ]);
}

async function publishVersion(prompt, summary) {
  await WorkspacePromptVersion.saveDraft({
    workspaceId: WS_ID,
    prompt,
    userId: ADMIN_ID,
  });
  const { version, message } = await WorkspacePromptVersion.publish({
    workspaceId: WS_ID,
    userId: ADMIN_ID,
    summary,
  });
  expect(message).toBeNull();
  return version;
}

beforeEach(async () => {
  db()._reset();
  fakeModel.requests = [];
  await db().workspaces.create({
    data: {
      id: WS_ID,
      name: "Support Desk",
      slug: "support-desk",
      openAiPrompt: "LEGACY UNVERSIONED PROMPT",
      activePromptVersionId: null,
    },
  });
  await db().users.create({
    data: { id: ADMIN_ID, username: "admin-user", role: "admin", password: "x" },
  });
  // User-defined prompt variable - variable substitution must keep working.
  await db().system_prompt_variables.create({
    data: {
      key: "company",
      value: "ACME Corp",
      description: "Company name",
      type: "static",
      userId: null,
    },
  });
});

describe("versioned workspace prompts through the chat pipeline", () => {
  it("binds new turns to the published version, keeps in-flight streams on their start version, and restores v1 on rollback", async () => {
    // --- Two fixed versions -------------------------------------------------
    const v1 = await publishVersion(V1_PROMPT, "initial prompt release");
    expect(v1.version).toBe(1);

    // Stream A starts while v1 is live.
    const streamA = await beginChatTurn("hello from A");

    // v2 is published while stream A is still in flight.
    const v2 = await publishVersion(V2_PROMPT, "tone rework");

    // Stream B starts after the publish -> must bind to v2.
    const streamB = await beginChatTurn("hello from B");

    // Both streams now call the model concurrently.
    await Promise.all([completeChatTurn(streamA), completeChatTurn(streamB)]);

    // The in-flight stream kept its starting version (v1)...
    expect(fakeModel.systemPrompts()[0]).toBe(
      "V1-RULES: answer for Support Desk at ACME Corp."
    );
    // ...and the new turn is bound to the freshly published version (v2),
    // with variable substitution applied in both cases.
    expect(fakeModel.systemPrompts()[1]).toBe(
      "V2-RULES: terse answers for Support Desk at ACME Corp."
    );

    // --- Rollback -----------------------------------------------------------
    const { version: rolledBack, message } = await WorkspacePromptVersion.rollback(
      {
        workspaceId: WS_ID,
        versionId: v1.id,
        userId: ADMIN_ID,
        summary: "v2 caused regressions, restoring v1",
      }
    );
    expect(message).toBeNull();
    expect(rolledBack.version).toBe(3);
    expect(rolledBack.rollbackOfId).toBe(v1.id);
    expect(rolledBack.summary).toBe("v2 caused regressions, restoring v1");
    expect(rolledBack.user.username).toBe("admin-user");

    // New turns after the rollback send the v1 prompt to the model again.
    const streamC = await beginChatTurn("hello from C");
    await completeChatTurn(streamC);
    expect(fakeModel.systemPrompts()[2]).toBe(
      "V1-RULES: answer for Support Desk at ACME Corp."
    );

    // The workspace row stays synced with the active version.
    const workspace = await db().workspaces.findFirst({ where: { id: WS_ID } });
    expect(workspace.activePromptVersionId).toBe(rolledBack.id);
    expect(workspace.openAiPrompt).toBe(V1_PROMPT);
    expect(v2.version).toBe(2);
  });

  it("never sends an unpublished draft to the model", async () => {
    await publishVersion(V1_PROMPT, "v1");

    // A draft exists but has not been published.
    await WorkspacePromptVersion.saveDraft({
      workspaceId: WS_ID,
      prompt: DRAFT_PROMPT,
      userId: ADMIN_ID,
    });

    const turn = await beginChatTurn("hi");
    await completeChatTurn(turn);

    expect(fakeModel.systemPrompts()[0]).toBe(
      "V1-RULES: answer for Support Desk at ACME Corp."
    );
    expect(fakeModel.systemPrompts().join("\n")).not.toContain("DRAFT-SECRET");

    // Discarding the draft changes nothing for chat.
    await WorkspacePromptVersion.discardDraft(WS_ID);
    const turn2 = await beginChatTurn("hi again");
    await completeChatTurn(turn2);
    expect(fakeModel.systemPrompts()[1]).toBe(
      "V1-RULES: answer for Support Desk at ACME Corp."
    );
  });

  it("falls back to the legacy workspace prompt when no version was ever published", async () => {
    const turn = await beginChatTurn("hi");
    await completeChatTurn(turn);
    expect(fakeModel.systemPrompts()[0]).toBe("LEGACY UNVERSIONED PROMPT");
  });
});
