import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_STDERR_LINES = 200;
const MAX_TOOL_EVENTS = 100;
const MAX_OUTPUT_CHARS = 120_000;
const MAX_THOUGHT_CHARS = 40_000;
// Upstream @deepseek-ai/dsh-acp 0.3.0+ validates inline base64 with a backtracking
// regex that overflows V8's Irregexp stack above ~3,355,435 raw bytes (~3.2 MiB).
// Keep raw inline image payloads safely under 3 MB for affected DSH versions.
const DEFAULT_MAX_IMAGE_BYTES = 3_000_000;
const DSH_VERSION_TIMEOUT_MS = 5_000;
const DSH_VERSION_CACHE_TTL_MS = 60_000;
const INLINE_IMAGE_REGEX_BUG_MIN = { major: 0, minor: 3, patch: 0, prerelease: ["0"] };
// Update once an upstream DSH release fixes CANONICAL_BASE64.test() in @deepseek-ai/dsh-acp.
const INLINE_IMAGE_REGEX_BUG_FIXED = null;
const dshVersionCache = new Map();
const IMAGE_COMPRESS_TIMEOUT_MS = 30_000;
const IMAGE_COMPRESS_MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
const IMAGE_COMPRESS_LADDER = [
  { maxDim: null, quality: 90, ffmpegQ: 3 },
  { maxDim: 2560, quality: 85, ffmpegQ: 5 },
  { maxDim: 2048, quality: 80, ffmpegQ: 7 },
  { maxDim: 1600, quality: 75, ffmpegQ: 9 },
  { maxDim: 1280, quality: 70, ffmpegQ: 12 },
  { maxDim: 1024, quality: 65, ffmpegQ: 15 },
  { maxDim: 800, quality: 55, ffmpegQ: 19 },
];

const SKIP_STAGING_DIRS = new Set([
  "sessions",
  "session",
  "logs",
  "log",
  "cache",
  "tmp",
  "temp",
  "history",
  "data",
  "state",
  "runtime",
]);

const SKIP_STAGING_EXTS = new Set([
  ".db",
  ".db-shm",
  ".db-wal",
  ".sqlite",
  ".sqlite3",
  ".sqlite-shm",
  ".sqlite-wal",
  ".log",
  ".lock",
  ".pid",
  ".sock",
]);

const IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseDshVersion(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!match) return null;
  return {
    raw: match[0],
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.prerelease || [];
  const bPre = b.prerelease || [];
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function resolveDshVersionPolicy(versionInput, options = {}) {
  const parsed =
    typeof versionInput === "string"
      ? parseDshVersion(versionInput)
      : versionInput || null;

  let inlineImageRegexBug = true;
  if (parsed) {
    const atOrAfterMin = compareSemver(parsed, INLINE_IMAGE_REGEX_BUG_MIN) >= 0;
    const beforeFix =
      !INLINE_IMAGE_REGEX_BUG_FIXED ||
      compareSemver(parsed, INLINE_IMAGE_REGEX_BUG_FIXED) < 0;
    inlineImageRegexBug = atOrAfterMin && beforeFix;
  }

  const envRaw =
    options.maxImageBytes !== undefined
      ? options.maxImageBytes
      : process.env.DSH_MAX_IMAGE_BYTES;
  let maxInlineImageBytes;
  if (envRaw !== undefined && envRaw !== "") {
    const parsedLimit = Number(envRaw);
    maxInlineImageBytes =
      Number.isFinite(parsedLimit) && parsedLimit >= 0
        ? Math.floor(parsedLimit)
        : inlineImageRegexBug
          ? DEFAULT_MAX_IMAGE_BYTES
          : 0;
  } else {
    maxInlineImageBytes = inlineImageRegexBug ? DEFAULT_MAX_IMAGE_BYTES : 0;
  }

  return {
    version: parsed ? parsed.raw : null,
    parsed,
    inlineImageRegexBug,
    maxInlineImageBytes,
  };
}

function resolveExecutableFingerprint(command, envPath) {
  let candidate = null;
  if (command.includes(path.sep)) {
    candidate = path.resolve(command);
  } else if (envPath) {
    for (const dir of envPath.split(path.delimiter)) {
      if (!dir) continue;
      const full = path.join(dir, command);
      try {
        if (fs.statSync(full).isFile()) {
          candidate = full;
          break;
        }
      } catch {
        // Continue searching PATH.
      }
    }
  }
  if (!candidate) return null;
  try {
    const real = fs.realpathSync(candidate);
    const stat = fs.statSync(real);
    return `${real}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

export async function detectDshVersion(command, env = process.env, options = {}) {
  const bypassCache = Boolean(options.bypassCache);
  const fingerprint = resolveExecutableFingerprint(command, env?.PATH);
  const cacheKey = fingerprint
    ? `${command}\0${fingerprint}\0${env?.MOCK_DSH_VERSION || ""}`
    : null;
  if (!bypassCache && cacheKey) {
    const cached = dshVersionCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < DSH_VERSION_CACHE_TTL_MS) {
      return cached.parsed;
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(command, ["--version"], {
      env,
      timeout: DSH_VERSION_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    const parsed = parseDshVersion(stdout) || parseDshVersion(stderr);
    if (cacheKey) {
      dshVersionCache.set(cacheKey, { parsed, checkedAt: Date.now() });
    }
    return parsed;
  } catch {
    return null;
  }
}

function resolveMaxImageBytes(override, dshVersion) {
  if (override !== undefined) {
    return Number.isFinite(override) && override >= 0 ? Math.floor(override) : DEFAULT_MAX_IMAGE_BYTES;
  }
  return resolveDshVersionPolicy(dshVersion).maxInlineImageBytes;
}

function hasValidImageMagic(buf, mimeType) {
  if (!Buffer.isBuffer(buf) || buf.byteLength < 12) return false;
  if (mimeType === "image/webp") {
    return (
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  if (mimeType === "image/jpeg") {
    return buf[0] === 0xff && buf[1] === 0xd8;
  }
  return true;
}

function runBinaryWithStdin(cmd, args, inputBuf, timeoutMs = IMAGE_COMPRESS_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    let child;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      finish(err);
      return;
    }

    const stdoutChunks = [];
    let stdoutBytes = 0;
    const stderrChunks = [];

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      finish(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > IMAGE_COMPRESS_MAX_OUTPUT_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
        finish(new Error(`${cmd} output exceeded ${IMAGE_COMPRESS_MAX_OUTPUT_BYTES} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk);
    });

    child.on("error", (err) => finish(err));

    child.on("close", (code, signal) => {
      if (code === 0) {
        finish(null, Buffer.concat(stdoutChunks, stdoutBytes));
      } else {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        const err = new Error(
          `${cmd} exited with code=${code}, signal=${signal}${stderrText ? `: ${stderrText}` : ""}`
        );
        err.exitCode = code;
        finish(err);
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits before consuming all stdin.
    });
    if (inputBuf) {
      child.stdin.end(inputBuf);
    } else {
      child.stdin.end();
    }
  });
}

