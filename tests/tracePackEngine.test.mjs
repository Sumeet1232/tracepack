import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/tracePackEngine.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
}).outputText;
const { findLongestSuffixCandidates, matchProjectFile, processStackTrace, resolveTraceFramesWithContext } =
  await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

const files = [
  "packages/auth/src/index.ts",
  "packages/billing/src/index.ts",
  "packages/billing/src/invoices/create.ts",
  "packages/auth/src/login.ts",
];

test("collects longest complete suffixes and preserves path normalization", () => {
  assert.deepEqual(findLongestSuffixCandidates("src/index.ts", files), files.slice(0, 2));
  assert.deepEqual(findLongestSuffixCandidates("C:\\work\\packages\\billing\\src\\index.js", files), [files[1]]);
  assert.deepEqual(findLongestSuffixCandidates("other/index.ts", files), []);
  assert.equal(matchProjectFile("src/index.ts", files), files[0]);
});

test("uses unambiguous anchors before and after a tied frame", () => {
  assert.deepEqual(resolveTraceFramesWithContext(["src/index.ts", files[2]], files), [files[1], files[2]]);
  assert.deepEqual(resolveTraceFramesWithContext([files[2], "src/index.ts"], files), [files[2], files[1]]);
});

test("weights nearby anchors and ignores anchors beyond three frames", () => {
  assert.deepEqual(
    resolveTraceFramesWithContext([files[3], null, "src/index.ts", files[2]], files),
    [files[3], null, files[1], files[2]]
  );
  assert.deepEqual(
    resolveTraceFramesWithContext(["src/index.ts", null, null, null, files[2]], files),
    [files[0], null, null, null, files[2]]
  );
});

test("falls back to the first match without using guesses as anchors", () => {
  assert.deepEqual(resolveTraceFramesWithContext(["src/index.ts", "src/index.ts"], files), [files[0], files[0]]);
  assert.deepEqual(
    resolveTraceFramesWithContext(["src/index.ts", "src/index.ts", null, null, files[2]], files),
    [files[0], files[1], null, null, files[2]]
  );
  assert.deepEqual(resolveTraceFramesWithContext(["unknown.ts", null], files), [null, null]);
});

test("uses the resolved path for retained frames and squashes external frames", () => {
  const trace = [
    "Error: failure",
    "    at handler (src/index.ts:42:10)",
    "    at external (/other/file.ts:1:1)",
    "    at create (packages/billing/src/invoices/create.ts:10:2)",
  ].join("\n");
  const result = processStackTrace(trace, files);
  assert.deepEqual(result.locations.map((location) => location.normalizedPath), [files[1], files[2]]);
  assert.equal(result.squashedFramesCount, 1);
  assert.match(result.cleanedTrace, /1 external\/framework frames squashed/);
});

test("retains fallback behavior without project files", () => {
  const result = processStackTrace("Error: failure\n    at handler (src/index.ts:42:10)");
  assert.equal(result.locations[0].normalizedPath, "src/index.ts");
  assert.equal(result.squashedFramesCount, 0);
});