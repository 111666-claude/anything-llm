/* eslint-env jest */
const {
  VERSION_FIELDS,
  hashContent,
  mintVersionIdentity,
  versionMetadata,
  identityOverrides,
  hasVersionIdentity,
  citationVersionStatus,
  annotateSources,
} = require("../../../utils/documentVersions");

describe("hashContent", () => {
  it("is deterministic for the same content", () => {
    expect(hashContent("hello world")).toBe(hashContent("hello world"));
  });

  it("differs when content changes", () => {
    expect(hashContent("version one")).not.toBe(hashContent("version two"));
  });

  it("coerces non-string input instead of throwing", () => {
    expect(hashContent(null)).toBe(hashContent(""));
    expect(hashContent(undefined)).toBe(hashContent(""));
  });
});

describe("mintVersionIdentity", () => {
  it("mints a complete identity bound to the given docId", () => {
    const identity = mintVersionIdentity("doc-1", "some content");
    expect(identity).toEqual({
      docId: "doc-1",
      versionId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      ),
      versionCreatedAt: expect.any(String),
      contentHash: hashContent("some content"),
    });
    expect(Number.isNaN(Date.parse(identity.versionCreatedAt))).toBe(false);
  });

  it("never reuses a versionId across mints", () => {
    const a = mintVersionIdentity("doc-1", "same");
    const b = mintVersionIdentity("doc-1", "same");
    expect(a.versionId).not.toBe(b.versionId);
    expect(a.contentHash).toBe(b.contentHash);
  });

  it("refuses to mint without a docId", () => {
    expect(() => mintVersionIdentity(null, "x")).toThrow();
  });
});

describe("versionMetadata", () => {
  it("returns only the version triple (never the content hash)", () => {
    const identity = mintVersionIdentity("doc-1", "x");
    const meta = versionMetadata(identity);
    expect(Object.keys(meta).sort()).toEqual([...VERSION_FIELDS].sort());
    expect(meta).not.toHaveProperty("contentHash");
  });

  it("drops empty/non-string fields and tolerates null", () => {
    expect(versionMetadata(null)).toEqual({});
    expect(versionMetadata({ docId: "d", versionId: "" })).toEqual({
      docId: "d",
    });
  });
});

describe("identityOverrides", () => {
  it("extracts the triple from a provider documentData payload", () => {
    const overrides = identityOverrides({
      pageContent: "x",
      docId: "doc-9",
      versionId: "v-9",
      versionCreatedAt: "t",
      title: "Doc",
    });
    expect(overrides).toEqual({
      docId: "doc-9",
      versionId: "v-9",
      versionCreatedAt: "t",
    });
  });

  it("returns an empty object for legacy payloads without identity", () => {
    expect(identityOverrides({ pageContent: "x", title: "Doc" })).toEqual({});
  });
});

describe("hasVersionIdentity", () => {
  it("requires the full triple", () => {
    expect(hasVersionIdentity(null)).toBe(false);
    expect(hasVersionIdentity({ docId: "d" })).toBe(false);
    expect(
      hasVersionIdentity({
        docId: "d",
        versionId: "v",
        versionCreatedAt: "t",
      })
    ).toBe(true);
  });
});

describe("citationVersionStatus", () => {
  const map = new Map([
    ["doc-1", { versionId: "v-current" }],
    ["doc-2", { versionId: "v-two-current" }],
  ]);

  it("reports current when the citation version matches the row's version", () => {
    expect(
      citationVersionStatus(
        { docId: "doc-1", versionId: "v-current", versionCreatedAt: "t" },
        map
      )
    ).toBe("current");
  });

  it("reports superseded when the document exists but moved to a new version", () => {
    expect(
      citationVersionStatus(
        { docId: "doc-1", versionId: "v-old", versionCreatedAt: "t0" },
        map
      )
    ).toBe("superseded");
  });

  it("reports deleted when the docId is no longer in the workspace map", () => {
    expect(
      citationVersionStatus(
        { docId: "doc-gone", versionId: "v", versionCreatedAt: "t" },
        map
      )
    ).toBe("deleted");
  });

  it("treats a foreign workspace's docId as deleted (map is workspace-scoped)", () => {
    expect(
      citationVersionStatus(
        { docId: "doc-other-workspace", versionId: "v", versionCreatedAt: "t" },
        map
      )
    ).toBe("deleted");
  });

  it("reports legacy for citations without a version triple", () => {
    expect(citationVersionStatus({ id: "chunk", text: "old" }, map)).toBe(
      "legacy"
    );
  });
});

describe("annotateSources", () => {
  it("annotates a mixed set of citations and never touches non-objects", () => {
    const map = new Map([["doc-1", { versionId: "v2" }]]);
    const sources = [
      { docId: "doc-1", versionId: "v1", versionCreatedAt: "t0" },
      { docId: "doc-1", versionId: "v2", versionCreatedAt: "t1" },
      { docId: "doc-x", versionId: "vx", versionCreatedAt: "t" },
      { id: "legacy-chunk", text: "snapshot" },
      null,
    ];
    annotateSources(sources, map);
    expect(sources[0].versionStatus).toBe("superseded");
    expect(sources[1].versionStatus).toBe("current");
    expect(sources[2].versionStatus).toBe("deleted");
    expect(sources[3].versionStatus).toBe("legacy");
    expect(sources[4]).toBeNull();
  });

  it("returns the input untouched when it is not an array", () => {
    expect(annotateSources(null, new Map())).toBeNull();
  });
});
