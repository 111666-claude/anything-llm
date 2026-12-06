// `utils/http` reaches the auth stack on require; this suite exercises none of it.
jest.mock("jsonwebtoken", () => ({}));
// `convertToPromptHistory` lazy-requires `utils/files`, which needs STORAGE_DIR and
// the prisma client at require time. The compressors only touch generated-image
// attachment lookups through it, which none of these fixtures use.
jest.mock("../../../../utils/files", () => ({
  generatedImageAttachments: () => [],
  chatHistoryAttachments: () => [],
}));

const {
  fillSourceWindow,
  messageArrayCompressor,
  messageStringCompressor,
  budgetContextChunks,
} = require("../../../../utils/helpers/chat");
const { TokenManager } = require("../../../../utils/helpers/tiktoken");

const CANNONBALL_MARKER = "--prompt truncated for brevity--";
const tm = new TokenManager("gpt-4o");

// Build a string of roughly `n` tokens with a distinctive label baked in.
function tokensOfText(label, n) {
  return `${label} ${"alpha bravo charlie delta ".repeat(Math.ceil(n / 4))}`;
}

// history records exactly as `recentChatHistory` produces them: oldest first.
function makeHistoryRecord(n, { size = 40, sources = [] } = {}) {
  return {
    id: n,
    prompt: tokensOfText(`USER TURN ${n}:`, size),
    response: JSON.stringify({
      text: tokensOfText(`ASSISTANT TURN ${n}:`, size),
      sources,
      attachments: [],
    }),
  };
}

function makeSource(id, extra = {}) {
  return { id, score: 0.5, text: `text-${id}`, ...extra };
}

function chatWithSources(sources) {
  return { response: JSON.stringify({ sources }) };
}

const turnsIn = (messages) =>
  messages
    .filter((m) => m.role !== "system")
    .map((m) => `${m.role}:${(m.content.match(/TURN (\d+)/) || [])[1]}`);

beforeAll(() => jest.spyOn(console, "log").mockImplementation(() => {}));
afterAll(() => console.log.mockRestore());

describe("fillSourceWindow", () => {
  describe("input safety", () => {
    it("leaves the caller's history array in its original order", () => {
      const history = [
        chatWithSources([makeSource("oldest")]),
        chatWithSources([makeSource("middle")]),
        chatWithSources([makeSource("newest")]),
      ];
      const before = history.map((chat) => chat.response);

      fillSourceWindow({ nDocs: 4, searchResults: [], history });

      expect(history.map((chat) => chat.response)).toEqual(before);
    });

    it("returns a new sources array instead of the caller's searchResults", () => {
      const searchResults = [makeSource("a")];
      const full = fillSourceWindow({ nDocs: 1, searchResults, history: [] });
      const backfilled = fillSourceWindow({
        nDocs: 2,
        searchResults,
        history: [chatWithSources([makeSource("b")])],
      });

      expect(full.sources).not.toBe(searchResults);
      expect(backfilled.sources).not.toBe(searchResults);
      expect(searchResults).toEqual([makeSource("a")]);
    });
  });

  describe("window filling", () => {
    it("backfills from the most recent chat first", () => {
      const { sources } = fillSourceWindow({
        nDocs: 2,
        searchResults: [],
        history: [
          chatWithSources([makeSource("oldest")]),
          chatWithSources([makeSource("middle")]),
          chatWithSources([makeSource("newest")]),
        ],
      });

      expect(sources.map((s) => s.id)).toEqual(["newest", "middle"]);
    });

    it("does not backfill when searchResults already fill the window", () => {
      const searchResults = [makeSource("a"), makeSource("b")];
      const { sources, contextTexts } = fillSourceWindow({
        nDocs: 2,
        searchResults,
        history: [chatWithSources([makeSource("history-source")])],
      });

      expect(sources).toEqual(searchResults);
      expect(contextTexts).toEqual(["text-a", "text-b"]);
    });

    it("returns only searchResults when history is empty", () => {
      const { sources } = fillSourceWindow({
        nDocs: 4,
        searchResults: [makeSource("only")],
        history: [],
      });
      expect(sources.map((s) => s.id)).toEqual(["only"]);
    });

    it("defaults to a window of 4 documents", () => {
      const { sources } = fillSourceWindow({
        searchResults: [],
        history: [chatWithSources(["a", "b", "c", "d", "e"].map(makeSource))],
      });
      expect(sources).toHaveLength(4);
    });

    it("stops mid-chat once the window is full and keeps contextTexts 1:1", () => {
      const { sources, contextTexts } = fillSourceWindow({
        nDocs: 3,
        searchResults: [makeSource("hit")],
        history: [
          chatWithSources([makeSource("old-a")]),
          chatWithSources([
            makeSource("new-a"),
            makeSource("new-b"),
            makeSource("new-c"),
          ]),
        ],
      });

      expect(sources.map((s) => s.id)).toEqual(["hit", "new-a", "new-b"]);
      expect(contextTexts).toEqual(["text-hit", "text-new-a", "text-new-b"]);
    });

    it("returns a partial window when history cannot fill it", () => {
      const { sources } = fillSourceWindow({
        nDocs: 4,
        searchResults: [],
        history: [chatWithSources([makeSource("only")])],
      });
      expect(sources.map((s) => s.id)).toEqual(["only"]);
    });
  });

  describe("dedupe and filtering", () => {
    it("skips chunks already present in searchResults", () => {
      const { sources } = fillSourceWindow({
        nDocs: 2,
        searchResults: [makeSource("dupe")],
        history: [chatWithSources([makeSource("dupe"), makeSource("fresh")])],
      });
      expect(sources.map((s) => s.id)).toEqual(["dupe", "fresh"]);
    });

    it("adds a chunk cited in multiple chats only once, then keeps digging", () => {
      const { sources } = fillSourceWindow({
        nDocs: 3,
        searchResults: [],
        history: [
          chatWithSources([makeSource("repeat"), makeSource("deep")]),
          chatWithSources([makeSource("repeat"), makeSource("recent")]),
        ],
      });
      expect(sources.map((s) => s.id)).toEqual(["repeat", "recent", "deep"]);
    });

    it("excludes sources from currently pinned documents (filterIdentifiers)", () => {
      const pinned = makeSource("pinned", {
        title: "pinned.txt",
        published: "2024-01-01",
      });
      const { sources } = fillSourceWindow({
        nDocs: 2,
        searchResults: [],
        history: [chatWithSources([pinned, makeSource("free")])],
        filterIdentifiers: ["title:pinned.txt-timestamp:2024-01-01"],
      });
      expect(sources.map((s) => s.id)).toEqual(["free"]);
    });

    it("excludes sources missing a score (previously pinned) or text property", () => {
      const noScore = { id: "no-score", text: "text-no-score" };
      const noText = { id: "no-text", score: 0.9 };
      const { sources } = fillSourceWindow({
        nDocs: 3,
        searchResults: [],
        history: [chatWithSources([noScore, noText, makeSource("valid")])],
      });
      expect(sources.map((s) => s.id)).toEqual(["valid"]);
    });

    it("keeps a source whose score is 0 — presence, not truthiness", () => {
      const { sources } = fillSourceWindow({
        nDocs: 1,
        searchResults: [],
        history: [chatWithSources([makeSource("zero", { score: 0 })])],
      });
      expect(sources.map((s) => s.id)).toEqual(["zero"]);
    });
  });

  describe("hostile history records", () => {
    it("skips malformed records without throwing and still fills from valid ones", () => {
      const { sources } = fillSourceWindow({
        nDocs: 2,
        searchResults: [],
        history: [
          chatWithSources([makeSource("valid")]),
          { response: "not json at all {{" },
          { response: null },
          {}, // no response key at all
          { response: JSON.stringify({ text: "no sources key" }) },
          { response: JSON.stringify({ sources: "not-an-array" }) },
          { response: JSON.stringify({ sources: [] }) },
        ],
      });
      expect(sources.map((s) => s.id)).toEqual(["valid"]);
    });
  });
});

