"use client";

import React, { useState, useMemo, useRef } from "react";
import { encode } from "gpt-tokenizer";
import {
  FolderUp,
  ShieldCheck,
  Copy,
  Check,
  AlertTriangle,
  Sparkles,
  FileCode2,
  Scissors,
  EyeOff,
  Layers,
  Terminal,
  FolderTree,
  Wand2,
} from "lucide-react";
import {
  isFileAllowed,
  processStackTrace,
  sliceFileContent,
  buildPackedPrompt,
  PackedFile,
} from "@/lib/tracePackEngine";

interface LoadedFile {
  path: string;
  content: string;
  selected: boolean;
  matchedLines: number[];
  fullFileMode: boolean;
}

const PROMPT_PRESETS = [
  {
    id: "debug",
    label: "Debug Root Cause",
    instruction:
      "Debug the following error using the squashed stack trace and relevant application source slices below. Identify the exact root cause (paying close attention to any inner exceptions) and explain why it happened.",
  },
  {
    id: "diff",
    label: "Minimal Code Fix",
    instruction:
      "Analyze the squashed stack trace and source slices below. Provide ONLY a minimal, production-safe code fix for the affected file(s) without rewriting unrelated logic.",
  },
  {
    id: "flow",
    label: "Trace Call Flow",
    instruction:
      "Walk through the execution flow leading up to the crash using the stack trace and code slices below. Point out missing null/edge-case guards and suggest defensive improvements.",
  },
];

const SAMPLE_TRACE = `System.InvalidOperationException: Sequence contains no matching element
   at System.Linq.ThrowHelper.ThrowNoMatchException()
   at System.Linq.Enumerable.First[TSource](IEnumerable\`1 source, Func\`2 predicate)
   at OrderService.ProcessCheckout(String orderId) in src/services/OrderService.cs:line 84
   at Microsoft.AspNetCore.Mvc.Infrastructure.ActionMethodExecutor.SyncObjectResultExecutor.Execute(ActionContext actionContext, IActionResultTypeMapper mapper, ObjectMethodExecutor executor, Object controller, Object[] arguments)
   at Microsoft.AspNetCore.Routing.EndpointMiddleware.<Invoke>g__AwaitRequestTask|6_0(Endpoint ep, Task executeTask, ILogger logger)
---> MongoDB.Driver.MongoConnectionException: An exception occurred while opening a connection to mongodb+srv://[REDACTED_CONNECTION_STRING]
   at PaymentGateway.ChargeAsync(Decimal amount) in src/services/PaymentGateway.cs:line 42`;