async function compressWithImageMagick(cmd, format, mimeType, rawBytes, step) {
  const args = ["-[0]", "-auto-orient", "-strip", "-colorspace", "sRGB", "-depth", "8"];
  if (format === "jpeg") {
    args.push("-background", "white", "-alpha", "remove", "-alpha", "off");
  }
  if (step.maxDim) {
    args.push("-resize", `${step.maxDim}x${step.maxDim}>`);
  }
  args.push("-quality", String(step.quality), `${format}:-`);
  const out = await runBinaryWithStdin(cmd, args, rawBytes);
  if (!hasValidImageMagic(out, mimeType)) {
    throw new Error(`${cmd} produced invalid ${mimeType} output`);
  }
  return out;
}

async function compressWithFfmpeg(rawBytes, step) {
  const args = ["-v", "error", "-i", "pipe:0", "-frames:v", "1"];
  if (step.maxDim) {
    args.push(
      "-vf",
      `scale='min(${step.maxDim},iw)':'min(${step.maxDim},ih)':force_original_aspect_ratio=decrease`
    );
  }
  args.push("-f", "mjpeg", "-q:v", String(step.ffmpegQ), "pipe:1");
  const out = await runBinaryWithStdin("ffmpeg", args, rawBytes);
  if (!hasValidImageMagic(out, "image/jpeg")) {
    throw new Error("ffmpeg produced invalid image/jpeg output");
  }
  return out;
}

