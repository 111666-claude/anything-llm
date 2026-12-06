const prisma = require("../utils/prisma");

const STATUS = {
  draft: "draft",
  published: "published",
};

const USER_INCLUDE = {
  user: {
    select: {
      id: true,
      username: true,
      role: true,
    },
  },
};

/**
 * Versioned workspace system prompts.
 *
 * Edits are stored as a single per-workspace "draft" row that is never sent to
 * the LLM and is only exposed to admin/manager roles. Publishing promotes the
 * draft to an immutable "published" version, points the workspace's
 * `activePromptVersionId` at it and syncs `workspaces.openAiPrompt` so every
 * new chat turn binds to that exact version while in-flight streams keep the
 * prompt they started with. Rollbacks create a new published version that
 * restores a previous prompt, recording the operator and a change summary.
 */
const WorkspacePromptVersion = {
  STATUS,

  /**
   * Get the current draft for a workspace, if any.
   * @param {number} workspaceId
   * @returns {Promise<object|null>}
   */
  draft: async function (workspaceId) {
    try {
      return await prisma.workspace_prompt_versions.findFirst({
        where: { workspaceId: Number(workspaceId), status: STATUS.draft },
        orderBy: { id: "desc" },
        include: USER_INCLUDE,
      });
    } catch (error) {
      console.error(error.message);
      return null;
    }
  },

  /**
   * Create or replace the draft prompt for a workspace. There is at most one
   * draft per workspace; saving again overwrites the pending draft.
   * @param {{workspaceId: number, prompt: string, summary?: string|null, userId?: number|null}} params
   * @returns {Promise<{draft: object|null, message: string|null}>}
   */
  saveDraft: async function ({
    workspaceId,
    prompt,
    summary = null,
    userId = null,
  }) {
    if (!prompt || typeof prompt !== "string")
      return { draft: null, message: "prompt must be a non-empty string." };

    try {
      const existing = await prisma.workspace_prompt_versions.findFirst({
        where: { workspaceId: Number(workspaceId), status: STATUS.draft },
        orderBy: { id: "desc" },
      });

      const data = {
        prompt: String(prompt),
        summary: summary ? String(summary) : null,
        createdBy: userId ? Number(userId) : null,
        createdAt: new Date(),
      };

      const draft = existing
        ? await prisma.workspace_prompt_versions.update({
            where: { id: existing.id },
            data,
            include: USER_INCLUDE,
          })
        : await prisma.workspace_prompt_versions.create({
            data: {
              ...data,
              workspaceId: Number(workspaceId),
              status: STATUS.draft,
            },
            include: USER_INCLUDE,
          });

      return { draft, message: null };
    } catch (error) {
      console.error(error.message);
      return { draft: null, message: error.message };
    }
  },

  /**
   * Discard the pending draft for a workspace, if any.
   * @param {number} workspaceId
   * @returns {Promise<boolean>} true if a draft was discarded.
   */
  discardDraft: async function (workspaceId) {
    try {
      const { count } = await prisma.workspace_prompt_versions.deleteMany({
        where: { workspaceId: Number(workspaceId), status: STATUS.draft },
      });
      return count > 0;
    } catch (error) {
      console.error(error.message);
      return false;
    }
  },

  /**
   * List all published versions for a workspace, newest first.
   * @param {number} workspaceId
   * @returns {Promise<object[]>}
   */
  published: async function (workspaceId) {
    try {
      return await prisma.workspace_prompt_versions.findMany({
        where: { workspaceId: Number(workspaceId), status: STATUS.published },
        orderBy: { version: "desc" },
        include: USER_INCLUDE,
      });
    } catch (error) {
      console.error(error.message);
      return [];
    }
  },

  /**
   * Get the published version the workspace is currently bound to.
   * @param {number} workspaceId
   * @returns {Promise<object|null>}
   */
  activeVersion: async function (workspaceId) {
    try {
      const workspace = await prisma.workspaces.findFirst({
        where: { id: Number(workspaceId) },
        select: { activePromptVersionId: true },
      });
      if (!workspace?.activePromptVersionId) return null;
      return await prisma.workspace_prompt_versions.findFirst({
        where: {
          id: workspace.activePromptVersionId,
          workspaceId: Number(workspaceId),
          status: STATUS.published,
        },
        include: USER_INCLUDE,
      });
    } catch (error) {
      console.error(error.message);
      return null;
    }
  },

  /**
   * Next sequential version number for a workspace's published prompts.
   * @param {number} workspaceId
   * @param {object} [tx] - optional prisma transaction client
   * @returns {Promise<number>}
   * @private
   */
  _nextVersion: async function (workspaceId, tx = prisma) {
    const result = await tx.workspace_prompt_versions.aggregate({
      where: { workspaceId: Number(workspaceId), status: STATUS.published },
      _max: { version: true },
    });
    return (result?._max?.version || 0) + 1;
  },

  /**
   * Publish the pending draft: the draft row becomes an immutable published
   * version and the workspace is bound to it (activePromptVersionId +
   * openAiPrompt are synced inside the same transaction). New chat turns will
   * use this prompt; already-running streams keep their starting version.
   * @param {{workspaceId: number, userId?: number|null, summary?: string|null}} params
   * @returns {Promise<{version: object|null, message: string|null}>}
   */
  publish: async function ({ workspaceId, userId = null, summary = null }) {
    try {
      return await prisma.$transaction(async (tx) => {
        const draft = await tx.workspace_prompt_versions.findFirst({
          where: { workspaceId: Number(workspaceId), status: STATUS.draft },
          orderBy: { id: "desc" },
        });
        if (!draft)
          return { version: null, message: "No draft prompt to publish." };

        const published = await tx.workspace_prompt_versions.update({
          where: { id: draft.id },
          data: {
            status: STATUS.published,
            version: await this._nextVersion(workspaceId, tx),
            summary: summary ? String(summary) : draft.summary,
            createdBy: userId ? Number(userId) : draft.createdBy,
            publishedAt: new Date(),
          },
          include: USER_INCLUDE,
        });

        await tx.workspaces.update({
          where: { id: Number(workspaceId) },
          data: {
            openAiPrompt: draft.prompt,
            activePromptVersionId: published.id,
            lastUpdatedAt: new Date(),
          },
        });

        return { version: published, message: null };
      });
    } catch (error) {
      console.error(error.message);
      return { version: null, message: error.message };
    }
  },

  /**
   * Roll back to a previously published version. Creates a NEW published
   * version restoring the target prompt (history stays immutable) and binds
   * the workspace to it. Records the operator and a change summary.
   * @param {{workspaceId: number, versionId: number, userId?: number|null, summary?: string|null}} params
   * @returns {Promise<{version: object|null, message: string|null}>}
   */
  rollback: async function ({
    workspaceId,
    versionId,
    userId = null,
    summary = null,
  }) {
    try {
      return await prisma.$transaction(async (tx) => {
        const target = await tx.workspace_prompt_versions.findFirst({
          where: {
            id: Number(versionId),
            workspaceId: Number(workspaceId),
            status: STATUS.published,
          },
        });
        if (!target)
          return {
            version: null,
            message: "Published prompt version not found for this workspace.",
          };

        const published = await tx.workspace_prompt_versions.create({
          data: {
            workspaceId: Number(workspaceId),
            prompt: target.prompt,
            status: STATUS.published,
            version: await this._nextVersion(workspaceId, tx),
            summary: summary
              ? String(summary)
              : `Rollback to version ${target.version}`,
            rollbackOfId: target.id,
            createdBy: userId ? Number(userId) : null,
            publishedAt: new Date(),
          },
          include: USER_INCLUDE,
        });

        await tx.workspaces.update({
          where: { id: Number(workspaceId) },
          data: {
            openAiPrompt: target.prompt,
            activePromptVersionId: published.id,
            lastUpdatedAt: new Date(),
          },
        });

        return { version: published, message: null };
      });
    } catch (error) {
      console.error(error.message);
      return { version: null, message: error.message };
    }
  },
};

module.exports = { WorkspacePromptVersion };
