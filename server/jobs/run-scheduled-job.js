const { log, conclude } = require("./helpers/index.js");
const { v4: uuidv4 } = require("uuid");
const { safeJsonParse } = require("../utils/http");
const {
  agentActionCb,
  SCHEDULED_JOB_TIMEOUT_MS,
  sendWebPushNotification,
  sendApprovalPushNotification,
} = require("./helpers/scheduled-job-helper.js");
const { ScheduledJob } = require("../models/scheduledJob.js");
const { ScheduledJobRun } = require("../models/scheduledJobRun.js");
const {
  installScheduledJobApprovalGate,
} = require("../utils/agents/scheduledJobApprovalGate.js");

/** Status of the scheduled job run @type {'success' | 'failed' | 'timed_out' | 'not_found' | 'killed' | undefined} */
let status;
let runId = null;

process.on("SIGTERM", async () => {
  status = "killed";
  log("Received SIGTERM, marking job as killed by user");
  if (runId) {
    const {
      ScheduledJobToolApproval,
    } = require("../models/scheduledJobToolApproval.js");
    // The paused call dies with this worker — never leave an approval that
    // could be mistaken for actionable after the run is gone.
    await ScheduledJobToolApproval.expireForRun(runId);
    await ScheduledJobRun.kill(runId);
  }
  conclude();
});

process.on("message", async (payload) => {
  const { jobId, runId: payloadRunId } = payload;
  runId = payloadRunId;
  let timeoutId = null;
  let errorMessage = null;

  // The run row was created by the parent process (BackgroundService) in
  // status `queued` (it may have been waiting in p-queue). The worker
  // transitions it to `running` here so `startedAt` reflects actual execution
  // start, then runs to a terminal state. If the job has been deleted between
  // enqueue and now, fail the row.
  try {
    if (!jobId || !runId) return;

    const job = await ScheduledJob.get({ id: Number(jobId) });
    if (!job) {
      log(`Scheduled job ${jobId} not found`);
      status = "not_found";
      return;
    }

    // Transition queued -> running. If this returns false, the row was
    // already moved to a terminal state (e.g. parent failed it because it
    // thought the worker had died). Bail out without touching it further.
    const transitioned = await ScheduledJobRun.markRunning(runId);
    if (!transitioned) {
      log(
        `Scheduled job "${job.name}" (id=${job.id}) is no longer queued, skipping`
      );
      return;
    }

    log(
      `Starting scheduled job: "${job.name}" (id=${job.id}) with timeout ${SCHEDULED_JOB_TIMEOUT_MS}ms`
    );
    await ScheduledJob.updateRunTimestamps(job.id);
    const { handler, thoughts, toolCalls, state } = agentActionCb();

    const { EphemeralAgentHandler } = require("../utils/agents/ephemeral.js");
    const agentHandler = await new EphemeralAgentHandler({
      uuid: uuidv4(),
      prompt: job.prompt,
    }).init();

    // Tool overrides control which tools the agent can use:
    // - Array with items: only those specific tools are loaded
    // - Empty array: no tools are loaded
    const toolOverrides = safeJsonParse(job.tools, []);
    await agentHandler.createAIbitat({
      handler,
      toolOverrides,
    });

    // Tool approval policy for unattended runs:
    // - Non-protected (no side effect) tools keep the previous auto-approve
    //   behavior via the gate's requestToolApproval implementation.
    // - Protected (side-effecting, e.g. email-sending) tools are wrapped so the
    //   run pauses into a persisted pending approval and only resumes the same
    //   call once, after an authorized user approves it. Denial, expiry, job
    //   deletion and server restarts can never execute the tool.
    installScheduledJobApprovalGate(agentHandler.aibitat, {
      runId,
      log,
      onApprovalCreated: (approval) =>
        sendApprovalPushNotification(job, runId, approval, log),
    });

    // Capture tool results for the execution trace
    agentHandler.aibitat.onToolCallResult(
      ({ toolName, arguments: args, result }) => {
        toolCalls.push({
          toolName,
          arguments: args,
          result,
          timestamp: Date.now(),
        });
      }
    );

    // Timeout only counts time the agent is actually executing. While the run
    // is `waiting_approval` the worker is parked on a human, so the execution
    // deadline is paused until the run resumes.
    const startTime = Date.now();
    let activeMs = 0;
    let lastTick = startTime;
    await Promise.race([
      agentHandler.startAgentCluster(),
      new Promise((_, reject) => {
        const tick = async () => {
          const now = Date.now();
          const run = await ScheduledJobRun.get({ id: Number(runId) });
          if (run?.status !== ScheduledJobRun.statuses.waiting_approval) {
            activeMs += now - lastTick;
          }
          lastTick = now;
          if (activeMs >= SCHEDULED_JOB_TIMEOUT_MS) {
            timeoutId = null;
            reject(new Error("SCHEDULED_JOB_TIMEOUT"));
            return;
          }
          timeoutId = setTimeout(tick, 1000);
        };
        timeoutId = setTimeout(tick, 1000);
      }),
    ]).finally(() => {
      if (!timeoutId) return;
      clearTimeout(timeoutId);
      timeoutId = null;
    });
    const duration = Date.now() - startTime;

    // Get outputs from aibitat which include proper type info (e.g., PptxFileDownload, ExcelFileDownload)
    // for correct re-rendering when porting to workspace chat
    const outputs = agentHandler.getPendingOutputs();

    status = "success";
    await ScheduledJobRun.complete(runId, {
      result: {
        text: state.textResponse,
        thoughts,
        toolCalls,
        outputs,
        metrics: state.metrics,
        duration,
      },
    });
    log(`Scheduled job "${job.name}" completed in ${duration}ms)`);
    await sendWebPushNotification(job, runId, state.textResponse, log);
  } catch (error) {
    if (error.message === "SCHEDULED_JOB_TIMEOUT") {
      status = "timed_out";
      log("Scheduled job timed out");
    } else {
      status = "failed";
      log(`Scheduled job error: ${error.message}`);
      errorMessage = error.message;
    }
  } finally {
    // Any approval still waiting when this worker exits can never be resumed
    // (the call lives only in this process), so expire it before finalizing.
    if (runId) {
      const {
        ScheduledJobToolApproval,
      } = require("../models/scheduledJobToolApproval.js");
      await ScheduledJobToolApproval.expireForRun(runId);
    }

    switch (status) {
      case "not_found":
        await ScheduledJobRun.failIfNotTerminal(runId, "Job no longer exists");
        break;
      case "timed_out":
        await ScheduledJobRun.timeout(runId);
        break;
      case "failed":
        await ScheduledJobRun.fail(runId, { error: errorMessage });
        break;
      default: // Do nothing by default (success, killed, other)
        break;
    }

    if (timeoutId) clearTimeout(timeoutId);
    conclude();
  }
});
