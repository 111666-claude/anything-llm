/**
 * Protected tools for unattended (scheduled job) agent runs.
 *
 * A tool is protected when it performs an irreversible or externally visible
 * side effect (sending email/messages, mutating mailboxes or calendars,
 * writing to the file system, creating other scheduled jobs, ...). The exact
 * set is the set of tools that already gate themselves behind
 * `aibitat.requestToolApproval()` in interactive sessions: the codebase's own
 * definition of "this call needs a human".
 *
 * In an interactive session these tools keep their normal approval behavior
 * (websocket/Telegram card, whitelist, auto-approve ENV). Only scheduled job
 * workers route them through the persisted pending-approval flow instead of
 * auto-approving.
 *
 * Keep this list in sync with the plugins that call `requestToolApproval`.
 * @type {ReadonlySet<string>}
 */
const PROTECTED_TOOLS = new Set([
  // File creation / file system writes
  "create-text-file",
  "create-docx-file",
  "create-excel-file",
  "create-pdf-file",
  "create-pptx-presentation",
  "filesystem-create-directory",
  "filesystem-copy-file",
  "filesystem-move-file",
  "filesystem-edit-file",
  "filesystem-write-text-file",
  // Gmail — sends and mailbox mutations
  "gmail-send-email",
  "gmail-reply-to-thread",
  "gmail-send-draft",
  "gmail-create-draft",
  "gmail-create-draft-reply",
  "gmail-update-draft",
  "gmail-delete-draft",
  "gmail-mark-read",
  "gmail-mark-unread",
  "gmail-move-to-inbox",
  "gmail-move-to-archive",
  "gmail-move-to-trash",
  // Outlook — sends and draft mutations
  "outlook-send-email",
  "outlook-send-draft",
  "outlook-create-draft",
  "outlook-update-draft",
  "outlook-delete-draft",
  // Google Calendar mutations
  "gcal-create-event",
  "gcal-update-event",
  "gcal-quick-add",
  "gcal-set-my-status",
  // Agent self-modification
  "create-scheduled-job",
]);

/**
 * Whether a tool call must be held for human approval in an unattended run.
 * @param {string} toolName
 * @returns {boolean}
 */
function isProtectedTool(toolName) {
  return !!toolName && PROTECTED_TOOLS.has(String(toolName));
}

module.exports = { PROTECTED_TOOLS, isProtectedTool };