async function compressWithSips(absPath, step) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-img-"));
  const outPath = path.join(tempDir, "out.jpg");
  try {
    const args = ["-s", "format", "jpeg", "-s", "formatOptions", String(step.quality)];
    if (step.maxDim) {
      args.push("-Z", String(step.maxDim));
    }
    args.push(absPath, "--out", outPath);
    await execFileAsync("sips", args, { timeout: IMAGE_COMPRESS_TIMEOUT_MS });
    const out = fs.readFileSync(outPath);
    if (!hasValidImageMagic(out, "image/jpeg")) {
      throw new Error("sips produced invalid image/jpeg output");
    }
    return out;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

async function compressImageToLimit(absPath, rawBytes, maxBytes) {
  const backends = [
    {
      cmd: "magick",
      mimeType: "image/webp",
      encode: (step) => compressWithImageMagick("magick", "webp", "image/webp", rawBytes, step),
    },
    {
      cmd: "magick",
      mimeType: "image/jpeg",
      encode: (step) => compressWithImageMagick("magick", "jpeg", "image/jpeg", rawBytes, step),
    },
    {
      cmd: "convert",
      mimeType: "image/webp",
      encode: (step) => compressWithImageMagick("convert", "webp", "image/webp", rawBytes, step),
    },
    {
      cmd: "convert",
      mimeType: "image/jpeg",
      encode: (step) => compressWithImageMagick("convert", "jpeg", "image/jpeg", rawBytes, step),
    },
    {
      cmd: "ffmpeg",
      mimeType: "image/jpeg",
      encode: (step) => compressWithFfmpeg(rawBytes, step),
    },
    {
      cmd: "sips",
      mimeType: "image/jpeg",
      encode: (step) => compressWithSips(absPath, step),
    },
  ];

  const missingCmds = new Set();
  let anyToolRan = false;
  let smallestBytes = null;
  let lastError = null;

  for (const backend of backends) {
    if (missingCmds.has(backend.cmd)) continue;
    for (const step of IMAGE_COMPRESS_LADDER) {
      try {
        const out = await backend.encode(step);
        anyToolRan = true;
        if (smallestBytes === null || out.byteLength < smallestBytes) {
          smallestBytes = out.byteLength;
        }
        if (out.byteLength <= maxBytes) {
          return { data: out, mimeType: backend.mimeType };
        }
      } catch (err) {
        if (err?.code === "ENOENT") {
          missingCmds.add(backend.cmd);
        } else {
          lastError = err;
        }
        break;
      }
    }
  }

  if (!anyToolRan) {
    throw new Error(
      `Image ${absPath} is ${rawBytes.byteLength} bytes, which exceeds the safe ACP inline-image limit (${maxBytes} bytes; upstream dsh-acp overflows V8's regex stack above ~3.2 MiB). Automatic compression could not run because no supported image tool (magick, convert, ffmpeg, sips) was found${lastError ? ` (last error: ${lastError.message})` : ""}. Resize or re-encode the image under ${maxBytes} bytes and retry.`
    );
  }

  throw new Error(
    `Image ${absPath} is ${rawBytes.byteLength} bytes and could not be compressed under the safe ACP inline-image limit (${maxBytes} bytes; smallest output was ${smallestBytes} bytes). Resize or re-encode the image manually and retry.`
  );
}

export async function loadImageContentBlocks(imagePaths, options = {}) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) return [];
  const maxImageBytes = resolveMaxImageBytes(options.maxImageBytes, options.dshVersion);
  const blocks = [];
  for (const rawPath of imagePaths) {
    const absPath = path.resolve(String(rawPath));
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new Error(`Image file does not exist: ${absPath}`);
    }
    const ext = path.extname(absPath).toLowerCase();
    let mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new Error(
        `Unsupported image format '${ext}' for ${absPath}. Supported: ${Object.keys(IMAGE_MIME_BY_EXT).join(", ")}`
      );
    }
    let rawBytes = fs.readFileSync(absPath);
    if (maxImageBytes > 0 && rawBytes.byteLength > maxImageBytes) {
      const compressed = await compressImageToLimit(absPath, rawBytes, maxImageBytes);
      rawBytes = compressed.data;
      mimeType = compressed.mimeType;
    }
    blocks.push({ type: "image", mimeType, data: rawBytes.toString("base64") });
  }
  return blocks;
}

function getConfigOption(configOptions, id) {
  if (!Array.isArray(configOptions)) return null;
  return configOptions.find((opt) => opt && opt.id === id) || null;
}

function parseModelSelectionValue(rawValue) {
  if (typeof rawValue !== "string") return null;
  try {
    const parsed = JSON.parse(rawValue);
    if (Array.isArray(parsed) && parsed.length === 2) {
      return { provider: String(parsed[0]), model: String(parsed[1]) };
    }
  } catch {
    // Non-tuple model value.
  }
  return { model: rawValue };
}

function collectModelValues(modelOption) {
  const values = new Set();
  if (!modelOption || !Array.isArray(modelOption.options)) return values;
  for (const item of modelOption.options) {
    if (Array.isArray(item?.options)) {
      for (const sub of item.options) {
        if (typeof sub?.value === "string") values.add(sub.value);
      }
    } else if (typeof item?.value === "string") {
      values.add(item.value);
    }
  }
  return values;
}

function truncateTail(str, maxChars) {
  if (str.length <= maxChars) return str;
  return `[...truncated ${str.length - maxChars} chars...]\n` + str.slice(-maxChars);
}

function formatPreview(raw, maxChars = 240) {
  if (raw === undefined || raw === null) return "";
  let text;
  if (typeof raw === "string") {
    text = raw;
  } else {
    try {
      text = JSON.stringify(raw);
    } catch {
      text = String(raw);
    }
  }
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function parseExtraArgs(raw) {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map(String);
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

/**
 * Resolve the user's live dsh config directory without mutating it.
 */
export function resolveSourceDshHome() {
  if (process.env.DSH_SOURCE_HOME) {
    return process.env.DSH_SOURCE_HOME;
  }
  if (process.env.DSH_HOME) {
    return process.env.DSH_HOME;
  }
  const xdgDefault = path.join(os.homedir(), ".config", "dsh");
  if (fs.existsSync(xdgDefault)) {
    return xdgDefault;
  }
  const legacyDefault = path.join(os.homedir(), ".dsh");
  if (fs.existsSync(legacyDefault)) {
    return legacyDefault;
  }
  return xdgDefault;
}

function copyFilteredDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_STAGING_DIRS.has(entry.name.toLowerCase())) continue;
      copyFilteredDir(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_STAGING_EXTS.has(ext)) continue;
      try {
        fs.copyFileSync(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
      } catch {
        // Ignore unreadable transient files during staging.
      }
    }
  }
}

/**
 * Provision an isolated temporary DSH_HOME containing read-only copies of
 * top-level config/credential files and profiles (never live session state).
 */