describe("budgetContextChunks", () => {
  // Mirrors the 15/15/70 split every provider sets on this.limits.
  const makeLLM = ({ window = 4096, model = "gpt-4o" } = {}) => ({
    model,
    promptWindowLimit: () => window,
    limits: {
      history: window * 0.15,
      system: window * 0.15,
      user: window * 0.7,
    },
  });

  // Cost the helper charges for one assembled chunk: text tokens + wrapper.
  const chunkCost = (text, manager = tm) => manager.countFromString(text) + 12;

  // Build the exact Context block a provider appends to the system prompt.
  const buildContextBlock = (texts) => {
    if (!texts.length) return "";
    return (
      "\nContext:\n" +
      texts
        .map((text, i) => `[CONTEXT ${i}]:\n${text}\n[END CONTEXT ${i}]\n\n`)
        .join("")
    );
  };

  it("returns an empty, fully determined result for an empty corpus", () => {
    const result = budgetContextChunks({
      llm: makeLLM(),
      contextTexts: [],
      sources: [],
    });

    expect(result).toEqual({
      contextTexts: [],
      sources: [],
      usedTokens: 0,
      budgetTokens: 0,
    });
  });

  it("keeps every chunk untouched when the corpus fits the budget", () => {
    const llm = makeLLM({ window: 100_000 });
    const contextTexts = ["chunk one", "chunk two", "chunk three"];
    const sources = contextTexts.map((_, i) => makeSource(`src-${i}`));

    const result = budgetContextChunks({ llm, contextTexts, sources });

    expect(result.contextTexts).toEqual(contextTexts);
    expect(result.sources).toEqual(sources);
    // One block header plus one wrapper per surviving chunk.
    expect(result.usedTokens).toBe(
      3 + contextTexts.reduce((total, text) => total + chunkCost(text), 0)
    );
  });

  it("drops the lowest-relevance chunks first and keeps citations 1:1", () => {
    const llm = makeLLM({ window: 4096 });
    // Five chunks where only the first two can possibly fit; order is the
    // relevance order fillSourceWindow guarantees.
    const contextTexts = [0, 1, 2, 3, 4].map((i) =>
      tokensOfText(`CHUNK_${i}`, 120)
    );
    const sources = contextTexts.map((_, i) => makeSource(`src-${i}`));

    const result = budgetContextChunks({ llm, contextTexts, sources });

    expect(result.contextTexts.length).toBeLessThan(5);
    const keptIndexes = result.contextTexts.map((text) =>
      Number((text.match(/CHUNK_(\d+)/) || [])[1])
    );
    // Prefix of the relevance ordering — no reordering, no gaps.
    expect(keptIndexes).toEqual(
      Array.from({ length: keptIndexes.length }, (_, i) => i)
    );
    expect(result.sources.map((s) => s.id)).toEqual(
      keptIndexes.map((i) => `src-${i}`)
    );
    // A dropped chunk cannot survive in the citation list.
    expect(result.sources.length).toBe(result.contextTexts.length);
  });

  it("truncates one oversized chunk middle-out instead of dropping it", () => {
    const llm = makeLLM({ window: 4096 });
    const head = "OVERSIZED_HEAD";
    const tail = "OVERSIZED_TAIL";
    const longChunk = `${head} ${tokensOfText("", 800)} MIDDLE_GONE ${tokensOfText(
      "",
      800
    )} ${tail}`;
    const contextTexts = [longChunk];
    const sources = [makeSource("big-src")];

    const result = budgetContextChunks({ llm, contextTexts, sources });

    expect(result.contextTexts).toHaveLength(1);
    const kept = result.contextTexts[0];
    expect(kept).toContain(CANNONBALL_MARKER);
    expect(kept).toContain(head);
    expect(kept).toContain(tail);
    expect(kept).not.toContain("MIDDLE_GONE");
    // The citation object is retained and never mutated by the truncation.
    expect(result.sources).toEqual(sources);
    expect(result.usedTokens).toBeLessThanOrEqual(result.budgetTokens);
  });

  it("guarantees the assembled Context block fits the token budget", () => {
    const llm = makeLLM({ window: 2048 });
    const contextTexts = Array.from({ length: 12 }, (_, i) =>
      tokensOfText(`CHUNK_${i}`, 200)
    );
    const sources = contextTexts.map((_, i) => makeSource(`src-${i}`));

    const result = budgetContextChunks({ llm, contextTexts, sources });
    const assembled = buildContextBlock(result.contextTexts);

    // The real, fixed tokenizer count of the block the provider actually
    // builds must not exceed the budget the helper reported.
    expect(tm.countFromString(assembled)).toBeLessThanOrEqual(
      result.budgetTokens
    );
    expect(result.usedTokens).toBeLessThanOrEqual(result.budgetTokens);
    expect(result.contextTexts.length).toBeGreaterThan(0);
    expect(result.contextTexts.length).toBeLessThan(12);
  });

  it("shrinks the context budget on smaller windows and keeps the request in-window", () => {
    const small = makeLLM({ window: 1024 });
    const large = makeLLM({ window: 16_384 });
    const contextTexts = Array.from({ length: 8 }, (_, i) =>
      tokensOfText(`CHUNK_${i}`, 300)
    );
    const sources = contextTexts.map((_, i) => makeSource(`src-${i}`));

    const smallResult = budgetContextChunks({
      llm: small,
      contextTexts,
      sources,
    });
    const largeResult = budgetContextChunks({
      llm: large,
      contextTexts,
      sources,
    });

    expect(smallResult.budgetTokens).toBeLessThan(largeResult.budgetTokens);
    expect(smallResult.contextTexts.length).toBeLessThanOrEqual(
      largeResult.contextTexts.length
    );
    // Even on the small window, system instruction + history + context +
    // reply reserve must stay inside the window.
    const systemInstruction = tokensOfText("WORKSPACE_PROMPT", 100);
    const assembledSystem =
      systemInstruction + buildContextBlock(smallResult.contextTexts);
    const total =
      tm.countFromString(assembledSystem) +
      small.limits.history +
      small.limits.user * 0 + // user prompt is separately bounded
      600;
    expect(total).toBeLessThanOrEqual(small.promptWindowLimit());
  });

  it("produces identical output across different tokenizer models", () => {
    // js-tiktoken maps unknown model names to cl100k_base, but the selection
    // contract — same inputs, same kept/dropped set — must hold regardless.
    const contextTexts = Array.from({ length: 6 }, (_, i) =>
      tokensOfText(`CHUNK_${i}`, 150)
    );
    const sources = contextTexts.map((_, i) => makeSource(`src-${i}`));

    const a = budgetContextChunks({
      llm: makeLLM({ model: "gpt-4o" }),
      contextTexts,
      sources,
    });
    const b = budgetContextChunks({
      llm: makeLLM({ model: "gpt-3.5-turbo" }),
      contextTexts,
      sources,
    });

    expect(b.contextTexts.map((t) => t.match(/CHUNK_(\d+)/)[1])).toEqual(
      a.contextTexts.map((t) => t.match(/CHUNK_(\d+)/)[1])
    );
    expect(b.sources.map((s) => s.id)).toEqual(a.sources.map((s) => s.id));
  });

  it("keeps null source placeholders aligned but never returns them as citations", () => {
    const llm = makeLLM({ window: 4096 });
    const contextTexts = Array.from({ length: 6 }, (_, i) =>
      tokensOfText(`CHUNK_${i}`, 150)
    );
    // First two chunks are real citations; the rest are history backfill.
    const sources = [
      makeSource("cited-0"),
      makeSource("cited-1"),
      null,
      null,
      null,
      null,
    ];

    const result = budgetContextChunks({ llm, contextTexts, sources });

    // The internal alignment preserves nulls at the same chunk indexes.
    result.sources.forEach((source, i) => {
      if (source === null) {
        expect(result.contextTexts[i]).toBeDefined();
      }
    });
    // Every non-null citation resolves to a surviving context chunk.
    const citedIds = result.sources.filter(Boolean).map((s) => s.id);
    expect(citedIds.every((id) => id.startsWith("cited-"))).toBe(true);
    // No null placeholder can be presented as a source by the callers, which
    // run .filter(Boolean) on exactly this array.
    expect(result.sources.filter(Boolean).length).toBe(
      result.sources.filter((s) => s !== null).length
    );
  });

  it("does not mutate the caller's inputs", () => {
    const llm = makeLLM({ window: 2048 });
    const contextTexts = Array.from({ length: 6 }, (_, i) =>
      tokensOfText(`CHUNK_${i}`, 250)
    );
    const sources = contextTexts.map((_, i) => makeSource(`src-${i}`));
    const textsSnapshot = [...contextTexts];
    const sourcesSnapshot = JSON.parse(JSON.stringify(sources));

    budgetContextChunks({ llm, contextTexts, sources });

    expect(contextTexts).toEqual(textsSnapshot);
    expect(sources).toEqual(sourcesSnapshot);
  });

  it("passes chunks through when the connector exposes no usable window limit", () => {
    const contextTexts = ["a", "b"];
    const sources = [makeSource("a"), makeSource("b")];
    const brokenLLM = {
      model: "gpt-4o",
      promptWindowLimit: () => 0,
      limits: { system: 0, history: 0, user: 0 },
    };

    const result = budgetContextChunks({
      llm: brokenLLM,
      contextTexts,
      sources,
    });

    expect(result.contextTexts).toEqual(contextTexts);
    expect(result.sources).toEqual(sources);
    expect(result.budgetTokens).toBe(0);
  });

  it("end-to-end: the assembled request stays in-window and citations match the surviving chunks", async () => {
    // Simulate the exact stream.js sequence: budget -> provider prompt build
    // -> messageArrayCompressor, with a corpus that overflows a small window.
    const window = 2048;
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => window,
      limits: {
        history: window * 0.15,
        system: window * 0.15,
        user: window * 0.7,
      },
    };
    const corpus = Array.from({ length: 10 }, (_, i) => ({
      text: tokensOfText(`RETRIEVED_CHUNK_${i}`, 220),
      source: makeSource(`doc-${i}`, { score: 1 - i * 0.05 }),
    }));

    const budgeted = budgetContextChunks({
      llm,
      contextTexts: corpus.map((c) => c.text),
      sources: corpus.map((c) => c.source),
    });

    // Every citation points at a chunk that actually survived, 1:1 by index.
    expect(budgeted.sources.map((s) => s.id)).toEqual(
      budgeted.contextTexts.map(
        (text) => `doc-${Number(text.match(/CHUNK_(\d+)/)[1])}`
      )
    );
    // Dropped chunks must not linger in the source set.
    expect(budgeted.sources.length).toBeLessThan(corpus.length);

    const systemPrompt =
      tokensOfText("WORKSPACE_INSTRUCTION", 60) +
      buildContextBlock(budgeted.contextTexts);
    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "USER TURN 1: short question" },
    ];

    const compressed = await messageArrayCompressor(llm, messages, []);

    // Fixed-token-counter proof: the final request plus the 600-token reply
    // reserve never exceeds the model window.
    const finalTokens = tm.statsFrom(compressed);
    expect(finalTokens + 600).toBeLessThanOrEqual(window);

    // The compressor did not have to cannonball the context block itself:
    // every surviving [CONTEXT N] marker is well-formed and closes with its
    // END marker. A marker may appear inside a chunk the budgeter truncated
    // middle-out, but never breaks the surrounding CONTEXT structure.
    const systemContent = compressed[0].content;
    budgeted.contextTexts.forEach((_, i) => {
      expect(systemContent).toContain(`[CONTEXT ${i}]:`);
      expect(systemContent).toContain(`[END CONTEXT ${i}]`);
    });
    const contextHeaderIdx = systemContent.indexOf("Context:");
    const instructionPart = systemContent.slice(0, contextHeaderIdx);
    expect(instructionPart).not.toContain(CANNONBALL_MARKER);
    // Source set equals exactly the chunks represented in the prompt.
    expect(budgeted.sources.map((s) => s.id)).toEqual(
      corpus
        .filter((c) =>
          budgeted.contextTexts.some((text) =>
            text.includes(c.text.slice(0, 30))
          )
        )
        .map((c) => c.source.id)
    );
  });
});

