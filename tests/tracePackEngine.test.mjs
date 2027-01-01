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

test("groups Python frames and preserves chained exceptions and source indicators", () => {
  const trace = [
    "Traceback (most recent call last):",
    '  File "/venv/lib/python3.12/site-packages/django/core.py", line 10, in run',
    "    framework_call()",
    "    ^^^^^^^^^^^^^^^^",
    '  File "/app/src/orders.py", line 42, in process',
    "    calculate_tax(items)",
    "    ^^^^^^^^^^^^^^^^^^^^",
    "ValueError: bad order",
    "",
    "The above exception was the direct cause of the following exception:",
    "",
    "Traceback (most recent call last):",
    '  File "C:\\work\\src\\handler.py", line 8, in handle',
    "RuntimeError: failed",
    "During handling of the above exception, another exception occurred:",
  ].join("\n");
  const result = processStackTrace(trace, ["src/orders.py", "src/handler.py"]);
  assert.equal(result.squashedFramesCount, 1);
  assert.deepEqual(result.locations.map(({ normalizedPath, line }) => [normalizedPath, line]), [
    ["src/orders.py", 42], ["src/handler.py", 8],
  ]);
  assert.doesNotMatch(result.cleanedTrace, /framework_call|django\/core/);
  assert.match(result.cleanedTrace, /calculate_tax\(items\)\n    \^+/);
  assert.match(result.cleanedTrace, /ValueError: bad order/);
  assert.match(result.cleanedTrace, /The above exception was the direct cause/);
  assert.match(result.cleanedTrace, /During handling of the above exception/);
  assert.match(result.cleanedTrace, /RuntimeError: failed/);
});

test("squashes Python framework frames without a workspace and keeps application frames", () => {
  const trace = [
    "Traceback (most recent call last):",
    '  File "/usr/lib/python3.12/importlib/__init__.py", line 90, in load',
    "    import_module(name)",
    '  File "<frozen importlib._bootstrap>", line 12, in load',
    '  File "/usr/lib/python3/dist-packages/example/module.py", line 3, in call',
    '  File "/app/orders.py", line 42, in process',
    "    do_work()",
    "KeyError: missing",
  ].join("\n");
  const result = processStackTrace(trace);
  assert.equal(result.squashedFramesCount, 3);
  assert.doesNotMatch(result.cleanedTrace, /import_module|frozen importlib/);
  assert.match(result.cleanedTrace, /do_work\(\)/);
  assert.deepEqual(result.locations.map(({ line }) => line), [42]);
});

test("groups Go frames, preserving panic and goroutine boundaries", () => {
  const trace = [
    "panic: broken",
    "",
    "goroutine 1 [running]:",
    "runtime.panic({0x123, 0x456})",
    "\t/usr/local/go/src/runtime/panic.go:785 +0x132",
    "main.processOrder(0x1)",
    "\t/app/cmd/server/orders.go:42 +0x1a8",
    "goroutine 2 [running]:",
    "net/http.(*Server).Serve(0x1)",
    "\t/usr/local/go/src/net/http/server.go:50 +0x10",
    "created by main.main in goroutine 1",
    "\t/app/cmd/server/main.go:9 +0x20",
  ].join("\n");
  for (const projectFiles of [[], ["cmd/server/orders.go", "cmd/server/main.go"]]) {
    const result = processStackTrace(trace, projectFiles);
    assert.equal(result.squashedFramesCount, 2);
    assert.doesNotMatch(result.cleanedTrace, /runtime\.panic|net\/http\.\(\*Server\)/);
    assert.match(result.cleanedTrace, /panic: broken/);
    assert.match(result.cleanedTrace, /goroutine 1 \[running\]:/);
    assert.match(result.cleanedTrace, /goroutine 2 \[running\]:/);
    assert.match(result.cleanedTrace, /created by main\.main in goroutine 1/);
    assert.deepEqual(result.locations.map(({ line }) => line), [42, 9]);
  }
});

test("uses neighboring Python and Go frames without crossing trace boundaries", () => {
  const projectFiles = [
    "packages/auth/src/index.py", "packages/billing/src/index.py",
    "packages/billing/src/orders.py", "packages/auth/src/index.go",
    "packages/billing/src/index.go", "packages/billing/src/orders.go",
  ];
  const trace = [
    "Traceback (most recent call last):",
    '  File "src/index.py", line 1, in run',
    '  File "packages/billing/src/orders.py", line 2, in run',
    "ValueError: original",
    "The above exception was the direct cause of the following exception:",
    "Traceback (most recent call last):",
    '  File "src/index.py", line 3, in run',
    "RuntimeError: wrapped",
    "goroutine 1 [running]:",
    "main.index()",
    "\tsrc/index.go:4 +0x1",
    "main.orders()",
    "\tpackages/billing/src/orders.go:5 +0x1",
    "goroutine 2 [running]:",
    "main.index()",
    "\tsrc/index.go:6 +0x1",
  ].join("\n");
  const result = processStackTrace(trace, projectFiles);
  assert.deepEqual(result.locations.map(({ normalizedPath }) => normalizedPath), [
    projectFiles[1], projectFiles[2], projectFiles[0],
    projectFiles[4], projectFiles[5], projectFiles[3],
  ]);
});

test("recognizes relative Go runtime and testing frames without a workspace", () => {
  const result = processStackTrace([
    "goroutine 1 [running]:",
    "runtime.panic()",
    "\truntime/panic.go:7 +0x1",
    "testing.tRunner()",
    "\ttesting/testing.go:12 +0x1",
    "main.test()",
    "\tcmd/app/main.go:4 +0x1",
  ].join("\n"));
  assert.equal(result.squashedFramesCount, 2);
  assert.deepEqual(result.locations.map(({ rawPath }) => rawPath), ["cmd/app/main.go"]);
});

test("preserves .NET inner exception boundaries while squashing frames", () => {
  const result = processStackTrace([
    "System.Exception: outer",
    "   at System.Runtime.Execute()",
    " ---> System.InvalidOperationException: inner",
    "   at Project.Service.Run() in /app/src/Service.cs:line 42",
  ].join("\n"), ["src/Service.cs"]);
  assert.equal(result.squashedFramesCount, 1);
  assert.match(result.cleanedTrace, /---> System\.InvalidOperationException: inner/);
  assert.equal(result.locations[0].normalizedPath, "src/Service.cs");
});