export function provisionIsolatedDshHome(sourceHome) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-home-"));
  try {
    fs.chmodSync(tempDir, 0o700);
  } catch {
    // Best-effort permission tightening.
  }

  if (!sourceHome || !fs.existsSync(sourceHome)) {
    return tempDir;
  }

  let entries;
  try {
    entries = fs.readdirSync(sourceHome, { withFileTypes: true });
  } catch {
    return tempDir;
  }

  for (const entry of entries) {
    const srcPath = path.join(sourceHome, entry.name);
    const dstPath = path.join(tempDir, entry.name);
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_STAGING_EXTS.has(ext)) continue;
      if (
        ext === ".yaml" ||
        ext === ".yml" ||
        ext === ".json" ||
        ext === ".toml" ||
        entry.name.includes("credential") ||
        entry.name.includes("settings") ||
        entry.name.includes("config") ||
        entry.name.includes("auth")
      ) {
        try {
          fs.copyFileSync(srcPath, dstPath);
        } catch {
          // Ignore unreadable files.
        }
      }
    } else if (entry.isDirectory() && entry.name === "profiles") {
      copyFilteredDir(srcPath, dstPath);
    }
  }

  return tempDir;
}

function extractTextFromContent(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join("");
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextFromContent(content.content);
  }
  return "";
}

function isReadOnlyToolRequest(params) {
  const toolCall = params?.toolCall || {};
  const kind = String(toolCall.kind || "").toLowerCase();
  const title = String(toolCall.title || toolCall.name || "").toLowerCase();
  if (kind === "read" || kind === "search" || kind === "fetch" || kind === "think") {
    return true;
  }
  if (
    kind === "edit" ||
    kind === "write" ||
    kind === "delete" ||
    kind === "execute" ||
    kind === "move"
  ) {
    return false;
  }
  return /^(read|list|search|grep|find|glob|inspect|view|get)(?:\b|_|-)/.test(title);
}

function selectPermissionOutcome(params, mode) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const findByKind = (kinds) =>
    options.find((opt) => kinds.includes(String(opt?.kind || "").toLowerCase()));
  const findByIdRegex = (re) =>
    options.find((opt) => re.test(String(opt?.optionId || opt?.id || "")));

  const shouldAllow =
    mode === "auto_allow" || (mode === "read_only" && isReadOnlyToolRequest(params));

  if (shouldAllow) {
    const picked =
      findByKind(["allow_always", "allow_once"]) ||
      findByIdRegex(/allow/i) ||
      options[0];
    if (picked && (picked.optionId || picked.id)) {
      return {
        outcome: {
          outcome: "selected",
          optionId: picked.optionId || picked.id,
        },
        decision: "allowed",
        optionId: picked.optionId || picked.id,
      };
    }
  } else {
    const picked =
      findByKind(["reject_once", "reject_always"]) || findByIdRegex(/reject|deny/i);
    if (picked && (picked.optionId || picked.id)) {
      return {
        outcome: {
          outcome: "selected",
          optionId: picked.optionId || picked.id,
        },
        decision: "denied",
        optionId: picked.optionId || picked.id,
      };
    }
  }

  return {
    outcome: { outcome: "cancelled" },
    decision: "cancelled",
    optionId: null,
  };
}

async function collectGitSummary(cwd) {
  try {
    const { stdout: statusOut } = await execFileAsync(
      "git",
      ["-c", "color.ui=never", "status", "--short"],
      { cwd, timeout: 5000 }
    );
    const { stdout: diffStatOut } = await execFileAsync(
      "git",
      ["-c", "color.ui=never", "diff", "--stat"],
      { cwd, timeout: 5000 }
    );
    return {
      is_git_repo: true,
      status_short: statusOut.trim(),
      diff_stat: diffStatOut.trim(),
    };
  } catch {
    return { is_git_repo: false };
  }
}

class AcpSession {
  constructor(options) {
    this.id = `dsh_${crypto.randomBytes(6).toString("hex")}`;
    this.label = options.label || "";
    this.cwd = path.resolve(options.cwd);
    this.permissionMode = options.permissionMode || "auto_allow";
    this.command = options.command || process.env.DSH_COMMAND || "dsh";
    this.profile = options.profile || process.env.DSH_ACP_PROFILE || "acp";
    this.patchPath = options.patchPath || process.env.DSH_ACP_PATCH || "";
    this.requestedProvider =
      options.provider ?? process.env.DSH_DEFAULT_PROVIDER ?? "deepseek-official";
    this.requestedModel =
      options.model ?? process.env.DSH_DEFAULT_MODEL ?? "deepseek-flash";
    this.requestedReasoningEffort =
      options.reasoningEffort ?? process.env.DSH_DEFAULT_REASONING_EFFORT ?? "max";
    this.isolateHome = options.isolateHome !== false;
    this.extraEnv = options.env || {};
    this.createdAt = new Date().toISOString();
    this.lastActivityMs = Date.now();

    this.isolatedHomeDir = null;
    this.proc = null;
    this.rl = null;
    this.nextRpcId = 1;
    this.pendingRpc = new Map();
    this.stderrLines = [];

    this.acpSessionId = null;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.dshVersionInfo = null;
    this.dshPolicy = resolveDshVersionPolicy(null);
    this.configOptions = [];
    this.contextUsage = null;
    this.state = "starting"; // starting | idle | running | closed | error
    this.exitInfo = null;

    this.turns = [];
    this.activeTurn = null;
    this.activeTurnWaiters = new Set();
    this.startingPrompt = false;
  }

