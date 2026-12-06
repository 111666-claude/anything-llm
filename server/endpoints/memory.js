const { Memory } = require("../models/memory");
const { SystemSettings } = require("../models/systemSettings");
const { User } = require("../models/user");
const { userFromSession, reqBody } = require("../utils/http");
const { validatedRequest } = require("../utils/middleware/validatedRequest");
const {
  flexUserRoleValid,
  ROLES,
} = require("../utils/middleware/multiUserProtected");
const { validWorkspaceSlug } = require("../utils/middleware/validWorkspace");

const MEMORY_LIST_STATUSES = ["active", "expired", "all"];

async function memoryFeatureEnabled(_req, response, next) {
  const enabled = await SystemSettings.memoriesEnabled();
  if (!enabled)
    return response.status(403).json({ error: "Personalization is disabled." });
  next();
}

/**
 * Effective memory settings for the current user. The global switch gates
 * everything; a per-user `memoryEnabled = false` is an independent opt-out
 * that only affects that user.
 * @param {{id?:number|null}|null} user
 */
async function memoryPreferencesForUser(user) {
  const [
    globalMemoryEnabled,
    autoExtractionEnabled,
    retentionDays,
    userMemoryEnabled,
  ] = await Promise.all([
    SystemSettings.memoriesEnabled(),
    SystemSettings.memoryAutoExtractionSetting(),
    SystemSettings.memoryRetentionDays(),
    User.memoryEnabledPreference(user?.id),
  ]);
  return {
    globalMemoryEnabled,
    autoExtractionEnabled,
    retentionDays,
    // null = inherit the global setting; true/false = explicit user choice.
    userMemoryEnabled,
    effectiveEnabled: globalMemoryEnabled && userMemoryEnabled !== false,
  };
}

/**
 * Loads the memory by :memoryId and, in multi-user mode, scopes the query to the requester's userId.
 * A memory owned by another user returns null here and is indistinguishable from "not found" — 404 either way.
 */
async function validateMemoryOwner(request, response, next) {
  try {
    const clause = { id: Number(request.params.memoryId) };
    if (response.locals.multiUserMode) {
      const user = await userFromSession(request, response);
      clause.userId = user?.id ?? null;
    }

    const memory = await Memory.get(clause);
    if (!memory)
      return response.status(404).json({ error: "Memory not found." });

    // Stash the loaded row so handlers can avoid a second lookup.
    response.locals.memory = memory;
    next();
  } catch (e) {
    console.error(e);
    return response.sendStatus(500);
  }
}