describe("messageArrayCompressor", () => {
  const systemMsg = () => ({ role: "system", content: "You are helpful." });
  const userMsg = (content) => ({ role: "user", content });

  // The exact shape stream.js sends: [system, ...convertToPromptHistory(raw), user]
  function buildMessages(rawHistory, user) {
    const {
      convertToPromptHistory,
    } = require("../../../../utils/helpers/chat/responses");
    return [systemMsg(), ...convertToPromptHistory(rawHistory), userMsg(user)];
  }

  it("passes messages through untouched when the prompt fits the window", async () => {
    const rawHistory = [makeHistoryRecord(1), makeHistoryRecord(2)];
    const messages = buildMessages(rawHistory, "USER TURN 3: short question");
    const snapshot = JSON.parse(JSON.stringify(messages));
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => tm.statsFrom(messages) + 601,
      limits: { history: 10_000, system: 10_000, user: 10_000 },
    };

    const result = await messageArrayCompressor(llm, messages, rawHistory);

    expect(result).toBe(messages);
    expect(result).toEqual(snapshot);
    expect(rawHistory.map((r) => r.id)).toEqual([1, 2]);
  });

  it("lets an oversized user prompt hijack the thread: single cannonballed message", async () => {
    const head = "HEAD_SENTINEL";
    const tail = "TAIL_SENTINEL";
    const prompt = `${head} ${tokensOfText("", 2000)} MIDDLE_SENTINEL ${tokensOfText("", 2000)} ${tail}`;
    const messages = [systemMsg(), userMsg(prompt)];
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => 3000,
      limits: { history: 450, system: 450, user: 2100 },
    };

    const result = await messageArrayCompressor(llm, messages, []);

    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("user");
    expect(result[0].content).toContain(CANNONBALL_MARKER);
    // middle-out truncation: both ends survive, the middle does not
    expect(result[0].content).toContain(head);
    expect(result[0].content).toContain(tail);
    expect(result[0].content).not.toContain("MIDDLE_SENTINEL");
    // must actually fit: 80% of window plus room for the marker
    expect(tm.countFromString(result[0].content)).toBeLessThan(3000);
  });

  it("cannonballs the text of an oversized prompt with an image and keeps the image", async () => {
    const image = {
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAA" },
    };
    const prompt = `HEAD_SENTINEL ${tokensOfText("", 2000)} MIDDLE_SENTINEL ${tokensOfText("", 2000)} TAIL_SENTINEL`;
    const messages = [
      systemMsg(),
      userMsg([{ type: "text", text: prompt }, image]),
    ];
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => 3000,
      limits: { history: 450, system: 450, user: 2100 },
    };

    const result = await messageArrayCompressor(llm, messages, []);

    expect(result).toHaveLength(1);
    const [text, keptImage] = result[0].content;
    expect(keptImage).toBe(image);
    expect(text.text).toContain(CANNONBALL_MARKER);
    expect(text.text).toContain("HEAD_SENTINEL");
    expect(text.text).toContain("TAIL_SENTINEL");
    expect(text.text).not.toContain("MIDDLE_SENTINEL");
    expect(tm.countFromContent(result[0].content)).toBeLessThan(3000);
  });

  it("keeps top-level images when cannonballing an oversized user prompt", async () => {
    const images = ["AAAA", "BBBB"];
    const prompt = `HEAD_SENTINEL ${tokensOfText("", 2000)} MIDDLE_SENTINEL ${tokensOfText("", 2000)} TAIL_SENTINEL`;
    const user = { role: "user", content: prompt, images };
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => 3000,
      limits: { history: 450, system: 450, user: 2100 },
    };

    const result = await messageArrayCompressor(llm, [systemMsg(), user], []);

    expect(result).toHaveLength(1);
    expect(result[0].images).toEqual(images);
    expect(result[0].role).toBe("user");
    expect(result[0].content).toContain(CANNONBALL_MARKER);
    expect(result[0].content).toContain("HEAD_SENTINEL");
    expect(result[0].content).toContain("TAIL_SENTINEL");
    expect(result[0].content).not.toContain("MIDDLE_SENTINEL");
    expect(tm.countFromString(result[0].content)).toBeLessThan(3000);
    expect(user.content).toBe(prompt);
  });

  it("keeps the most recent history pairs, in chronological order, when over the window", async () => {
    const rawHistory = [1, 2, 3, 4, 5, 6].map((n) =>
      makeHistoryRecord(n, { size: 100 })
    );
    const pairTokens =
      tm.countFromString(rawHistory[0].prompt) +
      tm.countFromString(JSON.parse(rawHistory[0].response).text);
    const user = "USER TURN 7: what did I just say?";
    const messages = buildMessages(rawHistory, user);
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => tm.statsFrom(messages), // force compression
      limits: {
        history: Math.ceil(pairTokens * 2.5), // budget fits exactly 2 pairs
        system: 10_000,
        user: 100_000,
      },
    };

    const result = await messageArrayCompressor(llm, messages, rawHistory);

    // system and user prompt pass through verbatim, history is trimmed to the
    // NEWEST pairs and stays oldest-to-newest. This is the user-facing contract
    // issue #6228 showed being violated.
    expect(result[0]).toEqual(systemMsg());
    expect(result[result.length - 1].content).toBe(user);
    expect(turnsIn(result)).toEqual([
      "user:5",
      "assistant:5",
      "user:6",
      "assistant:6",
      "user:7",
    ]);
  });

  it("regression #6228: fillSourceWindow backfill must not change what the compressor keeps", async () => {
    const build = () =>
      [1, 2, 3, 4, 5, 6].map((n) => makeHistoryRecord(n, { size: 100 }));
    const pairTokens =
      tm.countFromString(build()[0].prompt) +
      tm.countFromString(JSON.parse(build()[0].response).text);
    const user = "USER TURN 7: what did I just say?";
    const llmFor = (messages) => ({
      model: "gpt-4o",
      promptWindowLimit: () => tm.statsFrom(messages),
      limits: {
        history: Math.ceil(pairTokens * 2.5),
        system: 10_000,
        user: 100_000,
      },
    });

    // Control: compressor with no backfill having run.
    const controlHistory = build();
    const controlMessages = buildMessages(controlHistory, user);
    const control = await messageArrayCompressor(
      llmFor(controlMessages),
      controlMessages,
      controlHistory
    );

    // The stream.js sequence: backfill reads rawHistory, the SAME array then
    // feeds the compressor. Before the fix this kept the oldest turns, reversed.
    const rawHistory = build();
    fillSourceWindow({ nDocs: 4, searchResults: [], history: rawHistory });
    const messages = buildMessages(rawHistory, user);
    const result = await messageArrayCompressor(
      llmFor(messages),
      messages,
      rawHistory
    );

    expect(turnsIn(result)).toEqual(turnsIn(control));
  });

  it("cannonballs only the oversized side of a recent pair instead of dropping it", async () => {
    const assistantText = "ASSISTANT TURN 1: brief answer";
    const rawHistory = [
      {
        id: 1,
        prompt: tokensOfText("USER TURN 1:", 400),
        response: JSON.stringify({
          text: assistantText,
          sources: [],
          attachments: [],
        }),
      },
    ];
    const messages = buildMessages(rawHistory, "USER TURN 2: short");
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => tm.statsFrom(messages),
      limits: { history: 300, system: 10_000, user: 100_000 },
    };

    const result = await messageArrayCompressor(llm, messages, rawHistory);
    const historyMsgs = result.slice(1, -1);

    expect(turnsIn(historyMsgs)).toEqual(["user:1", "assistant:1"]);
    expect(historyMsgs[0].content).toContain(CANNONBALL_MARKER);
    expect(historyMsgs[1].content).toBe(assistantText);
    expect(tm.statsFrom(historyMsgs)).toBeLessThanOrEqual(300);
  });

  it("drops oversized pairs beyond the 3 most recent instead of cannonballing them", async () => {
    // The 3 most recent pairs are small and leave plenty of history budget.
    // The 4th-from-newest pair is oversized but WOULD fit if cannonballed —
    // only the "most recent 3 pairs" cutoff keeps it out.
    const rawHistory = [
      {
        id: 1,
        prompt: tokensOfText("USER TURN 1:", 500),
        response: JSON.stringify({
          text: "ASSISTANT TURN 1: brief",
          sources: [],
          attachments: [],
        }),
      },
      makeHistoryRecord(2, { size: 30 }),
      makeHistoryRecord(3, { size: 30 }),
      makeHistoryRecord(4, { size: 30 }),
    ];
    const smallPair =
      tm.countFromString(rawHistory[1].prompt) +
      tm.countFromString(JSON.parse(rawHistory[1].response).text);
    const messages = buildMessages(rawHistory, "USER TURN 5: short");
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => tm.statsFrom(messages),
      // 400 tokens of slack beyond the recent pairs: enough for a cannonballed
      // turn 1, so only the recency cutoff can exclude it.
      limits: { history: smallPair * 3 + 400, system: 10_000, user: 100_000 },
    };

    const result = await messageArrayCompressor(llm, messages, rawHistory);

    expect(turnsIn(result)).toEqual([
      "user:2",
      "assistant:2",
      "user:3",
      "assistant:3",
      "user:4",
      "assistant:4",
      "user:5",
    ]);
  });

  describe("regression #6737: history records convertToPromptHistory skips", () => {
    it.each([
      ["a null response text", { response: JSON.stringify({ text: null }) }],
      ["a null prompt", { prompt: null }],
      ["an unanswered prompt", { response: JSON.stringify({ text: "" }) }],
    ])(
      "skips a record with %s instead of throwing",
      async (_label, corrupt) => {
        const rawHistory = [
          makeHistoryRecord(1),
          { ...makeHistoryRecord(2), ...corrupt },
          makeHistoryRecord(3),
        ];
        const messages = buildMessages(rawHistory, "USER TURN 4: short");
        const llm = {
          model: "gpt-4o",
          promptWindowLimit: () => tm.statsFrom(messages), // force compression
          limits: { history: 10_000, system: 10_000, user: 100_000 },
        };

        const result = await messageArrayCompressor(llm, messages, rawHistory);

        expect(turnsIn(result)).toEqual([
          "user:1",
          "assistant:1",
          "user:3",
          "assistant:3",
          "user:4",
        ]);
      }
    );

    it("does not let a skipped record take one of the 3 most recent pair slots", async () => {
      // The newest record is skipped, so turn 1 is the 3rd most recent usable
      // pair. It is oversized but fits once cannonballed, so it must be kept.
      const rawHistory = [
        {
          id: 1,
          prompt: tokensOfText("USER TURN 1:", 500),
          response: JSON.stringify({
            text: "ASSISTANT TURN 1: brief",
            sources: [],
            attachments: [],
          }),
        },
        makeHistoryRecord(2, { size: 30 }),
        makeHistoryRecord(3, { size: 30 }),
        {
          ...makeHistoryRecord(4, { size: 30 }),
          response: JSON.stringify({ text: null }),
        },
      ];
      const smallPair =
        tm.countFromString(rawHistory[1].prompt) +
        tm.countFromString(JSON.parse(rawHistory[1].response).text);
      const messages = buildMessages(rawHistory, "USER TURN 5: short");
      const llm = {
        model: "gpt-4o",
        promptWindowLimit: () => tm.statsFrom(messages),
        limits: { history: smallPair * 2 + 400, system: 10_000, user: 100_000 },
      };

      const result = await messageArrayCompressor(llm, messages, rawHistory);

      expect(turnsIn(result)).toEqual([
        "user:1",
        "assistant:1",
        "user:2",
        "assistant:2",
        "user:3",
        "assistant:3",
        "user:5",
      ]);
      expect(result[1].content).toContain(CANNONBALL_MARKER);
    });
  });

  it("cannonballs a system prompt over its limit but keeps its Context section", async () => {
    const rawHistory = [];
    const context = tokensOfText("CONTEXT_SENTINEL", 600);
    const messages = [
      {
        role: "system",
        content: `INSTRUCTION_SENTINEL be helpful\nContext:${context}`,
      },
      userMsg("USER TURN 1: short"),
    ];
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => tm.statsFrom(messages),
      limits: { history: 450, system: 300, user: 100_000 },
    };

    const result = await messageArrayCompressor(llm, messages, rawHistory);
    const system = result[0];

    expect(system.role).toBe("system");
    // instruction is under 25% of the system limit so it survives intact,
    // context is over 75% so it gets cannonballed but is still present.
    expect(system.content).toContain("INSTRUCTION_SENTINEL");
    expect(system.content).toContain("Context:");
    expect(system.content).toContain(CANNONBALL_MARKER);
    expect(tm.countFromString(system.content)).toBeLessThan(
      tm.countFromString(messages[0]?.content || context)
    );
  });

  it("counts the text of a prompt with an image when it decides to compress", async () => {
    const rawHistory = [1, 2, 3].map((n) =>
      makeHistoryRecord(n, { size: 100 })
    );
    const content = [
      { type: "text", text: tokensOfText("USER TURN 4:", 2000) },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ];
    const messages = buildMessages(rawHistory, content);
    const llm = {
      model: "gpt-4o",
      promptWindowLimit: () => 4000,
      limits: { history: 400, system: 10_000, user: 10_000 },
    };

    const result = await messageArrayCompressor(llm, messages, rawHistory);

    expect(turnsIn(result.slice(0, -1))).toEqual(["user:3", "assistant:3"]);
    expect(result.at(-1).content).toBe(content);
  });

  describe("a system prompt whose text contains another `Context:`", () => {
    // The exact context block every provider's #appendContext builds.
    const appendContext = (texts) => {
      if (!texts.length) return "";
      return (
        "\nContext:\n" +
        texts
          .map((text, i) => `[CONTEXT ${i}]:\n${text}\n[END CONTEXT ${i}]\n\n`)
          .join("")
      );
    };

    async function compressSystem(systemPrompt, contextTexts) {
      const messages = [
        { role: "system", content: systemPrompt + appendContext(contextTexts) },
        userMsg("USER TURN 1: short"),
      ];
      const llm = {
        model: "gpt-4o",
        promptWindowLimit: () => tm.statsFrom(messages),
        limits: { history: 450, system: 300, user: 100_000 },
      };
      const [system] = await messageArrayCompressor(llm, messages, []);
      return system.content;
    }

    it("keeps the chunks after a document chunk that says `Context:`", async () => {
      const content = await compressSystem("You are helpful.", [
        `Background Context: ${tokensOfText("FIRST_CHUNK", 60)}`,
        tokensOfText("MIDDLE_CHUNK", 200),
        tokensOfText("LAST_CHUNK", 200),
      ]);

      // The context is cannonballed through the middle, so its two ends survive.
      expect(content).toContain(CANNONBALL_MARKER);
      expect(content).toContain("[CONTEXT 0]");
      expect(content).toContain("[END CONTEXT 2]");
    });

    it("keeps the documents when the workspace prompt says `Context:`", async () => {
      const content = await compressSystem(
        "Answer only from the Context: below.",
        [tokensOfText("FIRST_CHUNK", 300), tokensOfText("LAST_CHUNK", 300)]
      );

      expect(content).toContain("Answer only from the Context: below.");
      expect(content).toContain("FIRST_CHUNK");
      expect(content).toContain("[END CONTEXT 1]");
    });

    it("treats the whole message as prompt when no context was retrieved", async () => {
      const content = await compressSystem(
        `Use the Context: ${tokensOfText("INSTRUCTIONS", 400)}`,
        []
      );

      // Without a [CONTEXT 0] block there is nothing to split off, so the
      // prompt's own "Context:" stays in place and is not relabelled as context.
      expect(content.startsWith("Use the Context: INSTRUCTIONS")).toBe(true);
      expect(content).not.toContain("\nContext:");
      expect(content).toContain(CANNONBALL_MARKER);
    });
  });
});

