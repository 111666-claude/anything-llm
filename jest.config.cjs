/** @type {import('jest').Config} */
module.exports = {
  testPathIgnorePatterns: [
    "/node_modules/",
    // Shared test utilities, not test suites themselves.
    "/__tests__/helpers/",
  ],
};