function memoryEndpoints(app) {
  if (!app) return;

  // ---------------------------------------------------------------
  // User-level memory preference (opt-out + effective policy).
  // Registered before the generic PUT /memories/:memoryId route so
  // "preferences" is not captured as a memory id.
  // ---------------------------------------------------------------
  app.get(
    "/memories/preferences",
    [validatedRequest, flexUserRoleValid([ROLES.all]), memoryFeatureEnabled],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const preferences = await memoryPreferencesForUser(user);
        response.status(200).json({ preferences });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  app.put(
    "/memories/preferences",
    [validatedRequest, flexUserRoleValid([ROLES.all]), memoryFeatureEnabled],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        if (!user?.id)
          return response
            .status(401)
            .json({ error: "An authenticated user is required." });

        const body = reqBody(request);
        let value;
        if (Object.prototype.hasOwnProperty.call(body, "memoryEnabled"))
          value = body.memoryEnabled;
        else if (Object.prototype.hasOwnProperty.call(body, "enabled"))
          value = body.enabled;
        else
          return response
            .status(400)
            .json({ error: "memoryEnabled is required." });

        const { success, error } = await User.update(user.id, {
          memoryEnabled: value,
        });
        if (!success) return response.status(400).json({ error });

        const preferences = await memoryPreferencesForUser({ id: user.id });
        response.status(200).json({ preferences });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  // On-demand retry of the expired-memory cleanup (admin only). The scheduled
  // job runs the same idempotent sweep; this endpoint lets an operator retry
  // immediately after a transient failure.
  app.post(
    "/memories/cleanup",
    [validatedRequest, flexUserRoleValid([ROLES.admin])],
    async (_request, response) => {
      try {
        const summary = await Memory.cleanupExpiredMemories();
        response.status(200).json({ success: true, summary });
      } catch (e) {
        console.error(e);
        return response.status(500).json({ error: e.message });
      }
    }
  );

  app.get(
    "/workspaces/:slug/memories",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;

        // Management list semantics:
        //   status=active  (default) — injectable memories only
        //   status=expired          — rows past their retention deadline
        //   status=all              — every row, each annotated with
        //                             `expired`/`status` for the UI
        const status = MEMORY_LIST_STATUSES.includes(request.query.status)
          ? request.query.status
          : "active";
        const now = Memory.now();

        const [globalMemories, workspaceMemories] = await Promise.all([
          Memory.globalForUser(user?.id, { status, now }),
          Memory.forUserWorkspace(user?.id, workspace.id, { status, now }),
        ]);

        const preferences = await memoryPreferencesForUser(user);
        response.status(200).json({
          memories: {
            global: globalMemories.map((m) => Memory.serialize(m, now)),
            workspace: workspaceMemories.map((m) => Memory.serialize(m, now)),
          },
          preferences,
        });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  app.post(
    "/workspaces/:slug/memories",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const user = await userFromSession(request, response);
        const workspace = response.locals.workspace;
        const {
          content,
          scope = "workspace",
          retentionDays = null,
          expiresAt = null,
        } = reqBody(request);
        const { memory, message } = await Memory.create({
          userId: user?.id,
          workspaceId: scope === "global" ? null : workspace.id,
          scope,
          content: content.trim(),
          retentionDays,
          expiresAt,
        });

        if (!memory) return response.status(400).json({ error: message });
        response
          .status(200)
          .json({ memory: Memory.serialize(memory, Memory.now()) });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  app.put(
    "/memories/:memoryId",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validateMemoryOwner,
    ],
    async (request, response) => {
      try {
        const memoryId = Number(request.params.memoryId);
        const { content } = reqBody(request);
        const { memory, message } = await Memory.update(memoryId, {
          content: content.trim(),
        });

        if (!memory) return response.status(400).json({ error: message });
        response.status(200).json({ memory });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  app.delete(
    "/memories/:memoryId",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validateMemoryOwner,
    ],
    async (request, response) => {
      try {
        const memoryId = Number(request.params.memoryId);
        await Memory.delete(memoryId);
        response.status(200).json({ success: true });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  app.post(
    "/memories/:memoryId/promote",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validateMemoryOwner,
    ],
    async (request, response) => {
      try {
        const memoryId = Number(request.params.memoryId);
        const { memory, message } = await Memory.promoteToGlobal(memoryId);
        if (!memory) return response.status(400).json({ error: message });

        response.status(200).json({ memory: Memory.serialize(memory) });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  app.post(
    "/memories/:memoryId/demote/:slug",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validateMemoryOwner,
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const memoryId = Number(request.params.memoryId);
        const targetWorkspace = response.locals.workspace;

        const { memory, message } = await Memory.demoteToWorkspace(
          memoryId,
          targetWorkspace.id
        );

        if (!memory) return response.status(400).json({ error: message });
        response.status(200).json({ memory: Memory.serialize(memory) });
      } catch (e) {
        console.error(e);
        return response.sendStatus(500);
      }
    }
  );

  // Extend a single memory's retention, or make it permanent
  // ({ permanent: true } / { days: null }). `extend` is an alias for clients
  // that prefer the verb.
  const retentionHandler = async (request, response) => {
    try {
      const memoryId = Number(request.params.memoryId);
      const { days = null, permanent = false } = reqBody(request);
      const { memory, message } = await Memory.extendRetention(memoryId, {
        days,
        permanent,
      });
      if (!memory) return response.status(400).json({ error: message });
      response.status(200).json({ memory: Memory.serialize(memory) });
    } catch (e) {
      console.error(e);
      return response.sendStatus(500);
    }
  };

  app.post(
    "/memories/:memoryId/retention",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validateMemoryOwner,
    ],
    retentionHandler
  );

  app.post(
    "/memories/:memoryId/extend",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.all]),
      memoryFeatureEnabled,
      validateMemoryOwner,
    ],
    retentionHandler
  );
}

module.exports = { memoryEndpoints };
