"use client";

import React, { useState, useMemo, useRef, useEffect } from "react";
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
  Lock,
  KeyRound,
  Crown,
  X,
  ExternalLink,
} from "lucide-react";
import {
  isFileAllowed,
  processStackTrace,
  sliceFileContent,
  buildPackedPrompt,
  PackedFile,
} from "@/lib/tracePackEngine";

const POLAR_CHECKOUT_URL =
  "https://polar.sh";
const POLAR_ORG_ID = "15116709-f1d6-4c34-9b44-a68333705a5e";
const FREE_TOKEN_LIMIT = 25000;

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
  const [customInstruction, setCustomInstruction] = useState<string>(
    "Act as a senior Staff Engineer. Diagnose the root cause from the stack trace and code slices below, and provide an exact patch."
  );
  const [includeFolderTree, setIncludeFolderTree] = useState<boolean>(false);
  const [globalSliceMode, setGlobalSliceMode] = useState<"slice" | "full">("slice");
  const [copied, setCopied] = useState<boolean>(false);
  const [isLoadingFiles, setIsLoadingFiles] = useState<boolean>(false);

  const [isPro, setIsPro] = useState<boolean>(false);
  const [showProModal, setShowProModal] = useState<boolean>(false);
  const [licenseInput, setLicenseInput] = useState<string>("");
  const [licenseError, setLicenseError] = useState<string>("");
  const [isValidatingKey, setIsValidatingKey] = useState<boolean>(false);

  const folderInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const savedKey = localStorage.getItem("tracepack_pro_key");
    const savedCustom = localStorage.getItem("tracepack_custom_instruction");
    if (savedKey) {
      setIsPro(true);
      setLicenseInput(savedKey);
    }
    if (savedCustom) {
      setCustomInstruction(savedCustom);
    }
  }, []);

  const handleSaveCustomInstruction = (val: string) => {
    setCustomInstruction(val);
    localStorage.setItem("tracepack_custom_instruction", val);
  };

  const handleActivateLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedKey = licenseInput.trim();
    if (!trimmedKey) return;

    setIsValidatingKey(true);
    setLicenseError("");

    try {
      const response = await fetch(
        "https://polar.sh",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            key: trimmedKey,
            organization_id: POLAR_ORG_ID,
            label: "TracePack Web App",
          }),
        }
      );

      const data = await response.json();

      if (response.ok && (data.status === "granted" || data.id)) {
        localStorage.setItem("tracepack_pro_key", trimmedKey);
        setIsPro(true);
        setShowProModal(false);
      } else {
        setLicenseError(
          data?.detail?.[0]?.msg ||
            data?.error_description ||
            "Invalid or inactive license key. Please double-check your Polar receipt."
        );
      }
    } catch {
      setLicenseError("Network error while verifying license key. Please try again.");
    } finally {
      setIsValidatingKey(false);
    }
  };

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
const activeInstruction = useMemo(() => {
if (selectedPresetId === "custom") {
return customInstruction;
}
const found = PROMPT_PRESETS.find((p) => p.id === selectedPresetId) || PROMPT_PRESETS[0];
return found.instruction;
}, [selectedPresetId, customInstruction]);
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
instruction: activeInstruction,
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
activeInstruction,
]);
const finalOutput = useMemo(() => {
return buildPackedPrompt({
cleanedTrace: traceResult.cleanedTrace,
files: packedFiles,
format,
folderTreeMap: folderTreeString,
instruction: activeInstruction,
});
}, [traceResult.cleanedTrace, packedFiles, format, folderTreeString, activeInstruction]);
const isOverFreeLimit = !isPro && totalTokens > FREE_TOKEN_LIMIT;
const handleCopy = async () => {
if (!finalOutput.trim()) return;
if (isOverFreeLimit) {
setShowProModal(true);
return;
}
await navigator.clipboard.writeText(finalOutput);
setCopied(true);
setTimeout(() => setCopied(false), 2000);
};
/* Legacy corrupted render block.
return (
TracePack

Trace-to-Context Debugger



100% Local Browser Execution
{isPro ? (


Pro Lifetime Unlocked

) : (
<button
type="button"
onClick={() => setShowProModal(true)}
className="flex items-center gap-1.5 text-xs font-semibold px-3.5 py-1.5 rounded-full bg-zinc-800 hover:bg-zinc-700 text-amber-300 border border-amber-500/30 transition cursor-pointer"
>

Unlock Pro / Enter Key

)}




1. Paste Messy Stack Trace
<button
type="button"
onClick={() => handleTraceChange(SAMPLE_TRACE)}
className="text-xs text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
>

Load Sample Trace

<textarea
value={rawTrace}
onChange={(e) => handleTraceChange(e.target.value)}
placeholder={Paste raw Next.js, Node, or .NET stack trace here...\n\n• Framework frames auto-squash\n• .NET ---> InnerExceptions preserved\n• Bearer tokens & DB strings auto-redacted}
className="w-full h-56 lg:h-64 rounded-lg bg-zinc-900 border border-zinc-800 p-3 text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/60 resize-none"
/>





Frames Squashed


{traceResult.squashedFramesCount} frames

Secrets Redacted


{traceResult.redactedCount} scrubbed



{traceResult.locations.length > 0 && (


Detected User Code Frames ({traceResult.locations.length}):
{traceResult.locations.map((loc, idx) => ())}
)}

2. Project Folder & Slice Controls
{gitignoredCount > 0 && (

{gitignoredCount} .gitignored

)}
{blockedSecretsCount > 0 && (

{blockedSecretsCount} .env/key blocked

)}

<input
ref={folderInputRef}
type="file"
multiple
// @ts-expect-error webkitdirectory is supported across Chromium, Firefox, and Safari
webkitdirectory=""
directory=""
onChange={handleFolderUpload}
className="hidden"
/>
<button
type="button"
onClick={() => folderInputRef.current?.click()}
className="w-full py-5 px-4 rounded-xl border-2 border-dashed border-zinc-700 hover:border-emerald-500/60 bg-zinc-900/40 hover:bg-zinc-900/80 transition flex flex-col items-center justify-center gap-1.5 cursor-pointer"
>


{isLoadingFiles
? "Scanning folder locally..."
: files.length > 0
? Loaded ${files.length} safe source files (Click to change)
: "Select Local Project Folder"}


Parses .gitignore automatically & hard-blocks .env* secrets




Context Mode:
<button
type="button"
onClick={() => setGlobalSliceMode("slice")}
className={px-2 py-1 rounded font-medium cursor-pointer ${ globalSliceMode === "slice" ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-zinc-400 hover:text-zinc-200" }}
>
±40 Line Window

<button
type="button"
onClick={() => setGlobalSliceMode("full")}
className={px-2 py-1 rounded font-medium cursor-pointer ${ globalSliceMode === "full" ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-zinc-400 hover:text-zinc-200" }}
>
Full Files



{syncedFiles.length === 0 ? (

Upload a project folder to auto-match files from your stack trace.

) : (
syncedFiles.map((file) => {
const tok = fileTokenStats[file.path] || 0;
const isTokenHog =
file.selected && totalTokens > 500 && tok / totalTokens > 0.3;
return (
<div
key={file.path}
className={px-3 py-2 flex items-center justify-between gap-2 text-xs ${ file.selected ? "bg-emerald-950/15" : "hover:bg-zinc-900/60" }}
>
{file.selected &&
file.matchedLines.length > 0 &&
globalSliceMode === "slice" && (
<button
type="button"
onClick={() => toggleSingleFileMode(file.path)}
className="text-[10px] px-1.5 py-0.5 rounded border border-zinc-700 text-zinc-300 hover:border-zinc-500 cursor-pointer"
title="Toggle between ±40 line slice and full file"
>
{file.fullFileMode ? "Full" : "±40L"}

)}
{file.selected && (
<span
className={text-[11px] font-mono px-1.5 py-0.5 rounded flex items-center gap-1 ${ isTokenHog ? "bg-amber-500/20 text-amber-300 border border-amber-500/40" : "text-zinc-400" }}
title={
isTokenHog
? "Token Hog: This single file uses >30% of your prompt"
: "Estimated tokens"
}
>
{isTokenHog && }
{tok.toLocaleString()} tok

)}


);
})
)}

3. Packed Prompt Ready for LLM
<button
type="button"
onClick={() => setFormat("xml")}
className={px-2.5 py-1 rounded-md font-medium cursor-pointer ${ format === "xml" ? "bg-zinc-800 text-emerald-400" : "text-zinc-400 hover:text-zinc-200" }}
>
XML (Claude)

<button
type="button"
onClick={() => setFormat("markdown")}
className={px-2.5 py-1 rounded-md font-medium cursor-pointer ${ format === "markdown" ? "bg-zinc-800 text-emerald-400" : "text-zinc-400 hover:text-zinc-200" }}
>
Markdown






Preset:
{PROMPT_PRESETS.map((preset) => (
<button
key={preset.id}
type="button"
onClick={() => setSelectedPresetId(preset.id)}
className={px-2 py-1 rounded font-medium cursor-pointer transition ${ selectedPresetId === preset.id ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-zinc-400 hover:text-zinc-200" }}
>
{preset.label}

))}
<button
type="button"
onClick={() => {
if (!isPro) {
setShowProModal(true);
} else {
setSelectedPresetId("custom");
}
}}
className={px-2 py-1 rounded font-medium cursor-pointer transition flex items-center gap-1 ${ selectedPresetId === "custom" ? "bg-amber-500/20 text-amber-300 border border-amber-500/40" : "text-amber-300/80 hover:text-amber-200" }}
>
{!isPro && }
Custom (Pro)

{selectedPresetId === "custom" && isPro && (
<textarea
value={customInstruction}
onChange={(e) => handleSaveCustomInstruction(e.target.value)}
rows={2}
placeholder="Write your reusable custom system prompt instruction..."
className="w-full rounded bg-zinc-950 border border-zinc-700 p-2 text-xs text-zinc-200 focus:outline-none focus:border-amber-500/60"
/>
)}




Total Packed Context
{!isPro && (

(Free cap: {FREE_TOKEN_LIMIT.toLocaleString()})

)}

<div
className={text-xl font-bold font-mono mt-0.5 ${ isOverFreeLimit ? "text-amber-400" : "text-zinc-100" }}
>
{totalTokens.toLocaleString()}{" "}
tokens

<button
type="button"
onClick={handleCopy}
disabled={!finalOutput.trim()}
className={px-4 py-2.5 rounded-lg font-semibold text-xs flex items-center gap-2 transition cursor-pointer ${ isOverFreeLimit ? "bg-amber-500 hover:bg-amber-400 text-zinc-950" : "bg-emerald-500 hover:bg-emerald-400 disabled:bg-zinc-800 disabled:text-zinc-500 text-zinc-950" }}
>
{isOverFreeLimit ? (
<>

Unlock Unlimited ({totalTokens.toLocaleString()} tok)
</>
) : copied ? (
<>

Copied!
</>
) : (
<>

Copy Packed Prompt
</>
)}



{finalOutput ||
"Paste a stack trace or select a folder to preview your packed prompt..."}


{showProModal && (


<button
type="button"
onClick={() => setShowProModal(false)}
className="absolute top-4 right-4 text-zinc-400 hover:text-zinc-200 cursor-pointer"
>

TracePack Pro — Lifetime License

Free accounts can pack up to{" "}
{" "}
per prompt locally. Upgrade once to unlock unlimited repo context
windows and custom saved prompt templates forever.
Get Lifetime License ($30)

Already purchased? Enter your Polar license key:
<input
type="text"
value={licenseInput}
onChange={(e) => setLicenseInput(e.target.value)}
placeholder="TP-XXXX-XXXX-XXXX-XXXX"
className="flex-1 rounded-lg bg-zinc-950 border border-zinc-700 px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500"
/>
<button
type="submit"
disabled={isValidatingKey || !licenseInput.trim()}
className="px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-zinc-100 font-semibold text-xs cursor-pointer"
>
{isValidatingKey ? "Checking..." : "Activate"}


{licenseError && (
{licenseError}
)}
*/

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 p-6">
      <header className="flex items-center justify-between border-b border-zinc-800 pb-4">
        <h1 className="flex items-center gap-2 text-xl font-bold"><Scissors className="h-5 w-5 text-emerald-400" />TracePack</h1>
        {isPro ? (
          <span className="flex items-center gap-1 text-xs text-amber-300"><Crown className="h-4 w-4" />Pro Lifetime Unlocked</span>
        ) : (
          <button type="button" onClick={() => setShowProModal(true)} className="flex items-center gap-1 rounded-full border border-amber-500/30 bg-zinc-800 px-3 py-1.5 text-xs text-amber-300 cursor-pointer"><KeyRound className="h-3.5 w-3.5" />Unlock Pro</button>
        )}
      </header>

      <main className="mt-5 grid gap-5 lg:grid-cols-12">
        <section className="flex flex-col gap-3 lg:col-span-4">
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-sm font-semibold"><Terminal className="h-4 w-4 text-emerald-400" />Paste Stack Trace</label>
            <button type="button" onClick={() => handleTraceChange(SAMPLE_TRACE)} className="flex items-center gap-1 text-xs text-emerald-400 cursor-pointer"><Sparkles className="h-3.5 w-3.5" />Sample</button>
          </div>
          <textarea value={rawTrace} onChange={(event) => handleTraceChange(event.target.value)} placeholder="Paste raw stack trace here..." className="h-64 rounded-lg border border-zinc-800 bg-zinc-900 p-3 font-mono text-xs resize-none" />
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-zinc-800 p-3"><div className="text-xs text-zinc-500">Frames Squashed</div><div className="mt-1 text-sm">{traceResult.squashedFramesCount}</div></div>
            <div className="rounded-lg border border-zinc-800 p-3"><div className="text-xs text-zinc-500">Secrets Redacted</div><div className="mt-1 text-sm">{traceResult.redactedCount}</div></div>
          </div>
        </section>

        <section className="flex flex-col gap-3 lg:col-span-4">
          <label className="flex items-center gap-2 text-sm font-semibold"><FolderTree className="h-4 w-4 text-emerald-400" />Project Folder</label>
          <input ref={folderInputRef} type="file" multiple {...({ webkitdirectory: "", directory: "" } as React.InputHTMLAttributes<HTMLInputElement>)} onChange={handleFolderUpload} className="hidden" />
          <button type="button" onClick={() => folderInputRef.current?.click()} className="flex min-h-24 flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-zinc-700 bg-zinc-900/40 cursor-pointer">
            <FolderUp className="h-5 w-5 text-zinc-400" />
            <span className="text-xs">{isLoadingFiles ? "Scanning..." : files.length ? `Loaded ${files.length} source files` : "Select Project Folder"}</span>
          </button>
          <div className="flex items-center justify-between rounded-lg border border-zinc-800 p-2">
            <span className="text-xs text-zinc-400">Context</span>
            <div className="flex gap-1">
              <button type="button" onClick={() => setGlobalSliceMode("slice")} className={`rounded px-2 py-1 text-xs ${globalSliceMode === "slice" ? "bg-emerald-500/20 text-emerald-300" : "text-zinc-400"}`}>±40 Lines</button>
              <button type="button" onClick={() => setGlobalSliceMode("full")} className={`rounded px-2 py-1 text-xs ${globalSliceMode === "full" ? "bg-emerald-500/20 text-emerald-300" : "text-zinc-400"}`}>Full Files</button>
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-zinc-400"><input type="checkbox" checked={includeFolderTree} onChange={(event) => setIncludeFolderTree(event.target.checked)} />Include folder tree</label>
          <div className="max-h-72 overflow-auto rounded-lg border border-zinc-800">
            {syncedFiles.map((file) => (
              <button key={file.path} type="button" onClick={() => toggleFileSelect(file.path)} className="flex w-full items-center justify-between border-b border-zinc-800 px-3 py-2 text-left text-xs cursor-pointer">
                <span className="font-mono">{file.path}</span><span className={file.selected ? "text-emerald-400" : "text-zinc-500"}>{file.selected ? "Selected" : "Skipped"}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-3 lg:col-span-4">
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-sm font-semibold"><FileCode2 className="h-4 w-4 text-emerald-400" />Packed Prompt</label>
            <div className="flex gap-1 rounded border border-zinc-800 p-1">
              <button type="button" onClick={() => setFormat("xml")} className={`rounded px-2 py-1 text-xs ${format === "xml" ? "bg-zinc-800 text-emerald-400" : "text-zinc-400"}`}>XML</button>
              <button type="button" onClick={() => setFormat("markdown")} className={`rounded px-2 py-1 text-xs ${format === "markdown" ? "bg-zinc-800 text-emerald-400" : "text-zinc-400"}`}>Markdown</button>
            </div>
          </div>
          <div className="flex flex-wrap gap-1">
            {PROMPT_PRESETS.map((preset) => <button key={preset.id} type="button" onClick={() => setSelectedPresetId(preset.id)} className={`rounded px-2 py-1 text-xs ${selectedPresetId === preset.id ? "bg-emerald-500/20 text-emerald-300" : "text-zinc-400"}`}>{preset.label}</button>)}
            <button type="button" onClick={() => isPro ? setSelectedPresetId("custom") : setShowProModal(true)} className="flex items-center gap-1 rounded px-2 py-1 text-xs text-amber-300"><Lock className="h-3 w-3" />Custom</button>
          </div>
          {selectedPresetId === "custom" && isPro && <textarea value={customInstruction} onChange={(event) => handleSaveCustomInstruction(event.target.value)} rows={3} className="rounded border border-zinc-700 bg-zinc-950 p-2 text-xs" />}
          <div className="flex items-center justify-between rounded-lg border border-zinc-800 p-3">
            <div><div className="text-xs text-zinc-500">Total Context</div><div className="mt-1 font-mono text-lg">{totalTokens.toLocaleString()} tokens</div></div>
            <button type="button" onClick={handleCopy} disabled={!finalOutput.trim()} className="flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-bold text-zinc-950 disabled:opacity-40 cursor-pointer">{isOverFreeLimit ? <><Lock className="h-4 w-4" />Unlock</> : copied ? <><Check className="h-4 w-4" />Copied!</> : <><Copy className="h-4 w-4" />Copy Prompt</>}</button>
          </div>
          <textarea readOnly value={finalOutput || "Paste a trace or select a project to preview the packed prompt."} className="min-h-72 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs resize-none" />
        </section>
      </main>

      {showProModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="relative w-full max-w-md rounded-xl border border-zinc-700 bg-zinc-900 p-6">
            <button type="button" onClick={() => setShowProModal(false)} className="absolute right-4 top-4 text-zinc-400 cursor-pointer"><X className="h-4 w-4" /></button>
            <h2 className="mb-3 flex items-center gap-2 text-lg font-bold"><Crown className="h-5 w-5 text-amber-300" />TracePack Pro</h2>
            <p className="text-sm text-zinc-400">Free context limit: {FREE_TOKEN_LIMIT.toLocaleString()} tokens.</p>
            <a href={POLAR_CHECKOUT_URL} target="_blank" rel="noreferrer" className="mt-5 flex h-10 items-center justify-center gap-2 rounded-lg bg-amber-500 text-sm font-bold text-zinc-950"><ExternalLink className="h-4 w-4" />Get Lifetime License ($30)</a>
            <form onSubmit={handleActivateLicense} className="mt-5 border-t border-zinc-800 pt-5">
              <label className="mb-2 block text-xs text-zinc-400">Polar license key</label>
              <div className="flex gap-2"><input type="text" value={licenseInput} onChange={(event) => setLicenseInput(event.target.value)} placeholder="TP-XXXX-XXXX-XXXX-XXXX" className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs" /><button type="submit" disabled={isValidatingKey || !licenseInput.trim()} className="rounded-lg bg-zinc-800 px-4 py-2 text-xs cursor-pointer">{isValidatingKey ? "Checking..." : "Activate"}</button></div>
              {licenseError && <div className="mt-3 text-xs text-red-300">{licenseError}</div>}
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
