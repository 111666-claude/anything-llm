/**
 * Standalone end-to-end acceptance for document-version identity on citations.
 *
 * Runs under plain Node (NOT jest) because the LanceDB native binding's
 * Float32Array realm checks fail inside jest's VM. Drives the real production
 * stack with zero external LLM/embedding network calls:
 *   - real Prisma (storage/anythingllm.db, unique workspaces, cleaned up),
 *   - real LanceDB vector provider on an isolated STORAGE_DIR,
 *   - real TextSplitter + the native ONNX embedder (model cached locally),
 *
 * Verifies the requested protocol: fixed two versions x three paragraphs of
 * text, recorded retrieval results, and two chat rounds checking both citation
 * body and version, plus re-embed replacement, superseded/deleted marking and
 * cross-workspace permission isolation.
 *
 * Run:
 *   STORAGE_DIR=<dir> node server/__tests__/acceptance/runCitationVersionAcceptance.js
 */
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");

const SERVER_ROOT = path.resolve(__dirname, "..");
const STORAGE_DIR =
  process.env.STORAGE_DIR ||
  path.resolve(SERVER_ROOT, "storage", "acceptance-version-identity");
process.env.STORAGE_DIR = STORAGE_DIR;
process.env.NODE_ENV = "production";
process.env.EMBEDDING_ENGINE = "native";

const DOCS_DIR = path.join(STORAGE_DIR, "documents", "custom-documents");
fs.mkdirSync(DOCS_DIR, { recursive: true });

const prisma = require(path.join(SERVER_ROOT, "utils", "prisma"));
const { Workspace } = require(path.join(SERVER_ROOT, "models", "workspace"));
const { Document } = require(path.join(SERVER_ROOT, "models", "documents"));
const { DocumentVectors } = require(
  path.join(SERVER_ROOT, "models", "vectors")
);
const { WorkspaceChats } = require(
  path.join(SERVER_ROOT, "models", "workspaceChats")
);
const { LanceDb } = require(
  path.join(SERVER_ROOT, "utils", "vectorDbProviders", "lance")
);
const { fileData } = require(path.join(SERVER_ROOT, "utils", "files"));
const {
  mintVersionIdentity,
  versionMetadata,
  hasVersionIdentity,
  annotateSources,
} = require(path.join(SERVER_ROOT, "utils", "documentVersions"));
const { convertToChatHistory } = require(
  path.join(SERVER_ROOT, "utils", "helpers", "chat", "responses")
);
const { NativeEmbedder } = require(
  path.join(SERVER_ROOT, "utils", "EmbeddingEngines", "native")
);

