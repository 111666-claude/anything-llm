process.env.NODE_ENV = "test";

const {
  PROTECTED_TOOLS,
  isProtectedTool,
} = require("../../../utils/agents/protectedTools");

describe("protectedTools", () => {
  it("classifies side-effecting email/calendar/filesystem tools as protected", () => {
    expect(isProtectedTool("gmail-send-email")).toBe(true);
    expect(isProtectedTool("outlook-send-email")).toBe(true);
    expect(isProtectedTool("gmail-reply-to-thread")).toBe(true);
    expect(isProtectedTool("gcal-create-event")).toBe(true);
    expect(isProtectedTool("filesystem-edit-file")).toBe(true);
  });

  it("leaves read-only tools unprotected so they keep auto-approval", () => {
    expect(isProtectedTool("web-browsing")).toBe(false);
    expect(isProtectedTool("web-scraping")).toBe(false);
    expect(isProtectedTool("rag-memory")).toBe(false);
    expect(isProtectedTool("document-summarizer")).toBe(false);
  });

  it("is null/empty safe", () => {
    expect(isProtectedTool(null)).toBe(false);
    expect(isProtectedTool(undefined)).toBe(false);
    expect(isProtectedTool("")).toBe(false);
  });

  it("the protected set is non-empty and holds unique names", () => {
    expect(PROTECTED_TOOLS.size).toBeGreaterThan(20);
    expect(PROTECTED_TOOLS.has("gmail-send-email")).toBe(true);
  });
});