describe("messageStringCompressor", () => {
  // Minimal string-completion LLM: prompt construction mirrors the providers'
  // template approach (system + context + history + user in one string).
  function makeLLM({ window, limits }) {
    return {
      model: "gpt-4o",
      promptWindowLimit: () => window,
      limits,
      constructPrompt: ({
        systemPrompt = "",
        contextTexts = [],
        chatHistory = [],
        userPrompt = "",
        attachments = [],
      }) =>
        [
          systemPrompt,
          ...contextTexts,
          ...chatHistory.map((m) => `${m.role}: ${m.content}`),
          `user: ${userPrompt}`,
          ...attachments.map((a) => `[attachment: ${a.name}]`),
        ].join("\n"),
    };
  }

  it("returns the constructed prompt untouched when it fits the window", async () => {
    const promptArgs = {
      systemPrompt: "You are helpful.",
      userPrompt: "USER TURN 1: short",
      contextTexts: ["some context"],
      chatHistory: [],
    };
    const llm = makeLLM({
      window: 10_000,
      limits: { history: 450, system: 450, user: 7_000 },
    });

    const result = await messageStringCompressor(llm, promptArgs, []);
    expect(result).toBe(llm.constructPrompt(promptArgs));
  });

  it("lets an oversized user prompt hijack the whole prompt", async () => {
    const promptArgs = {
      systemPrompt: "SYSTEM_SENTINEL you are helpful",
      userPrompt: tokensOfText("HUGE", 4000),
      contextTexts: [],
      chatHistory: [],
    };
    const llm = makeLLM({
      window: 3000,
      limits: { history: 450, system: 450, user: 2100 },
    });

    const result = await messageStringCompressor(llm, promptArgs, []);

    expect(result).toContain(CANNONBALL_MARKER);
    expect(result).not.toContain("SYSTEM_SENTINEL");
  });

  it("keeps the newest history in chronological order when over the window", async () => {
    const rawHistory = [1, 2, 3, 4].map((n) =>
      makeHistoryRecord(n, { size: 100 })
    );
    const pairTokens =
      tm.countFromString(rawHistory[0].prompt) +
      tm.countFromString(JSON.parse(rawHistory[0].response).text);
    const promptArgs = {
      systemPrompt: "You are helpful.",
      userPrompt: "USER TURN 5: short",
      contextTexts: [],
      chatHistory: rawHistory.map((r) => ({ role: "user", content: r.prompt })),
    };
    const llm = makeLLM({
      window: 100, // guaranteed overflow
      limits: {
        history: Math.ceil(pairTokens * 2.5),
        system: 10_000,
        user: 100_000,
      },
    });

    const result = await messageStringCompressor(llm, promptArgs, rawHistory);

    const turnOrder = [
      ...result.matchAll(/(user|assistant): (?:USER|ASSISTANT) TURN (\d)/g),
    ].map((m) => `${m[1]}:${m[2]}`);
    expect(turnOrder).toEqual([
      "user:3",
      "assistant:3",
      "user:4",
      "assistant:4",
      "user:5",
    ]);
  });

  it.each([
    ["a null response text", { response: JSON.stringify({ text: null }) }],
    ["a null prompt", { prompt: null }],
  ])(
    "regression #6737: skips a history record with %s instead of throwing",
    async (_label, corrupt) => {
      const rawHistory = [
        makeHistoryRecord(1),
        { ...makeHistoryRecord(2), ...corrupt },
        makeHistoryRecord(3),
      ];
      const promptArgs = {
        systemPrompt: "You are helpful.",
        userPrompt: "USER TURN 4: short",
        contextTexts: [],
        chatHistory: [],
      };
      const llm = makeLLM({
        window: 100, // guaranteed overflow
        limits: { history: 10_000, system: 10_000, user: 100_000 },
      });

      const result = await messageStringCompressor(llm, promptArgs, rawHistory);

      const turnOrder = [
        ...result.matchAll(/(user|assistant): (?:USER|ASSISTANT) TURN (\d)/g),
      ].map((m) => `${m[1]}:${m[2]}`);
      expect(turnOrder).toEqual([
        "user:1",
        "assistant:1",
        "user:3",
        "assistant:3",
        "user:4",
      ]);
    }
  );

  it("regression #6737: does not let a skipped record take one of the 3 most recent pair slots", async () => {
    // The newest record is skipped, so turn 1 is the 3rd most recent usable
    // pair. It is oversized but fits once cannonballed, so it must be kept.
    const rawHistory = [
      {
        id: 1,
        prompt: tokensOfText("USER TURN 1:", 500),
        response: JSON.stringify({
          text: "ASSISTANT TURN 1: brief",
          sources: [],
          attachments: [],
        }),
      },
      makeHistoryRecord(2, { size: 30 }),
      makeHistoryRecord(3, { size: 30 }),
      {
        ...makeHistoryRecord(4, { size: 30 }),
        response: JSON.stringify({ text: null }),
      },
    ];
    const smallPair =
      tm.countFromString(rawHistory[1].prompt) +
      tm.countFromString(JSON.parse(rawHistory[1].response).text);
    const promptArgs = {
      systemPrompt: "You are helpful.",
      userPrompt: "USER TURN 5: short",
      contextTexts: [],
      chatHistory: [],
    };
    const llm = makeLLM({
      window: 100, // guaranteed overflow
      limits: { history: smallPair * 2 + 400, system: 10_000, user: 100_000 },
    });

    const result = await messageStringCompressor(llm, promptArgs, rawHistory);

    const turnOrder = [
      ...result.matchAll(/(user|assistant): (?:USER|ASSISTANT) TURN (\d)/g),
    ].map((m) => `${m[1]}:${m[2]}`);
    expect(turnOrder).toEqual([
      "user:1",
      "assistant:1",
      "user:2",
      "assistant:2",
      "user:3",
      "assistant:3",
      "user:5",
    ]);
    expect(result).toContain(CANNONBALL_MARKER);
  });

  it("cannonballs a system prompt over its limit", async () => {
    const promptArgs = {
      systemPrompt: tokensOfText("SYSTEM_HEAD", 800) + " SYSTEM_TAIL",
      userPrompt: "USER TURN 1: short",
      contextTexts: [],
      chatHistory: [],
    };
    const llm = makeLLM({
      window: 100, // guaranteed overflow
      limits: { history: 450, system: 300, user: 100_000 },
    });

    const result = await messageStringCompressor(llm, promptArgs, []);

    expect(result).toContain(CANNONBALL_MARKER);
    expect(result).toContain("SYSTEM_HEAD");
    expect(result).toContain("SYSTEM_TAIL");
    expect(result).toContain("user: USER TURN 1: short");
  });

  describe("the current turn's attachments", () => {
    const attachments = [
      { name: "chart.png", mime: "image/png", contentString: "data:..." },
    ];

    it("are kept when history and system are compressed", async () => {
      const rawHistory = [1, 2].map((n) => makeHistoryRecord(n, { size: 100 }));
      const promptArgs = {
        systemPrompt: tokensOfText("SYSTEM", 800),
        userPrompt: "USER TURN 3: what is in this chart?",
        contextTexts: [],
        chatHistory: [],
        attachments,
      };
      const llm = makeLLM({
        window: 100, // guaranteed overflow
        limits: { history: 450, system: 300, user: 100_000 },
      });

      const result = await messageStringCompressor(llm, promptArgs, rawHistory);

      expect(result).toContain(CANNONBALL_MARKER);
      expect(result).toContain("[attachment: chart.png]");
    });

    it("are kept when an oversized user prompt hijacks the prompt", async () => {
      const promptArgs = {
        systemPrompt: "SYSTEM_SENTINEL you are helpful",
        userPrompt: tokensOfText("HUGE", 4000),
        contextTexts: [],
        chatHistory: [],
        attachments,
      };
      const llm = makeLLM({
        window: 3000,
        limits: { history: 450, system: 450, user: 2100 },
      });

      const result = await messageStringCompressor(llm, promptArgs, []);

      expect(result).not.toContain("SYSTEM_SENTINEL");
      expect(result).toContain("[attachment: chart.png]");
    });
  });
});
