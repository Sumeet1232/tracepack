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

// 2. STRICT LOG SECRET REDACTOR (Zero False Positives)
export function redactLogSecrets(rawLog: string): {
  text: string;
  redactedCount: number;
} {
  let redactedCount = 0;

  const secretPatterns: Array<{ regex: RegExp; replacement: string }> = [
    // MongoDB / Postgres / SQL connection strings with credentials
    {
      regex: /(mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|mssql):\/\/[^\s"'`]+/gi,
      replacement: "$1://[REDACTED_CONNECTION_STRING]",
    },
    // Bearer & Basic Auth headers
    {
      regex: /(Authorization:\s*(?:Bearer|Basic)\s+)[A-Za-z0-9\-._~+/]+=*/gi,
      replacement: "$1[REDACTED_TOKEN]",
    },
    // Known API key prefixes (sk-..., ghp_..., AIza...)
    {
      regex: /\b(sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z\-_]{35})\b/g,
      replacement: "[REDACTED_API_KEY]",
    },
    // Explicit key=value or "key": "value" assignments
    {
      regex: /(\b(?:password|passwd|secret|api_?key|access_?token|connection_?string)["']?\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi,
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

// 3. SMART STACK-TRACE SQUASHER & PATH NORMALIZER
const FRAMEWORK_FRAME_PATTERNS = [
  /node_modules\//i,
  /node:internal\//i,
  /\(internal\//i,
  /webpack-internal:\/\/\/\(sc_server\)\/\.\/node_modules/i,
  /at\s+System\./i,
  /at\s+Microsoft\.(AspNetCore|EntityFrameworkCore|Extensions)\./i,
  /--- End of stack trace from previous location ---/i,
];

export function normalizeCompiledPath(rawPath: string, knownProjectFiles: string[] = []): string {
  let p = rawPath
    .replace(/\\/g, "/")
    .replace(/^webpack-internal:\/\/\/(\([^)]+\)\/)?/, "")
    .replace(/^file:\/\//, "")
    .replace(/^\.\//, "");

  // If we have loaded project files, match longest suffix directly (handles C:\build\RepoName\Program.cs!)
  if (knownProjectFiles.length > 0) {
    const lowerP = p.toLowerCase();
    const matchedProjectFile = knownProjectFiles.find(
      (projFile) =>
        lowerP === projFile.toLowerCase() ||
        lowerP.endsWith("/" + projFile.toLowerCase())
    );
    if (matchedProjectFile) {
      return matchedProjectFile;
    }
  }

  const srcIndex = p.indexOf("/src/");
  if (srcIndex !== -1) return p.slice(srcIndex + 1);

  const appIndex = p.indexOf("/app/");
  if (appIndex !== -1) return p.slice(appIndex + 1);

  // Strip CI build prefixes like C:/build/ProjectName/ or /workspace/ProjectName/
  p = p.replace(/^[a-zA-Z]:\/(?:build|builds|workspace|src|app)\/[^/]+\//i, "");
  p = p.replace(/^\/(?:build|builds|workspace|app)\/[^/]+\//i, "");

  p = p.replace(/^\.next\/server\/(app|pages)\//, "src/$1/");
  p = p.replace(/^dist\//, "src/");

  return p;
}

export function processStackTrace(
  rawTrace: string,
  knownProjectFiles: string[] = []
): ProcessedTrace {
  const { text: safeTrace, redactedCount } = redactLogSecrets(rawTrace);
  const lines = safeTrace.split(/\r?\n/);

  const outputLines: string[] = [];
  const locations: TraceLocation[] = [];
  let consecutiveFrameworkFrames = 0;
  let totalSquashed = 0;

  const flushSquashed = () => {
    if (consecutiveFrameworkFrames > 0) {
      outputLines.push(`    ... ${consecutiveFrameworkFrames} framework/runtime frames squashed`);
      totalSquashed += consecutiveFrameworkFrames;
      consecutiveFrameworkFrames = 0;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();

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
    const isFramework =
      isStackFrame && FRAMEWORK_FRAME_PATTERNS.some((pattern) => pattern.test(line));

    if (isFramework) {
      consecutiveFrameworkFrames++;
      continue;
    }

    flushSquashed();
    outputLines.push(line);

    const jsMatch = line.match(/\(?([^\s():]+\.[a-zA-Z0-9]+):(\d+)(?::\d+)?\)?/);
    const dotnetMatch = line.match(/\sin\s+(.+\.[a-zA-Z0-9]+):line\s+(\d+)/i);

    const match = dotnetMatch || jsMatch;
    if (match) {
      const rawPath = match[1];
      const lineNum = parseInt(match[2], 10);
      if (!isNaN(lineNum)) {
        locations.push({
          rawPath,
          normalizedPath: normalizeCompiledPath(rawPath, knownProjectFiles),
          line: lineNum,
        });
      }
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
      .map((l, idx) => `${range.start + idx} | ${l}`)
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
    const fileBlocks = files.map((f) => {
      if (format === "xml") {
        const rangeAttr = f.isFullFile
          ? `scope="full"`
          : `lines="${f.lineRanges?.map((r) => `${r.start}-${r.end}`).join(",")}"`;
        return `<file path="${f.path}" ${rangeAttr}>\n${f.content}\n</file>`;
      } else {
        const ext = f.path.split(".").pop() || "";
        return `#### \`${f.path}\`\n\`\`\`${ext}\n${f.content}\n\`\`\``;
      }
    });

    sections.push(
      format === "xml"
        ? `<source_context>\n${fileBlocks.join("\n\n")}\n</source_context>`
        : `### Relevant Source Code\n\n${fileBlocks.join("\n\n")}`
    );
  }

  return sections.join("\n\n");
}