export default function TracePackWorkspace() {
  const [rawTrace, setRawTrace] = useState<string>("");
  const [files, setFiles] = useState<LoadedFile[]>([]);
  const [blockedSecretsCount, setBlockedSecretsCount] = useState<number>(0);
  const [gitignoredCount, setGitignoredCount] = useState<number>(0);
  const [format, setFormat] = useState<"xml" | "markdown">("xml");
  const [selectedPresetId, setSelectedPresetId] = useState<string>("debug");
  const [includeFolderTree, setIncludeFolderTree] = useState<boolean>(false);
  const [globalSliceMode, setGlobalSliceMode] = useState<"slice" | "full">("slice");
  const [copied, setCopied] = useState<boolean>(false);
  const [isLoadingFiles, setIsLoadingFiles] = useState<boolean>(false);

  const folderInputRef = useRef<HTMLInputElement>(null);

  const knownPaths = useMemo(() => files.map((f) => f.path), [files]);

  const traceResult = useMemo(() => {
    return processStackTrace(rawTrace, knownPaths);
  }, [rawTrace, knownPaths]);

  const syncedFiles = useMemo(() => {
    if (files.length === 0) return [];

    return files.map((file) => {
      const matched = traceResult.locations.filter((loc) => {
        const normFile = file.path.toLowerCase();
        const normLoc = loc.normalizedPath.toLowerCase();
        return (
          normFile === normLoc ||
          normFile.endsWith("/" + normLoc) ||
          normLoc.endsWith("/" + normFile)
        );
      });

      const matchedLines = Array.from(new Set(matched.map((m) => m.line)));
      return {
        ...file,
        matchedLines,
      };
    });
  }, [files, traceResult.locations]);

  const handleFolderUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;

    setIsLoadingFiles(true);
    let secretsBlocked = 0;
    let ignoredByRules = 0;
    const validFiles: LoadedFile[] = [];
    const gitignorePatterns: string[] = [];

    const binaryRegex =
      /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|mp4|mp3|pdf|zip|exe|dll|pdb)$/i;

    // PASS 1: Extract patterns from any .gitignore file in the uploaded folder
    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      if (file.name === ".gitignore") {
        try {
          const content = await file.text();
          const lines = content
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !l.startsWith("#"));
          gitignorePatterns.push(...lines);
        } catch {
          // Ignore unreadable .gitignore
        }
      }
    }

    // PASS 2: Filter & load safe source files
    const collectedPaths: string[] = [];
    const rawEntries: Array<{ path: string; file: File }> = [];

    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      const rawRelPath = file.webkitRelativePath || file.name;
      const parts = rawRelPath.split("/");
      const cleanPath = parts.length > 1 ? parts.slice(1).join("/") : rawRelPath;

      if (cleanPath === ".gitignore" || binaryRegex.test(cleanPath)) continue;

      const check = isFileAllowed(cleanPath, gitignorePatterns);
      if (!check.allowed) {
        if (check.reason === "secret") secretsBlocked++;
        else ignoredByRules++;
        continue;
      }

      if (file.size > 500_000) continue;

      collectedPaths.push(cleanPath);
      rawEntries.push({ path: cleanPath, file });
    }

    // Re-parse current trace using the newly discovered project file paths
    const freshTrace = processStackTrace(rawTrace, collectedPaths);

    for (const entry of rawEntries) {
      try {
        const text = await entry.file.text();
        const isMatched = freshTrace.locations.some((loc) => {
          const normFile = entry.path.toLowerCase();
          const normLoc = loc.normalizedPath.toLowerCase();
          return (
            normFile === normLoc ||
            normFile.endsWith("/" + normLoc) ||
            normLoc.endsWith("/" + normFile)
          );
        });

        validFiles.push({
          path: entry.path,
          content: text,
          selected: isMatched,
          matchedLines: [],
          fullFileMode: false,
        });
      } catch {
        // Skip unreadable files
      }
    }

    validFiles.sort(
      (a, b) => Number(b.selected) - Number(a.selected) || a.path.localeCompare(b.path)
    );

    setFiles(validFiles);
    setBlockedSecretsCount(secretsBlocked);
    setGitignoredCount(ignoredByRules);
    setIsLoadingFiles(false);
  };

  const handleTraceChange = (val: string) => {
    setRawTrace(val);
    const parsed = processStackTrace(val, knownPaths);
    if (files.length > 0 && parsed.locations.length > 0) {
      setFiles((prev) =>
        prev
          .map((f) => {
            const isMatched = parsed.locations.some((loc) => {
              const normFile = f.path.toLowerCase();
              const normLoc = loc.normalizedPath.toLowerCase();
              return (
                normFile === normLoc ||
                normFile.endsWith("/" + normLoc) ||
                normLoc.endsWith("/" + normFile)
              );
            });
            return isMatched ? { ...f, selected: true } : f;
          })
          .sort((a, b) => Number(b.selected) - Number(a.selected) || a.path.localeCompare(b.path))
      );
    }
  };

  const toggleFileSelect = (path: string) => {
    setFiles((prev) =>
      prev.map((f) => (f.path === path ? { ...f, selected: !f.selected } : f))
    );
  };

  const toggleSingleFileMode = (path: string) => {
    setFiles((prev) =>
      prev.map((f) => (f.path === path ? { ...f, fullFileMode: !f.fullFileMode } : f))
    );
  };

  const activePreset = useMemo(
    () => PROMPT_PRESETS.find((p) => p.id === selectedPresetId) || PROMPT_PRESETS[0],
    [selectedPresetId]
  );

  const { packedFiles, fileTokenStats, totalTokens, folderTreeString } = useMemo(() => {
    const selected = syncedFiles.filter((f) => f.selected);
    const stats: Record<string, number> = {};

    const packed: PackedFile[] = selected.map((f) => {
      const useFull = globalSliceMode === "full" || f.fullFileMode || f.matchedLines.length === 0;
      const { formattedContent, ranges } = sliceFileContent(
        f.content,
        f.matchedLines,
        useFull,
        40
      );
      stats[f.path] = encode(formattedContent).length;
      return {
        path: f.path,
        content: formattedContent,
        lineRanges: ranges,
        isFullFile: useFull,
      };
    });

    const treeStr = includeFolderTree
      ? syncedFiles
          .map((f) => f.path)
          .slice(0, 150)
          .join("\n")
      : undefined;

    const finalPrompt = buildPackedPrompt({
      cleanedTrace: traceResult.cleanedTrace,
      files: packed,
      format,
      folderTreeMap: treeStr,
      instruction: activePreset.instruction,
    });

    const total = finalPrompt.trim() ? encode(finalPrompt).length : 0;

    return {
      packedFiles: packed,
      fileTokenStats: stats,
      totalTokens: total,
      folderTreeString: treeStr,
    };
  }, [
    syncedFiles,
    globalSliceMode,
    includeFolderTree,
    traceResult.cleanedTrace,
    format,
    activePreset,
  ]);

  const finalOutput = useMemo(() => {
    return buildPackedPrompt({
      cleanedTrace: traceResult.cleanedTrace,
      files: packedFiles,
      format,
      folderTreeMap: folderTreeString,
      instruction: activePreset.instruction,
    });
  }, [traceResult.cleanedTrace, packedFiles, format, folderTreeString, activePreset]);

  const handleCopy = async () => {
    if (!finalOutput.trim()) return;

    await navigator.clipboard.writeText(finalOutput);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      <header className="border-b border-zinc-800/80 bg-zinc-900/50 px-6 py-3.5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
            <Scissors className="h-4 w-4" />
          </div>
          <h1 className="font-bold text-base tracking-tight flex items-center gap-2">
            TracePack
            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300 border border-zinc-700">
              Trace-to-Context Debugger
            </span>
          </h1>
        </div>

        <div className="flex items-center gap-3 text-xs text-emerald-400 bg-emerald-950/40 border border-emerald-800/50 px-3 py-1.5 rounded-full">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          <span>100% Local Browser Execution - Code &amp; Logs Never Leave Your Device</span>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-zinc-800/80">
        <section className="lg:col-span-4 p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <label className="text-sm font-semibold flex items-center gap-2 text-zinc-200">
              <Terminal className="h-4 w-4 text-emerald-400" />
              1. Paste Messy Stack Trace
            </label>
            <button
              type="button"
              onClick={() => handleTraceChange(SAMPLE_TRACE)}
              className="text-xs text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Load Sample Trace
            </button>
          </div>

          <textarea
            value={rawTrace}
            onChange={(event) => handleTraceChange(event.target.value)}
            placeholder={"Paste raw Next.js, Node, or .NET stack trace here...\n\nFramework frames auto-squash\n.NET InnerExceptions preserved\nBearer tokens & DB strings auto-redacted"}
            className="w-full h-56 lg:h-64 rounded-lg bg-zinc-900 border border-zinc-800 p-3 text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/60 resize-none"
          />

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2">
              <div className="text-[11px] text-zinc-500">Frames Squashed</div>
              <div className="mt-1 text-sm font-semibold text-zinc-200">
                {traceResult.squashedFramesCount} frames
              </div>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2">
              <div className="text-[11px] text-zinc-500">Secrets Redacted</div>
              <div className="mt-1 text-sm font-semibold text-zinc-200">
                {traceResult.redactedCount} scrubbed
              </div>
            </div>
          </div>

          {traceResult.locations.length > 0 && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              <div className="mb-2 text-xs font-semibold text-zinc-300">
                Detected User Code Frames ({traceResult.locations.length})
              </div>
              <div className="space-y-1">
                {traceResult.locations.map((location, index) => (
                  <div
                    key={`${location.normalizedPath}-${location.line}-${index}`}
                    className="text-[11px] font-mono text-emerald-400"
                  >
                    {location.normalizedPath}:{location.line}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="lg:col-span-4 p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <label className="text-sm font-semibold flex items-center gap-2 text-zinc-200">
              <FolderTree className="h-4 w-4 text-emerald-400" />
              2. Project Folder &amp; Slice Controls
            </label>
            <div className="flex gap-2">
              {gitignoredCount > 0 && (
                <span className="text-[11px] text-zinc-400">{gitignoredCount} gitignored</span>
              )}
              {blockedSecretsCount > 0 && (
                <span className="flex items-center gap-1 text-[11px] text-amber-400">
                  <EyeOff className="h-3 w-3" />
                  {blockedSecretsCount} .env/key blocked
                </span>
              )}
            </div>
          </div>

          <input
            ref={folderInputRef}
            type="file"
            multiple
            {...({ webkitdirectory: "", directory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
            onChange={handleFolderUpload}
            className="hidden"
          />

          <button
            type="button"
            onClick={() => folderInputRef.current?.click()}
            className="w-full py-5 px-4 rounded-xl border-2 border-dashed border-zinc-700 hover:border-emerald-500/60 bg-zinc-900/40 hover:bg-zinc-900/80 transition flex flex-col items-center justify-center gap-1.5 cursor-pointer"
          >
            <FolderUp className="h-5 w-5 text-zinc-400" />
            <span className="text-xs font-medium text-zinc-300">
              {isLoadingFiles
                ? "Scanning folder locally..."
                : files.length > 0
                  ? `Loaded ${files.length} safe source files (Click to change)`
                  : "Select Local Project Folder"}
            </span>
            <span className="text-[10px] text-zinc-500">
              Parses .gitignore automatically &amp; hard-blocks .env* secrets
            </span>
          </button>

          <div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/40 p-1.5">
            <span className="px-2 text-xs text-zinc-400">Context Mode:</span>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={() => setGlobalSliceMode("slice")}
                className={`px-2 py-1 rounded font-medium cursor-pointer ${globalSliceMode === "slice" ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-zinc-400 hover:text-zinc-200"}`}
              >
                ±40 Line Window
              </button>
              <button
                type="button"
                onClick={() => setGlobalSliceMode("full")}
                className={`px-2 py-1 rounded font-medium cursor-pointer ${globalSliceMode === "full" ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-zinc-400 hover:text-zinc-200"}`}
              >
                Full Files
              </button>
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
            <input
              type="checkbox"
              checked={includeFolderTree}
              onChange={(event) => setIncludeFolderTree(event.target.checked)}
              className="accent-emerald-500"
            />
            <Layers className="h-3.5 w-3.5" />
            Include folder tree map
          </label>

          <div className="min-h-32 max-h-[calc(100vh-370px)] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/40">
            {syncedFiles.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-zinc-500">
                Upload a project folder to auto-match files from your stack trace.
              </div>
            ) : (
              syncedFiles.map((file) => {
                const tokenCount = fileTokenStats[file.path] || 0;
                const isTokenHog = file.selected && totalTokens > 500 && tokenCount / totalTokens > 0.3;

                return (
                  <div
                    key={file.path}
                    className={`px-3 py-2 flex items-center justify-between gap-2 text-xs border-b border-zinc-800/60 ${file.selected ? "bg-emerald-950/15" : "hover:bg-zinc-900/60"}`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleFileSelect(file.path)}
                      className="min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <span className={`mr-2 inline-block h-2 w-2 rounded-full ${file.selected ? "bg-emerald-400" : "bg-zinc-700"}`} />
                      <span className="font-mono text-zinc-300">{file.path}</span>
                    </button>

                    <div className="flex items-center gap-1">
                      {file.selected && file.matchedLines.length > 0 && globalSliceMode === "slice" && (
                        <button
                          type="button"
                          onClick={() => toggleSingleFileMode(file.path)}
                          className="text-[10px] px-1.5 py-0.5 rounded border border-zinc-700 text-zinc-300 hover:border-zinc-500 cursor-pointer"
                          title="Toggle between +/-40 line slice and full file"
                        >
                          {file.fullFileMode ? "Full" : "±40L"}
                        </button>
                      )}
                      {file.selected && (
                        <span
                          className={`text-[11px] font-mono px-1.5 py-0.5 rounded flex items-center gap-1 ${isTokenHog ? "bg-amber-500/20 text-amber-300 border border-amber-500/40" : "text-zinc-400"}`}
                          title={isTokenHog ? "Token Hog: This single file uses over 30% of your prompt" : "Estimated tokens"}
                        >
                          {isTokenHog && <AlertTriangle className="h-3 w-3" />}
                          {tokenCount.toLocaleString()} tok
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="lg:col-span-4 p-5 flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <label className="text-sm font-semibold flex items-center gap-2 text-zinc-200">
              <FileCode2 className="h-4 w-4 text-emerald-400" />
              3. Packed Prompt Ready for LLM
            </label>
            <div className="flex rounded-lg border border-zinc-800 bg-zinc-900/50 p-1">
              <button
                type="button"
                onClick={() => setFormat("xml")}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${format === "xml" ? "bg-zinc-800 text-emerald-400" : "text-zinc-400 hover:text-zinc-200"}`}
              >
                XML (Claude)
              </button>
              <button
                type="button"
                onClick={() => setFormat("markdown")}
                className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${format === "markdown" ? "bg-zinc-800 text-emerald-400" : "text-zinc-400 hover:text-zinc-200"}`}
              >
                Markdown
              </button>
            </div>
          </div>

          <div>
            <div className="mb-2 text-[11px] text-zinc-500">Prompt Preset:</div>
            <div className="flex flex-wrap gap-1">
              {PROMPT_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setSelectedPresetId(preset.id)}
                  className={`px-2 py-1 rounded font-medium cursor-pointer transition ${selectedPresetId === preset.id ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-zinc-400 hover:text-zinc-200"}`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-3 flex items-center justify-between gap-3">
            <div>
              <div className="text-[11px] text-zinc-500">Total Packed Context</div>
              <div className="mt-1 text-lg font-semibold text-zinc-100">
                {totalTokens.toLocaleString()} <span className="text-xs font-normal text-zinc-500">tokens</span>
              </div>
            </div>
            <button
              type="button"
              onClick={handleCopy}
              disabled={!finalOutput.trim()}
              className="h-10 px-4 rounded-lg bg-emerald-500 text-zinc-950 text-xs font-bold hover:bg-emerald-400 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-2 cursor-pointer"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? "Copied!" : "Copy Packed Prompt"}
            </button>
          </div>

          <textarea
            readOnly
            value={finalOutput || "Paste a stack trace or select a folder to preview your packed prompt..."}
            className="flex-1 min-h-72 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs font-mono text-zinc-300 resize-none focus:outline-none"
          />
        </section>
      </main>
    </div>
  );
}