// ---------------------------------------------------------------------------
// Fixed fixtures: two versions, three paragraphs each, distinct content words.
// ---------------------------------------------------------------------------
const MARKERS = {
  v1: { p1: "alpha-quokka", p2: "brave-otter", p3: "cobalt-heron" },
  v2: { p1: "delta-falcon", p2: "ember-marten", p3: "frost-bison" },
};
function pageContent(version) {
  const m = MARKERS[version];
  const pad = (word) => `${word} `.repeat(60).trim();
  return [
    `Version ${version} paragraph one. ${pad(m.p1)} A unique sentence only in ${version} one.`,
    `Version ${version} paragraph two. ${pad(m.p2)} A unique sentence only in ${version} two.`,
    `Version ${version} paragraph three. ${pad(m.p3)} A unique sentence only in ${version} three.`,
  ].join("\n\n");
}
function writeDocFile(docpath, version) {
  const full = path.join(STORAGE_DIR, "documents", docpath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(
    full,
    JSON.stringify(
      {
        id: uuidv4(),
        url: `file://${full}`,
        title: `policy-doc-${version}`,
        docAuthor: "Acceptance",
        description: "two-version citation fixture",
        docSource: "a text file uploaded by the user.",
        chunkSource: `file://${docpath}`,
        published:
          version === "v1" ? "1/1/2020, 12:00:00 PM" : "1/2/2020, 12:00:00 PM",
        wordCount: pageContent(version).split(/\s+/).length,
        token_count_estimate: Math.ceil(pageContent(version).length / 4),
        name: "document",
        pageContent: pageContent(version),
      },
      null,
      2
    )
  );
  return full;
}

async function runAcceptance() {
  const results = { steps: [], checks: [] };
  const record = (step, ok, detail) => {
    results.steps.push({ step, ok: Boolean(ok), detail });
    if (!ok) throw new Error(`ACCEPTANCE FAILED at "${step}": ${detail}`);
  };
  const check = (name, ok, detail = "") => {
    results.checks.push({ name, ok: Boolean(ok), detail });
    if (!ok) throw new Error(`CHECK FAILED "${name}": ${detail}`);
  };

  const runId = uuidv4().slice(0, 8);
  const docpathA = `custom-documents/policy-${runId}.json`;
  let workspaceA, workspaceB, docRowA;
  let slugA, slugB;
  let v1Identity, v2Identity, v1Sources, v2Sources, chat1, chat2;
  const vectorDb = new LanceDb();
  // Native embedder's embedTextInput is what performSimilaritySearch calls.
  const embedder = new NativeEmbedder();
  const LLMConnector = { embedTextInput: (t) => embedder.embedTextInput(t) };

  try {
    // Remove leftovers from any aborted prior run with this unique run id.
    await prisma.workspace_documents.deleteMany({
      where: { workspace: { name: { contains: runId } } },
    });
    await prisma.workspaces.deleteMany({
      where: { name: { contains: runId } },
    });

    ({ workspace: workspaceA } = await Workspace.new(
      `Acceptance A ${runId}`,
      null,
      {
        similarityThreshold: 0.2,
        topN: 4,
      }
    ));
    ({ workspace: workspaceB } = await Workspace.new(
      `Acceptance B ${runId}`,
      null,
      {
        similarityThreshold: 0.2,
        topN: 4,
      }
    ));
    // Workspace.new always derives the slug from the name (an explicit slug in
    // additionalFields is ignored), so read back the authoritative slugs.
    slugA = workspaceA.slug;
    slugB = workspaceB.slug;

    // Clean any leftover Lance tables for these workspaces.
    for (const s of [slugA, slugB])
      fs.rmSync(path.join(STORAGE_DIR, "lancedb", s), {
        recursive: true,
        force: true,
      });

    // --- Step 1: embed version 1 ------------------------------------------
    writeDocFile(docpathA, "v1");
    const addResult = await Document.addDocuments(workspaceA, [docpathA]);
    record(
      "embed v1",
      addResult.embedded.length === 1 && addResult.failedToEmbed.length === 0,
      JSON.stringify(addResult)
    );
    docRowA = await Document.get({
      workspaceId: workspaceA.id,
      docpath: docpathA,
    });
    check("v1 document row has version identity", !!docRowA.versionId);
    v1Identity = {
      docId: docRowA.docId,
      versionId: docRowA.versionId,
      versionCreatedAt: new Date(docRowA.versionCreatedAt).toISOString(),
    };

    // --- Step 2: retrieve against v1 and record the results ---------------
    const searchV1 = await vectorDb.performSimilaritySearch({
      namespace: slugA,
      input: MARKERS.v1.p1,
      LLMConnector,
      similarityThreshold: 0.2,
      topN: 4,
    });
    v1Sources = searchV1.sources;
    check("v1 retrieval returned chunks", v1Sources.length > 0);
    check(
      "every v1 chunk carries the full version triple",
      v1Sources.every((s) => hasVersionIdentity(s)),
      JSON.stringify(
        v1Sources.map((s) => ({ docId: s.docId, versionId: s.versionId }))
      )
    );
    check(
      "v1 chunks are bound to v1 row docId/versionId",
      v1Sources.every(
        (s) =>
          s.docId === v1Identity.docId && s.versionId === v1Identity.versionId
      )
    );
    check(
      "v1 retrieved body contains v1 markers and no v2 markers",
      v1Sources.some((s) => s.text.includes(MARKERS.v1.p1)) &&
        v1Sources.every((s) => !s.text.includes(MARKERS.v2.p1))
    );

    // --- Step 3: chat round 1 - citation snapshot and current status ------
    const saved1 = await WorkspaceChats.new({
      workspaceId: workspaceA.id,
      prompt: `round 1: ${MARKERS.v1.p1}`,
      response: {
        text: "answer based on version one",
        sources: v1Sources,
        type: "chat",
        attachments: [],
        metrics: {},
      },
    });
    chat1 = saved1.chat;
    let map = await Document.currentVersionMap(workspaceA.id);
    const history1 = convertToChatHistory([chat1], map);
    const assistant1 = history1.find((m) => m.role === "assistant");
    check(
      "round 1 citations marked current",
      assistant1.sources.every((s) => s.versionStatus === "current"),
      JSON.stringify(assistant1.sources.map((s) => s.versionStatus))
    );
    check(
      "round 1 citation body is the immutable v1 snapshot",
      assistant1.sources.every(
        (s) =>
          s.text.includes(MARKERS.v1.p1) ||
          s.text.includes(MARKERS.v1.p2) ||
          s.text.includes(MARKERS.v1.p3)
      )
    );

    // --- Step 4: in-place re-embed with version 2 (same docId) ------------
    writeDocFile(docpathA, "v2");
    v2Identity = mintVersionIdentity(docRowA.docId, pageContent("v2"));
    const v2Data = await fileData(docpathA);
    await vectorDb.deleteDocumentFromNamespace(slugA, docRowA.docId);
    await DocumentVectors.delete({ docId: docRowA.docId });
    const reembed = await vectorDb.addDocumentToNamespace(
      slugA,
      { ...v2Data, ...versionMetadata(v2Identity) },
      docpathA,
      true
    );
    record("re-embed v2", reembed.vectorized === true, JSON.stringify(reembed));
    await Document.setVersionIdentity(docRowA.id, v2Identity);
    const rowAfter = await Document.get({ id: docRowA.id });
    check(
      "row advanced to v2 version, same docId",
      rowAfter.docId === docRowA.docId &&
        rowAfter.versionId === v2Identity.versionId
    );
    check(
      "v1 and v2 versionIds differ (no identity reuse)",
      rowAfter.versionId !== v1Identity.versionId
    );

    // --- Step 5: new retrieval only returns the new version ---------------
    const searchV2 = await vectorDb.performSimilaritySearch({
      namespace: slugA,
      input: MARKERS.v2.p1,
      LLMConnector,
      similarityThreshold: 0.2,
      topN: 4,
    });
    v2Sources = searchV2.sources;
    check(
      "new chat retrieval cites v2 identity only",
      v2Sources.length > 0 &&
        v2Sources.every(
          (s) =>
            s.versionId === v2Identity.versionId &&
            s.docId === docRowA.docId &&
            !s.text.includes(MARKERS.v1.p1) &&
            s.text.includes(MARKERS.v2.p1)
        ),
      JSON.stringify(
        v2Sources.map((s) => ({
          v: s.versionId,
          hasV1: s.text.includes(MARKERS.v1.p1),
        }))
      )
    );

    // --- Step 6: chat round 2; old chat must show superseded evidence -----
    const saved2 = await WorkspaceChats.new({
      workspaceId: workspaceA.id,
      prompt: `round 2: ${MARKERS.v2.p1}`,
      response: {
        text: "answer based on version two",
        sources: v2Sources,
        type: "chat",
        attachments: [],
        metrics: {},
      },
    });
    chat2 = saved2.chat;
    map = await Document.currentVersionMap(workspaceA.id);
    const history2 = convertToChatHistory([chat1, chat2], map);
    const assistantMessages = history2.filter((m) => m.role === "assistant");
    const oldMessage = assistantMessages[0];
    const newMessage = assistantMessages[1];
    check(
      "old chat citations are explicitly superseded, not disguised as new",
      oldMessage.sources.every((s) => s.versionStatus === "superseded") &&
        oldMessage.sources.every((s) => s.versionId === v1Identity.versionId)
    );
    check(
      "old chat still shows the original v1 evidence text",
      oldMessage.sources.some((s) => s.text.includes(MARKERS.v1.p1))
    );
    check(
      "new chat citations are current and carry v2 text",
      newMessage.sources.every(
        (s) =>
          s.versionStatus === "current" &&
          s.versionId === v2Identity.versionId &&
          s.text.includes(MARKERS.v2.p1)
      )
    );

    // --- Step 7: delete the document -> old citations marked deleted ------
    await Document.removeDocuments(workspaceA, [docpathA]);
    const mapAfterDelete = await Document.currentVersionMap(workspaceA.id);
    const historyAfterDelete = convertToChatHistory(
      [chat1, chat2],
      mapAfterDelete
    );
    const deletedAssistants = historyAfterDelete.filter(
      (m) => m.role === "assistant"
    );
    check(
      "every citation is marked deleted after document removal; text still viewable",
      deletedAssistants.every((m) =>
        m.sources.every(
          (s) =>
            s.versionStatus === "deleted" &&
            typeof s.text === "string" &&
            s.text.length > 0
        )
      )
    );
    const rowGone = await Document.get({ id: docRowA.id });
    check("document row removed", rowGone === null);
    docRowA = null; // teardown must not double-remove

    // --- Step 8: cross-workspace isolation --------------------------------
    writeDocFile(docpathA, "v1");
    const addB = await Document.addDocuments(workspaceB, [docpathA]);
    record(
      "embed into workspace B",
      addB.embedded.length === 1,
      JSON.stringify(addB)
    );
    const docRowB = await Document.get({
      workspaceId: workspaceB.id,
      docpath: docpathA,
    });
    const searchB = await vectorDb.performSimilaritySearch({
      namespace: slugB,
      input: MARKERS.v1.p1,
      LLMConnector,
      similarityThreshold: 0.2,
      topN: 4,
    });
    check(
      "workspace B chunks carry workspace B's own docId - never A's",
      searchB.sources.every((s) => s.docId === docRowB.docId) &&
        searchB.sources.every((s) => s.docId !== v1Identity.docId)
    );
    const foreignStatus = annotateSources(
      [
        {
          docId: docRowB.docId,
          versionId: docRowB.versionId,
          versionCreatedAt: new Date(docRowB.versionCreatedAt).toISOString(),
        },
      ],
      await Document.currentVersionMap(workspaceA.id)
    )[0].versionStatus;
    check(
      "foreign workspace citation resolves as deleted (no cross-workspace trust)",
      foreignStatus === "deleted"
    );

    results.ok = true;
    return {
      results,
      artifacts: {
        v1Sources,
        v2Sources,
        v1Identity,
        v2Identity,
        slugA,
        slugB,
        docpathA,
        chat1Id: chat1.id,
        chat2Id: chat2.id,
      },
    };
  } catch (error) {
    results.ok = false;
    results.error = error.message;
    return {
      results,
      artifacts: {
        v1Sources,
        v2Sources,
        v1Identity,
        v2Identity,
        slugA,
        slugB,
        docpathA,
      },
    };
  } finally {
    // Teardown through production models (best effort).
    try {
      if (docRowA) await Document.removeDocuments(workspaceA, [docpathA]);
      await Document.delete({ workspaceId: workspaceB?.id });
      await DocumentVectors.deleteForWorkspace(workspaceA?.id);
      await WorkspaceChats.delete({ workspaceId: workspaceA?.id });
      await Workspace.delete({ id: workspaceA?.id });
      await Workspace.delete({ id: workspaceB?.id });
      for (const s of [slugA, slugB])
        fs.rmSync(path.join(STORAGE_DIR, "lancedb", s), {
          recursive: true,
          force: true,
        });
      fs.rmSync(path.join(STORAGE_DIR, "documents", docpathA), {
        force: true,
      });
    } catch (e) {
      results.teardownError = e.message;
    } finally {
      await prisma.$disconnect();
    }
  }
}

module.exports = {
  runAcceptance,
  MARKERS,
  pageContent,
  STORAGE_DIR,
  SERVER_ROOT,
};