  async start(initTimeoutMs = 30_000) {
    if (!fs.existsSync(this.cwd) || !fs.statSync(this.cwd).isDirectory()) {
      throw new Error(`Working directory does not exist or is not a directory: ${this.cwd}`);
    }

    const env = { ...process.env, ...this.extraEnv };
    if (this.isolateHome) {
      const sourceHome = resolveSourceDshHome();
      this.isolatedHomeDir = provisionIsolatedDshHome(sourceHome);
      env.DSH_HOME = this.isolatedHomeDir;
    }

    const versionProbe = detectDshVersion(this.command, env, {
      bypassCache: Object.keys(this.extraEnv).length > 0,
    });

    const args = ["--profile", this.profile];
    if (this.patchPath) {
      args.push("--patch", this.patchPath);
    }
    args.push(...parseExtraArgs(process.env.DSH_EXTRA_ARGS));

    try {
      this.proc = spawn(this.command, args, {
        cwd: this.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.cleanupTempHome();
      throw new Error(`Failed to spawn '${this.command}': ${err.message}`);
    }

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line) continue;
        this.stderrLines.push(line);
        if (this.stderrLines.length > MAX_STDERR_LINES) {
          this.stderrLines.shift();
        }
      }
    });

    this.proc.on("error", (err) => {
      this.state = "error";
      this.exitInfo = { error: err.message };
      this.rejectAllPending(new Error(`dsh process error: ${err.message}`));
      this.finishActiveTurn("error", `dsh process error: ${err.message}`);
    });

    this.proc.on("close", (code, signal) => {
      if (this.state !== "closed") {
        this.state = code === 0 ? "closed" : "error";
      }
      this.exitInfo = { code, signal };
      const tail = this.stderrLines.slice(-15).join("\n");
      const reason = `dsh ACP process exited (code=${code}, signal=${signal})${tail ? `:\n${tail}` : ""}`;
      this.rejectAllPending(new Error(reason));
      if (this.activeTurn && this.activeTurn.status === "running") {
        this.finishActiveTurn("error", reason);
      }
      this.cleanupTempHome();
    });

    this.rl = readline.createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.stderrLines.push(`[non-json stdout] ${trimmed}`);
        if (this.stderrLines.length > MAX_STDERR_LINES) {
          this.stderrLines.shift();
        }
        return;
      }
      this.handleAcpMessage(msg);
    });

    try {
      const initResult = await this.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: {
            name: "antigravity-dsh-mcp",
            version: "1.0.1",
          },
          clientCapabilities: {
            fs: {
              readTextFile: false,
              writeTextFile: false,
            },
            terminal: false,
          },
        },
        initTimeoutMs
      );
      this.agentInfo = initResult?.agentInfo || null;
      this.agentCapabilities = initResult?.agentCapabilities || initResult?.capabilities || null;
      const probedVersion = await versionProbe;
      // Do not fall back to agentInfo.version because dsh-acp hardcodes "0.0.1".
      this.dshVersionInfo = probedVersion;
      this.dshPolicy = resolveDshVersionPolicy(this.dshVersionInfo);

      const sessionResult = await this.sendRequest(
        "session/new",
        {
          cwd: this.cwd,
          mcpServers: [],
        },
        initTimeoutMs
      );
      if (!sessionResult?.sessionId) {
        throw new Error(`ACP session/new did not return a sessionId: ${JSON.stringify(sessionResult)}`);
      }
      this.acpSessionId = sessionResult.sessionId;
      this.configOptions = Array.isArray(sessionResult.configOptions)
        ? sessionResult.configOptions
        : [];
      await this.applyInitialConfigOptions(initTimeoutMs);
      this.state = "idle";
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async setConfigOption(configId, value, timeoutMs = 15_000) {
    const res = await this.sendRequest(
      "session/set_config_option",
      {
        sessionId: this.acpSessionId,
        configId,
        value,
      },
      timeoutMs
    );
    if (Array.isArray(res?.configOptions)) {
      this.configOptions = res.configOptions;
    }
    return this.configOptions;
  }

  async applyInitialConfigOptions(timeoutMs) {
    if (!Array.isArray(this.configOptions) || this.configOptions.length === 0) {
      return;
    }

    const modelOption = getConfigOption(this.configOptions, "model");
    if (modelOption && this.requestedProvider && this.requestedModel) {
      const targetValue = JSON.stringify([this.requestedProvider, this.requestedModel]);
      if (modelOption.currentValue !== targetValue) {
        const deadline = Date.now() + 4000;
        let applied = false;
        let lastErr = null;
        while (Date.now() <= deadline && !applied) {
          try {
            await this.setConfigOption("model", targetValue, timeoutMs);
            applied = true;
          } catch (err) {
            lastErr = err;
            const currentValues = collectModelValues(
              getConfigOption(this.configOptions, "model")
            );
            if (currentValues.has(targetValue)) break;
            await sleep(400);
          }
        }
        if (!applied && lastErr) {
          throw lastErr;
        }
      }
    }

    const effortOption = getConfigOption(this.configOptions, "reasoning_effort");
    if (
      effortOption &&
      this.requestedReasoningEffort &&
      effortOption.currentValue !== this.requestedReasoningEffort
    ) {
      await this.setConfigOption(
        "reasoning_effort",
        this.requestedReasoningEffort,
        timeoutMs
      );
    }
  }

  writeJson(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("dsh ACP stdin is closed");
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  sendRequest(method, params, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      const id = this.nextRpcId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingRpc.delete(id);
          reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  sendNotification(method, params) {
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  rejectAllPending(err) {
    for (const [, pending] of this.pendingRpc) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRpc.clear();
  }

  handleAcpMessage(msg) {
    // 1. Response to our outgoing JSON-RPC request
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pendingRpc.get(msg.id);
      if (!pending) return;
      this.pendingRpc.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const errMsg = msg.error.message || JSON.stringify(msg.error);
        pending.reject(new Error(`ACP error (${pending.method}, code ${msg.error.code}): ${errMsg}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Notification from Agent (no id)
    if (msg.method && msg.id === undefined) {
      if (msg.method === "session/update") {
        this.handleSessionUpdate(msg.params);
      }
      return;
    }

    // 3. Server-initiated request from Agent (has both id and method)
    if (msg.method && msg.id !== undefined) {
      this.handleAgentRequest(msg);
    }
  }

  handleSessionUpdate(params) {
    const turn = this.activeTurn;
    const update = params?.update || params || {};
    const kind = String(update.sessionUpdate || update.type || "");
    this.lastActivityMs = Date.now();

    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
      return;
    }

    if (kind === "usage_update") {
      const used = Number(update.used);
      const size = Number(update.size);
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
        this.contextUsage = {
          used,
          size,
          percent: Number(((used / size) * 100).toFixed(1)),
          updated_at: new Date().toISOString(),
        };
        if (turn) turn.contextUsage = this.contextUsage;
      }
      return;
    }

    if (!turn) return;
    turn.lastEventAt = new Date().toISOString();

    if (
      kind === "agent_message_chunk" ||
      kind === "agent_output" ||
      kind === "message_chunk"
    ) {
      const text = extractTextFromContent(update.content ?? update.text ?? update.delta);
      if (text) {
        turn.output = truncateTail(turn.output + text, MAX_OUTPUT_CHARS);
      }
    } else if (kind === "agent_thought_chunk" || kind === "thought_chunk") {
      const text = extractTextFromContent(update.content ?? update.text ?? update.delta);
      if (text) {
        turn.thoughts = truncateTail(turn.thoughts + text, MAX_THOUGHT_CHARS);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const nowIso = new Date().toISOString();
      const status = update.status || "";
      const inputPreview =
        update.rawInput !== undefined ? formatPreview(update.rawInput, 240) : "";
      const toolEvent = {
        event: kind,
        toolCallId: update.toolCallId || update.id || null,
        title: update.title || update.name || "",
        kind: update.kind || "",
        status,
        startedAt: kind === "tool_call" ? nowIso : "",
        finishedAt: status === "completed" || status === "failed" ? nowIso : "",
        inputPreview,
      };
      const existingIdx = toolEvent.toolCallId
        ? turn.toolEvents.findIndex((e) => e.toolCallId === toolEvent.toolCallId)
        : -1;
      if (existingIdx >= 0) {
        const existing = turn.toolEvents[existingIdx];
        const merged = {
          ...existing,
          ...Object.fromEntries(
            Object.entries(toolEvent).filter(([, v]) => v !== "" && v !== null)
          ),
        };
        if (existing.startedAt) merged.startedAt = existing.startedAt;
        if (!inputPreview && existing.inputPreview) merged.inputPreview = existing.inputPreview;
        if ((status === "completed" || status === "failed") && !existing.finishedAt) {
          merged.finishedAt = nowIso;
        } else if (existing.finishedAt && status !== "completed" && status !== "failed") {
          merged.finishedAt = existing.finishedAt;
        }
        turn.toolEvents[existingIdx] = merged;
      } else {
        const cleanEvent = Object.fromEntries(
          Object.entries(toolEvent).filter(([k, v]) =>
            k === "toolCallId" || k === "title" || k === "kind" || k === "status" || k === "event"
              ? true
              : v !== "" && v !== null
          )
        );
        if (!cleanEvent.startedAt) cleanEvent.startedAt = nowIso;
        turn.toolEvents.push(cleanEvent);
        if (turn.toolEvents.length > MAX_TOOL_EVENTS) {
          turn.toolEvents.shift();
        }
      }
    } else if (kind === "plan") {
      turn.plan = update.entries || update.plan || update;
    }
  }

  handleAgentRequest(msg) {
    if (msg.method === "session/request_permission") {
      const rawToolCall = msg.params?.toolCall || {};
      const recordedToolCall =
        !rawToolCall.title &&
        !rawToolCall.name &&
        rawToolCall.toolCallId &&
        this.activeTurn
          ? this.activeTurn.toolEvents.find((e) => e.toolCallId === rawToolCall.toolCallId)
          : null;
      const effectiveParams = recordedToolCall
        ? {
            ...msg.params,
            toolCall: {
              ...rawToolCall,
              title: recordedToolCall.title || "",
              kind: rawToolCall.kind || recordedToolCall.kind || "",
            },
          }
        : msg.params;
      const { outcome, decision, optionId } = selectPermissionOutcome(
        effectiveParams,
        this.permissionMode
      );
      if (this.activeTurn) {
        this.activeTurn.permissionDecisions.push({
          title:
            effectiveParams?.toolCall?.title ||
            effectiveParams?.toolCall?.name ||
            rawToolCall.toolCallId ||
            "permission",
          kind: effectiveParams?.toolCall?.kind || "",
          decision,
          optionId,
        });
      }
      try {
        this.writeJson({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome },
        });
      } catch {
        // Ignore write failure on dying stream.
      }
      return;
    }

    // Explicitly reject unsupported client capabilities so the agent never stalls.
    try {
      this.writeJson({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32601,
          message: `Client method not supported by dsh_mcp bridge: ${msg.method}`,
        },
      });
    } catch {
      // Ignore write failure on dying stream.
    }
  }

  async startPrompt(promptText, imagePaths = []) {
    if (this.state === "closed" || this.state === "error") {
      throw new Error(`Session ${this.id} is not active (state=${this.state})`);
    }
    if (this.startingPrompt || (this.activeTurn && this.activeTurn.status === "running")) {
      const turnLabel = this.activeTurn?.turnId ? ` (${this.activeTurn.turnId})` : "";
      throw new Error(
        `Session ${this.id} already has a running turn${turnLabel}. Call dsh_wait, dsh_status, or dsh_cancel first.`
      );
    }
    if (
      Array.isArray(imagePaths) &&
      imagePaths.length > 0 &&
      this.agentCapabilities?.promptCapabilities?.image === false
    ) {
      throw new Error(
        "Active dsh ACP session reports promptCapabilities.image=false. Ensure the ACP profile is configured with a vision-capable model such as deepseek-flash."
      );
    }

    this.startingPrompt = true;
    let imageBlocks;
    try {
      imageBlocks = await loadImageContentBlocks(imagePaths, {
        dshVersion: this.dshVersionInfo,
      });
      if (this.state === "closed" || this.state === "error") {
        throw new Error(`Session ${this.id} is not active (state=${this.state})`);
      }

      const turn = {
        turnId: `turn_${this.turns.length + 1}`,
        prompt: promptText,
        imageCount: imageBlocks.length,
        status: "running", // running | completed | cancelled | error
        startedAt: new Date().toISOString(),
        startedMs: Date.now(),
        finishedAt: null,
        lastEventAt: new Date().toISOString(),
        stopReason: null,
        error: null,
        output: "",
        thoughts: "",
        toolEvents: [],
        permissionDecisions: [],
        plan: null,
        contextUsage: null,
      };

      this.turns.push(turn);
      this.activeTurn = turn;
      this.state = "running";
      this.lastActivityMs = Date.now();

      const promptBlocks = [{ type: "text", text: promptText }, ...imageBlocks];

      this.sendRequest("session/prompt", {
        sessionId: this.acpSessionId,
        prompt: promptBlocks,
      })
        .then((result) => {
          const stopReason = result?.stopReason || "end_turn";
          const status = stopReason === "cancelled" ? "cancelled" : "completed";
          this.finishActiveTurn(status, null, stopReason);
        })
        .catch((err) => {
          this.finishActiveTurn("error", err.message);
        });

      return turn;
    } finally {
      this.startingPrompt = false;
    }
  }

  finishActiveTurn(status, errorMessage = null, stopReason = null) {
    const turn = this.activeTurn;
    if (!turn || turn.status !== "running") return;
    turn.status = status;
    turn.finishedAt = new Date().toISOString();
    turn.stopReason = stopReason;
    turn.error = errorMessage;
    this.lastActivityMs = Date.now();
    if (this.state === "running") {
      this.state = "idle";
    }
    for (const resolve of this.activeTurnWaiters) {
      resolve(turn);
    }
    this.activeTurnWaiters.clear();
  }

  async waitForTurn(waitSeconds = 60) {
    const turn = this.activeTurn;
    if (!turn) {
      return null;
    }
    if (turn.status !== "running" || waitSeconds <= 0) {
      return turn;
    }
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.activeTurnWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitSeconds * 1000);
      this.activeTurnWaiters.add(done);
    });
    return turn;
  }

  cancelActiveTurn() {
    if (!this.activeTurn || this.activeTurn.status !== "running") {
      return false;
    }
    try {
      this.sendNotification("session/cancel", {
        sessionId: this.acpSessionId,
      });
    } catch {
      return false;
    }
    return true;
  }

  async snapshot(includeGit = false, options = {}) {
    const turn = this.activeTurn;
    const elapsedSeconds = turn
      ? Number(
          (
            ((turn.finishedAt ? Date.parse(turn.finishedAt) : Date.now()) - turn.startedMs) /
            1000
          ).toFixed(1)
        )
      : 0;

    const modelOption = getConfigOption(this.configOptions, "model");
    const effortOption = getConfigOption(this.configOptions, "reasoning_effort");

    const result = {
      session_id: this.id,
      acp_session_id: this.acpSessionId,
      label: this.label || undefined,
      cwd: this.cwd,
      state: this.state,
      permission_mode: this.permissionMode,
      isolated_home: this.isolateHome,
      created_at: this.createdAt,
      last_activity_at: new Date(this.lastActivityMs).toISOString(),
      model: modelOption ? parseModelSelectionValue(modelOption.currentValue) : undefined,
      reasoning_effort: effortOption ? effortOption.currentValue : undefined,
      image_prompts_supported:
        this.agentCapabilities?.promptCapabilities?.image ?? undefined,
      dsh_version: this.dshPolicy.version || undefined,
      max_inline_image_bytes: this.dshPolicy.maxInlineImageBytes || undefined,
      context_usage: this.contextUsage || undefined,
      turn_count: this.turns.length,
      agent_info: this.agentInfo || undefined,
      exit_info: this.exitInfo || undefined,
      current_turn: turn
        ? {
            turn_id: turn.turnId,
            status: turn.status,
            stop_reason: turn.stopReason,
            error: turn.error,
            elapsed_seconds: elapsedSeconds,
            last_event_at: turn.lastEventAt,
            output: turn.output,
            thoughts_tail: turn.thoughts ? truncateTail(turn.thoughts, 4000) : undefined,
            tool_events: turn.toolEvents,
            permission_decisions: turn.permissionDecisions,
          }
        : null,
      stderr_tail: this.stderrLines.length ? this.stderrLines.slice(-25) : undefined,
    };

    if (options.includeTurns) {
      result.turns = this.turns.slice(-25).map((t) => ({
        turn_id: t.turnId,
        prompt_preview: formatPreview(t.prompt, 240),
        image_count: t.imageCount || 0,
        status: t.status,
        stop_reason: t.stopReason,
        error: t.error,
        started_at: t.startedAt,
        finished_at: t.finishedAt,
        elapsed_seconds: Number(
          (((t.finishedAt ? Date.parse(t.finishedAt) : Date.now()) - t.startedMs) / 1000).toFixed(1)
        ),
        tool_count: t.toolEvents.length,
        context_usage: t.contextUsage || undefined,
      }));
    }

    if (includeGit && (!turn || turn.status !== "running")) {
      result.git = await collectGitSummary(this.cwd);
    }

    return result;
  }

  cleanupTempHome() {
    if (!this.isolatedHomeDir) return;
    const dir = this.isolatedHomeDir;
    this.isolatedHomeDir = null;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  async close() {
    this.state = "closed";
    if (this.activeTurn && this.activeTurn.status === "running") {
      this.cancelActiveTurn();
      this.finishActiveTurn("cancelled", "Session closed");
    }
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      try {
        this.proc.stdin?.end();
      } catch {
        // Ignore.
      }
      this.proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            this.proc?.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          resolve();
        }, 1500);
        this.proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.cleanupTempHome();
  }
}

export class AcpSessionManager {
  constructor(options = {}) {
    this.sessions = new Map();
    const envReapMs = Number(process.env.DSH_REAP_INTERVAL_MS);
    const envIdleMin = Number(process.env.DSH_SESSION_IDLE_TTL_MINUTES);
    this.reapIntervalMs =
      options.reapIntervalMs ??
      (Number.isFinite(envReapMs) && envReapMs >= 0 ? envReapMs : 30_000);
    this.idleTtlMs =
      options.idleTtlMs ??
      (Number.isFinite(envIdleMin) && envIdleMin >= 0
        ? envIdleMin * 60_000
        : 30 * 60_000);
    this.reapTimer = null;
    if (this.reapIntervalMs > 0) {
      this.reapTimer = setInterval(() => {
        this.reapOrphans().catch(() => {});
      }, this.reapIntervalMs);
      this.reapTimer.unref();
    }
  }

  async reapOrphans() {
    const now = Date.now();
    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      const cwdGone = !fs.existsSync(session.cwd);
      const idleExpired =
        this.idleTtlMs > 0 &&
        session.state !== "running" &&
        now - session.lastActivityMs >= this.idleTtlMs;
      if (cwdGone || idleExpired) {
        this.sessions.delete(sessionId);
        try {
          await session.close();
        } catch {
          // Best-effort cleanup of orphaned session.
        }
      }
    }
  }

  async createSession(options) {
    const session = new AcpSession(options);
    await session.start(options.initTimeoutMs || 30_000);
    this.sessions.set(session.id, session);
    return session;
  }

  getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown dsh session_id: ${sessionId}`);
    }
    return session;
  }

  async listSnapshots(options = {}) {
    const out = [];
    for (const session of this.sessions.values()) {
      out.push(await session.snapshot(Boolean(options.includeGit), options));
    }
    return out;
  }

  async closeSession(sessionId) {
    const session = this.getSession(sessionId);
    await session.close();
    this.sessions.delete(sessionId);
    return { closed: true, session_id: sessionId };
  }

  async closeAll() {
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    const closing = [];
    for (const session of this.sessions.values()) {
      closing.push(session.close());
    }
    await Promise.allSettled(closing);
    this.sessions.clear();
  }
}
