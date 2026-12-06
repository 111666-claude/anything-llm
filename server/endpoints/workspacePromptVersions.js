const { reqBody, userFromSession } = require("../utils/http");
const { validatedRequest } = require("../utils/middleware/validatedRequest");
const {
  flexUserRoleValid,
  ROLES,
} = require("../utils/middleware/multiUserProtected");
const { validWorkspaceSlug } = require("../utils/middleware/validWorkspace");
const { WorkspacePromptVersion } = require("../models/workspacePromptVersion");
const { PromptHistory } = require("../models/promptHistory");
const { EventLogs } = require("../models/eventLogs");

/**
 * Versioned workspace system prompt endpoints.
 *
 * Every route here is restricted to admin/manager roles so a pending draft is
 * never exposed to regular users - regular chat flows only ever see the
 * published prompt via `workspaces.openAiPrompt`, which is synced atomically
 * on publish/rollback.
 */
function workspacePromptVersionEndpoints(app) {
  if (!app) return;

  // List the published versions and the pending draft (if any) for a workspace.
  app.get(
    "/workspace/:slug/prompt-versions",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const workspace = response.locals.workspace;
        const [versions, draft] = await Promise.all([
          WorkspacePromptVersion.published(workspace.id),
          WorkspacePromptVersion.draft(workspace.id),
        ]);
        return response.status(200).json({
          activeVersionId: workspace.activePromptVersionId ?? null,
          versions,
          draft,
        });
      } catch (e) {
        console.error(e.message, e);
        return response.sendStatus(500).end();
      }
    }
  );

  // Create or replace the pending draft prompt. Does NOT affect live chats.
  app.post(
    "/workspace/:slug/prompt-draft",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;
        const { prompt = null, summary = null } = reqBody(request);
        const { draft, message } = await WorkspacePromptVersion.saveDraft({
          workspaceId: workspace.id,
          prompt,
          summary,
          userId: user?.id ?? null,
        });
        if (!draft) return response.status(400).json({ error: message });
        return response.status(200).json({ draft });
      } catch (e) {
        console.error(e.message, e);
        return response.sendStatus(500).end();
      }
    }
  );

  // Discard the pending draft without publishing it.
  app.delete(
    "/workspace/:slug/prompt-draft",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const workspace = response.locals.workspace;
        const discarded = await WorkspacePromptVersion.discardDraft(
          workspace.id
        );
        return response.status(200).json({ success: true, discarded });
      } catch (e) {
        console.error(e.message, e);
        return response.sendStatus(500).end();
      }
    }
  );

  // Publish the pending draft. New chat turns bind to the new version;
  // already-running streams keep the prompt they started with.
  app.post(
    "/workspace/:slug/prompt-publish",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;
        const { summary = null } = reqBody(request);

        const { version, message } = await WorkspacePromptVersion.publish({
          workspaceId: workspace.id,
          userId: user?.id ?? null,
          summary,
        });
        if (!version) return response.status(400).json({ error: message });

        // Preserve the previous live prompt in the legacy prompt history and
        // leave an audit trail with the operator and change summary.
        await PromptHistory.handlePromptChange(workspace, user);
        await EventLogs.logEvent(
          "workspace_prompt_published",
          {
            workspaceName: workspace.name,
            version: version.version,
            summary: version.summary,
          },
          user?.id
        );

        return response.status(200).json({ version });
      } catch (e) {
        console.error(e.message, e);
        return response.sendStatus(500).end();
      }
    }
  );

  // Roll back to a previously published version. Creates a new published
  // version restoring the target prompt and binds the workspace to it.
  app.post(
    "/workspace/:slug/prompt-rollback",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;
        const { versionId = null, summary = null } = reqBody(request);
        if (!versionId)
          return response.status(400).json({ error: "versionId is required." });

        const { version, message } = await WorkspacePromptVersion.rollback({
          workspaceId: workspace.id,
          versionId,
          userId: user?.id ?? null,
          summary,
        });
        if (!version) return response.status(400).json({ error: message });

        await PromptHistory.handlePromptChange(workspace, user);
        await EventLogs.logEvent(
          "workspace_prompt_rollback",
          {
            workspaceName: workspace.name,
            version: version.version,
            rollbackOfId: version.rollbackOfId,
            summary: version.summary,
          },
          user?.id
        );

        return response.status(200).json({ version });
      } catch (e) {
        console.error(e.message, e);
        return response.sendStatus(500).end();
      }
    }
  );
}

module.exports = { workspacePromptVersionEndpoints };
