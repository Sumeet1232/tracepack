// src/lib/tracePackEngine.ts

export interface TraceLocation {
  rawPath: string;
  normalizedPath: string;
  line: number;
}

export interface LineRange {
  start: number;
  end: number;
}

export interface PackedFile {
  path: string;
  content: string;
  lineRanges?: LineRange[];
  isFullFile: boolean;
}

export interface ProcessedTrace {
  cleanedTrace: string;
  locations: TraceLocation[];
  redactedCount: number;
  squashedFramesCount: number;
}

// 1. ZERO-TRUST PRIVACY & NOISE FILTER
const HARD_BLOCKED_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /id_rsa/i,
  /secrets?\.(json|ya?ml)$/i,
];

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  "bin",
  "obj",
  ".vs",
  ".idea",
  "coverage",
  "__pycache__",
  ".turbo",
]);

const IGNORED_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  ".DS_Store",
]);

export function isFileAllowed(
  relativePath: string,
  extraIgnorePatterns: string[] = []
): {
  allowed: boolean;
  reason?: "secret" | "ignored";
} {
  const normalized = relativePath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const fileName = segments[segments.length - 1];

  // Hard-block secrets even if tracked in git
  if (HARD_BLOCKED_PATTERNS.some((regex) => regex.test(normalized))) {
    return { allowed: false, reason: "secret" };
  }

  // Skip build/dependency folders & lockfiles
  if (segments.some((seg) => IGNORED_DIRS.has(seg)) || IGNORED_FILES.has(fileName)) {
    return { allowed: false, reason: "ignored" };
  }

  // Basic .gitignore pattern matching
  for (const rawPattern of extraIgnorePatterns) {
    const pat = rawPattern.trim().replace(/^\//, "").replace(/\/$/, "");
    if (!pat || pat.startsWith("#") || pat.startsWith("!")) continue;
    if (
      normalized === pat ||
      normalized.startsWith(pat + "/") ||
      segments.includes(pat) ||
      (pat.startsWith("*.") && fileName.endsWith(pat.slice(1)))
    ) {
      return { allowed: false, reason: "ignored" };
    }
  }

  return { allowed: true };
}

// 2. STRICT LOG SECRET REDACTOR
export function redactLogSecrets(rawLog: string): {
  text: string;
  redactedCount: number;
} {
  let redactedCount = 0;

  const secretPatterns: Array<{ regex: RegExp; replacement: string }> = [
    {
      regex: /(mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|mssql):\/\/[^\s"'`]+/gi,
      replacement: "$1://[REDACTED_CONNECTION_STRING]",
    },
    {
      regex: /(Authorization:\s*(?:Bearer|Basic)\s+)[A-Za-z0-9\-._~+/]+=*/gi,
      replacement: "$1[REDACTED_TOKEN]",
    },
    {
      regex: /\b(sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z\-_]{35})\b/g,
      replacement: "[REDACTED_API_KEY]",
    },
    {
      regex:
        /(\b(?:password|passwd|secret|api_?key|access_?token|connection_?string)["']?\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi,
      replacement: "$1[REDACTED]",
    },
  ];

  let cleaned = rawLog;
  for (const { regex, replacement } of secretPatterns) {
    cleaned = cleaned.replace(regex, (fullMatch) => {
      redactedCount++;
      return fullMatch.replace(regex, replacement);
    });
  }

  return { text: cleaned, redactedCount };
}

// 3. MONOREPO-AWARE STACK-TRACE SQUASHER & PATH RESOLVER
const FALLBACK_FRAMEWORK_PATTERNS = [
  /node_modules\//i,
  /node:internal\//i,
  /\(internal\//i,
  /webpack-internal:\/\/\/\(sc_server\)\/\.\/node_modules/i,
  /at\s+System\./i,
  /at\s+Microsoft\.(AspNetCore|EntityFrameworkCore|Extensions)\./i,
  /--- End of stack trace from previous location ---/i,
];

function cleanRawFramePath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^webpack-internal:\/\/\/(\([^)]+\)\/)?/, "")
    .replace(/^file:\/\//, "")
    .replace(/^\.\//, "");
}

// Finds the matching file in knownProjectFiles (supports monorepo root OR single app subfolder)
export function matchProjectFile(
  rawPath: string,
  knownProjectFiles: string[]
): string | null {
  return findLongestSuffixCandidates(rawPath, knownProjectFiles)[0] ?? null;
}

export function findLongestSuffixCandidates(
  rawPath: string,
  knownProjectFiles: string[]
): string[] {
  const cleaned = cleanRawFramePath(rawPath)
    .replace(/^\.next\/server\/(app|pages)\//, "src/$1/")
    .replace(/^dist\//, "src/")
    .replace(/[?#].*$/, "")
    .toLowerCase();

  const normalizedProjectFiles = knownProjectFiles.map((projectFile) => ({
    original: projectFile,
    normalized: projectFile.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase(),
  }));

  const candidates = [cleaned];

  // Next.js can execute TypeScript paths from generated JavaScript. Try the common
  // source extensions before falling back to the reported path.
  const compiledMatch = cleaned.match(/^(.*)\.(?:js|jsx|mjs|cjs)$/);
  if (compiledMatch) {
    candidates.push(`${compiledMatch[1]}.ts`, `${compiledMatch[1]}.tsx`);
  }

  let bestScore = 0;
  let bestMatches: string[] = [];

  for (const candidate of candidates) {
    for (const projectFile of normalizedProjectFiles) {
      const candidateSegments = candidate.split("/").filter(Boolean);
      const projectSegments = projectFile.normalized.split("/").filter(Boolean);

      let sharedSegments = 0;
      const maxShared = Math.min(candidateSegments.length, projectSegments.length);

      for (let index = 1; index <= maxShared; index++) {
        if (
          candidateSegments[candidateSegments.length - index] !==
          projectSegments[projectSegments.length - index]
        ) {
          break;
        }
        sharedSegments = index;
      }

      if (
        sharedSegments > 0 &&
        (candidate === projectFile.normalized ||
          candidate.endsWith("/" + projectFile.normalized) ||
          projectFile.normalized.endsWith("/" + candidate))
      ) {
        if (sharedSegments > bestScore) {
          bestScore = sharedSegments;
          bestMatches = [projectFile.original];
        } else if (sharedSegments === bestScore && !bestMatches.includes(projectFile.original)) {
          bestMatches.push(projectFile.original);
        }
      }
    }
  }

  return bestMatches;
}

function sharedDirectoryDepth(pathA: string, pathB: string): number {
  const dirsA = pathA.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase().split("/").slice(0, -1);
  const dirsB = pathB.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase().split("/").slice(0, -1);
  let depth = 0;
  while (depth < dirsA.length && depth < dirsB.length && dirsA[depth] === dirsB[depth]) {
    depth++;
  }
  return depth;
}

export function resolveTraceFramesWithContext(
  frameRawPaths: (string | null | undefined)[],
  workspacePaths: string[]
): (string | null)[] {
  const candidatesPerFrame = frameRawPaths.map((rawPath) =>
    rawPath ? findLongestSuffixCandidates(rawPath, workspacePaths) : []
  );
  const anchors = candidatesPerFrame.map((candidates) =>
    candidates.length === 1 ? candidates[0] : null
  );

  return candidatesPerFrame.map((candidates, frameIndex) => {
    if (candidates.length <= 1) return candidates[0] ?? null;

    let bestCandidate = candidates[0];
    let highestScore = -1;
    for (const candidate of candidates) {
      let score = 0;
      for (let offset = 1; offset <= 3; offset++) {
        for (const neighborIndex of [frameIndex - offset, frameIndex + offset]) {
          const anchor = anchors[neighborIndex];
          if (anchor) score += sharedDirectoryDepth(candidate, anchor) / offset;
        }
      }
      if (score > highestScore) {
        highestScore = score;
        bestCandidate = candidate;
      }
    }
    return bestCandidate;
  });
}

export function normalizeCompiledPath(
  rawPath: string,
  knownProjectFiles: string[] = []
): string {
  const matched = matchProjectFile(rawPath, knownProjectFiles);
  if (matched) return matched;

  let p = cleanRawFramePath(rawPath);

  const srcIndex = p.indexOf("/src/");
  if (srcIndex !== -1) return p.slice(srcIndex + 1);

  const appIndex = p.indexOf("/app/");
  if (appIndex !== -1) return p.slice(appIndex + 1);

  p = p.replace(/^[a-zA-Z]:\/(?:build|builds|workspace|src|app)\/[^/]+\//i, "");
  p = p.replace(/^\/(?:build|builds|workspace|app)\/[^/]+\//i, "");
  p = p.replace(/^\.next\/server\/(app|pages)\//, "src/$1/");
  p = p.replace(/^dist\//, "src/");

  return p;
}

function extractFrameLocation(line: string): { rawPath: string; lineNum: number } | null {
  const jsMatch = line.match(/\(?([^\s():]+\.[a-zA-Z0-9]+):(\d+)(?::\d+)?\)?/);
  const dotnetMatch = line.match(/\sin\s+(.+\.[a-zA-Z0-9]+):line\s+(\d+)/i);

  const match = dotnetMatch || jsMatch;
  if (!match) return null;

  const lineNum = parseInt(match[2], 10);
  if (isNaN(lineNum)) return null;

  return { rawPath: match[1], lineNum };
}

export function processStackTrace(
  rawTrace: string,
  knownProjectFiles: string[] = []
): ProcessedTrace {
  const { text: safeTrace, redactedCount } = redactLogSecrets(rawTrace);
  const lines = safeTrace.split(/\r?\n/);

  const hasProjectContext = knownProjectFiles.length > 0;
  const frameLocations = lines
    .filter((line) => /^\s*at\s+/.test(line))
    .map(extractFrameLocation);
  const resolvedFrames = hasProjectContext
    ? resolveTraceFramesWithContext(frameLocations.map((location) => location?.rawPath), knownProjectFiles)
    : [];
  const outputLines: string[] = [];
  const locations: TraceLocation[] = [];
  let frameIndex = 0;
  let consecutiveSquashedFrames = 0;
  let totalSquashed = 0;

  const flushSquashed = () => {
    if (consecutiveSquashedFrames > 0) {
      outputLines.push(
        `    ... ${consecutiveSquashedFrames} external/framework frames squashed`
      );
      totalSquashed += consecutiveSquashedFrames;
      consecutiveSquashedFrames = 0;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();

    // Always preserve .NET InnerException boundaries & exception headers
    if (
      trimmed.startsWith("--->") ||
      /^(Unhandled exception|Exception|Error|TypeError|ReferenceError|System\.[A-Za-z0-9_.]+Exception):/i.test(
        trimmed
      )
    ) {
      flushSquashed();
      outputLines.push(line);
      continue;
    }

    const isStackFrame = /^\s*at\s+/.test(line);
    const frameLoc = isStackFrame ? frameLocations[frameIndex] : null;
    const matchedFile = isStackFrame ? resolvedFrames[frameIndex++] : null;

    let shouldSquash = false;

    if (isStackFrame) {
      if (hasProjectContext) {
        // Folder-aware mode: if it resolves to a file in the dropped folder, keep it; otherwise squash
        shouldSquash = !matchedFile;
      } else {
        // Fallback regex mode when no folder is uploaded yet
        shouldSquash = FALLBACK_FRAMEWORK_PATTERNS.some((pattern) => pattern.test(line));
      }
    }

    if (shouldSquash) {
      consecutiveSquashedFrames++;
      continue;
    }

    flushSquashed();
    outputLines.push(line);

    if (frameLoc) {
      locations.push({
        rawPath: frameLoc.rawPath,
        normalizedPath: matchedFile ?? normalizeCompiledPath(frameLoc.rawPath, knownProjectFiles),
        line: frameLoc.lineNum,
      });
    }
  }

  flushSquashed();

  return {
    cleanedTrace: outputLines.join("\n"),
    locations,
    redactedCount,
    squashedFramesCount: totalSquashed,
  };
}

// 4. OVERLAPPING ±40 LINE WINDOW MERGER & SLICER
export function mergeLineRanges(
  targetLines: number[],
  windowRadius = 40,
  totalFileLines: number
): LineRange[] {
  if (targetLines.length === 0) return [];

  const intervals: LineRange[] = targetLines
    .map((line) => ({
      start: Math.max(1, line - windowRadius),
      end: Math.min(totalFileLines, line + windowRadius),
    }))
    .sort((a, b) => a.start - b.start);

  const merged: LineRange[] = [intervals[0]];

  for (let i = 1; i < intervals.length; i++) {
    const current = intervals[i];
    const last = merged[merged.length - 1];

    if (current.start <= last.end + 5) {
      last.end = Math.max(last.end, current.end);
    } else {
      merged.push(current);
    }
  }

  return merged;
}

export function sliceFileContent(
  content: string,
  targetLines: number[],
  fullFile: boolean,
  windowRadius = 40
): { formattedContent: string; ranges: LineRange[] } {
  const lines = content.split(/\r?\n/);

  if (fullFile || targetLines.length === 0) {
    const numbered = lines.map((l, idx) => `${idx + 1} | ${l}`).join("\n");
    return {
      formattedContent: numbered,
      ranges: [{ start: 1, end: lines.length }],
    };
  }

  const ranges = mergeLineRanges(targetLines, windowRadius, lines.length);
  const chunks = ranges.map((range) => {
    const slice = lines
      .slice(range.start - 1, range.end)
      .map((line, index) => `${range.start + index} | ${line}`)
      .join("\n");
    return `// --- Lines ${range.start}–${range.end} of ${lines.length} ---\n${slice}`;
  });

  return {
    formattedContent: chunks.join("\n\n"),
    ranges,
  };
}

// 5. FINAL XML / MARKDOWN PROMPT PACKER
export function buildPackedPrompt(params: {
  cleanedTrace: string;
  files: PackedFile[];
  format: "xml" | "markdown";
  folderTreeMap?: string;
  instruction?: string;
}): string {
  const { cleanedTrace, files, format, folderTreeMap, instruction } = params;
  const sections: string[] = [];

  sections.push(
    instruction?.trim() ||
      "Debug the following error using the squashed stack trace and relevant application source slices below. Identify the root cause and provide a minimal, clean fix."
  );

  if (folderTreeMap) {
    sections.push(
      format === "xml"
        ? `<project_structure>\n${folderTreeMap}\n</project_structure>`
        : `### Project Structure\n\`\`\`text\n${folderTreeMap}\n\`\`\``
    );
  }

  if (cleanedTrace.trim()) {
    sections.push(
      format === "xml"
        ? `<stack_trace>\n${cleanedTrace.trim()}\n</stack_trace>`
        : `### Squashed Stack Trace\n\`\`\`text\n${cleanedTrace.trim()}\n\`\`\``
    );
  }

  if (files.length > 0) {
    const fileBlocks = files.map((file) => {
      if (format === "xml") {
        const rangeAttribute = file.isFullFile
          ? `scope="full"`
          : `lines="${file.lineRanges?.map((range) => `${range.start}-${range.end}`).join(",")}"`;
        const safePath = file.path
          .replace(/&/g, "&amp;")
          .replace(/"/g, "&quot;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        return `<file path="${safePath}" ${rangeAttribute}>\n${file.content}\n</file>`;
      }

      const extension = file.path.split(".").pop()?.toLowerCase() || "text";
      return `#### \`${file.path}\`\n\n\`\`\`${extension}\n${file.content}\n\`\`\``;
    });

    sections.push(
      format === "xml"
        ? `<source_context>\n${fileBlocks.join("\n\n")}\n</source_context>`
        : `### Relevant Source Code\n\n${fileBlocks.join("\n\n")}`
    );
  }

  return sections.join("\n\n");
}