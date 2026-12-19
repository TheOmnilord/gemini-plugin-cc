// Runs Google's Antigravity CLI (agy) headless for the companion and reads its
// stream-json events into the same run shape as the Gemini CLI runner.
//
// Every run uses a private agy profile in the plugin's data folder. agy keeps
// its settings, custom agents, hooks and conversations under the home folder,
// so the companion points USERPROFILE and HOME at that profile. The sign-in
// lives in the OS keyring, so it carries over from the user's own agy.
//
// The profile holds:
// - a global rule (.gemini/GEMINI.md) with Gemini's instructions. Runs use
//   agy's default agent, not a custom one: since November 2026 agy bills a
//   conversation run with --agent at a higher quota rate (antigravity-cli
//   issue 1890). The default agent has more tools (shell, subagents,
//   workflows, timers); the settings and the guard refuse them;
// - the gemini-cc agent that plugin 0.3.28 and older ran on. agy keeps a
//   resumed conversation on the agent that started it, so the file stays;
// - settings that deny shell commands, browser actions and MCP tools;
// - a PreToolUse hook (agy-guard.mjs) that checks every tool call: it allows
//   only file reading, file edits and web tools, blocks edits in read-only
//   runs and keeps them inside the repository otherwise, because headless agy
//   would approve file writes anywhere on disk.
//
// The prompt goes in on stdin as one stream-json message, so its size is not
// limited by the command line.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { GeminiUnavailableError } from "./gemini.mjs";
import { repositoryFilesBlock } from "./git.mjs";
import { dataRoot } from "./jobs.mjs";
import { killProcessTree, runCommand } from "./proc.mjs";
import { installedPluginVersion, isNewerVersion } from "./release.mjs";

// Gemini 4 Neon (agy 1.5.11, November 2026): in adversarial reviews of this
// plugin's own 0.3.24 change, neon-high found 8 and 9 of the confirmed
// problems against 0 and 6 for gemini-4-hydrogen-high, in about twice the
// time, and neon-xhigh (pro) the most.
export const DEFAULT_AGY_MODEL = "gemini-4-neon-high";
export const AGY_INSTALL_COMMAND =
  process.platform === "win32"
    ? "irm https://antigravity.google/cli/install.ps1 | iex"
    : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
// The same installer as a command line for the Bash tool (Git Bash on Windows).
export const AGY_INSTALL_SHELL_COMMAND =
  process.platform === "win32"
    ? 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"'
    : AGY_INSTALL_COMMAND;
export const AGY_SIGN_IN_STEP = "Sign in once: open a terminal, run `agy`, sign in with your Google account in the browser, then type `/exit`.";
export const MODEL_ALIASES = {
  auto: DEFAULT_AGY_MODEL,
  // As of agy 1.6.0 (December 2026) the model list no longer includes Gemini
  // 3.8 Flash or Gemini 4 Argon, and adds Gemini Helium, which the flash
  // aliases now name (at the effort they had).
  flash: "gemini-helium-medium",
  "flash-high": "gemini-helium-high",
  "flash-low": "gemini-helium-low",
  "flash-lite": "gemini-helium-low",
  helium: "gemini-helium-high",
  "helium-xhigh": "gemini-helium-xhigh",
  "helium-medium": "gemini-helium-medium",
  "helium-low": "gemini-helium-low",
  hydrogen: "gemini-4-hydrogen-high",
  "hydrogen-xhigh": "gemini-4-hydrogen-xhigh",
  "hydrogen-medium": "gemini-4-hydrogen-medium",
  "hydrogen-low": "gemini-4-hydrogen-low",
  carbon: "gemini-4-carbon-high",
  "carbon-medium": "gemini-4-carbon-medium",
  "carbon-low": "gemini-4-carbon-low",
  // Gemini 4 Neon appeared in agy 1.5.11 (not in its changelog).
  neon: "gemini-4-neon-high",
  "neon-xhigh": "gemini-4-neon-xhigh",
  "neon-medium": "gemini-4-neon-medium",
  "neon-low": "gemini-4-neon-low",
  // Orchestrators hand parts of a run to other models; Google AI Ultra only.
  // agy 1.5.8 names gemini-pro-orchestrator "Orchestrator (Carbon)"; 1.5.11
  // adds a Neon-led one. The Argon-led one is no longer listed as of 1.6.0.
  orchestrator: "gemini-pro-orchestrator",
  "orchestrator-neon": "gemini-pro-orchestrator-neon",
  // pro names the most thorough model that answers reliably, for adversarial
  // reviews. Gemini 4 Carbon is Google's strongest, but through agy (1.5.5 to
  // 1.5.7) carbon-high still timed out on some requests and took minutes on
  // others, so it is offered by alias only. The Neon-led orchestrator found
  // no more than neon-xhigh and was slower.
  pro: "gemini-4-neon-xhigh",
  "pro-low": "gemini-4-neon-low"
};
const MODEL_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SIGNED_OUT = /please sign in|not signed in|sign in to|signed out|login required|not logged in|unauthenticated|re-?authenticate/i;
const AGENT = "gemini-cc";
// The agent's tools by their registry names, which every agy accepts. agy 1.5
// shows agents view_file, write_to_file and replace_file_content as read_file,
// write_file and edit_file, and leaves the others out: an agent there has no
// folder listing, file search or page reading, so the companion lists the
// repository's files in each new conversation and fetches --allow-url pages.
const READ_TOOLS = ["view_file", "list_dir", "grep_search", "find_by_name"];
const EDIT_TOOLS = ["write_to_file", "replace_file_content", "multi_replace_file_content"];
const WEB_TOOLS = ["search_web", "read_url_content"];
const TOUCH_TOOLS = new Set([...EDIT_TOOLS, "write_file", "edit_file", "sed_file", "notebook_edit"]);
const GUARD_SOURCE = fileURLToPath(new URL("../agy-guard.mjs", import.meta.url));
const GUARD_FILE = "gemini-cc-guard.mjs";
// Headless agy refuses, and ends the run on, any page read and any file read
// outside the workspace, including the copy of a fetched page that it keeps
// in the profile's brain folder. The guard hook runs first and admits only
// listed addresses and the current conversation's folder, so agy allows page
// reads and file reads in brain/, and keeps its own check on other files.
// agy compares long paths, so the folder is named by its real path (a short
// 8.3 name such as ADMINI~1 would not match).
function profilePermissions(cliDir) {
  const brainDir = path.join(cliDir, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
  return {
    allow: ["read_url(*)", `read_file(${fs.realpathSync.native(brainDir)})`],
    deny: ["command(*)", "unsandboxed(*)", "execute_url(*)", "mcp(*)"]
  };
}
// agy starts hook commands through cmd /c or sh -c from the folder that holds
// hooks.json, and on Windows it mangles quoted arguments, so the guard sits in
// that folder and is started by its bare name.
const HOOKS = {
  "gemini-cc-guard": {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node ${GUARD_FILE}`, timeout: 20 }] }]
  }
};
const INSTRUCTIONS = [
  "You are Gemini, working as an independent second engineer for Claude Code (Anthropic's coding agent) on the repository in your working directory. Claude and its user sent the request.",
  "",
  "- Read the repository's files before making claims about it. A new request lists the repository's files: open the ones you need by absolute path. Use folder listing or file search only if your tools include them.",
  "- Each request states whether this turn may edit files. When it says read-only, do not call the file-editing tools: describe the change instead (file, location, replacement code). When edits are allowed, keep them inside the repository, never inside any .git folder, and scoped to the request.",
  "- There is no shell: you cannot run commands, builds or tests. Name the commands Claude should run instead.",
  "- Work alone with file reading, file editing and web tools. Subagents, workflows, timers, task and step tools, questions to the user and messages are refused in these runs, so do not call them.",
  "- Web search is switched off for some runs, and you may open only the web addresses a request lists. Otherwise work from the repository.",
  "- When a tool call is refused, carry on without it. Never stop the request to report the refusal or to ask for more permissions: they cannot be granted from inside a run.",
  "- Cite files as repository-relative path:line in plain text, not as links.",
  "- Follow the output format the request asks for.",
  ""
];

// Runs use agy's default agent, which reads this global rule.
const RULES = ["# Gemini runs from Claude Code", "", ...INSTRUCTIONS].join("\n");

// Only conversations started by plugin 0.3.28 or older run on this agent:
// agy keeps a resumed conversation on the agent that started it.
const AGENT_DEFINITION = [
  "---",
  `name: ${AGENT}`,
  "description: Gemini as a second engineer for Claude Code - reviews, second opinions and bounded fixes.",
  `tools: [${[...READ_TOOLS, ...EDIT_TOOLS, ...WEB_TOOLS, "finish"].join(", ")}]`,
  "mainAgent: true",
  "subagent: false",
  "---",
  "",
  ...INSTRUCTIONS
].join("\n");

const AGY_MISSING_MESSAGE = `The Antigravity CLI (agy) was not found. Install it with \`${AGY_INSTALL_COMMAND}\`, sign in once by running \`agy\`, then run /gemini:setup.`;

export function agyUnavailableError() {
  return new GeminiUnavailableError(AGY_MISSING_MESSAGE);
}

// Gemini models on an account that are newer versions of the same line
// (neon, helium, ...) as a model in use, preferring the same effort suffix:
// for gemini-4-neon-high, gemini-4.1-neon-high over gemini-4.1-neon-low.
// An id without a version (gemini-helium-high, agy 1.6.0) counts as version 0.
// Returns the newest such model, or null. The plugin never switches by itself:
// a new model can follow the review format differently.
const GEMINI_MODEL = /^gemini-(?:(\d+(?:\.\d+)*)-)?([a-z-]+?)(?:-(xhigh|high|medium|low))?$/;
export function newerGeminiModel(current, available) {
  const parse = (slug) => {
    const match = GEMINI_MODEL.exec(String(slug));
    return match ? { slug, version: (match[1] ?? "0").split(".").map(Number), line: match[2], effort: match[3] ?? null } : null;
  };
  const compare = (a, b) => {
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      if ((a[index] ?? 0) !== (b[index] ?? 0)) {
        return (a[index] ?? 0) - (b[index] ?? 0);
      }
    }
    return 0;
  };
  const base = parse(current);
  if (!base) {
    return null;
  }
  const newer = available.map(parse).filter((model) => model && model.line === base.line && compare(model.version, base.version) > 0);
  if (!newer.length) {
    return null;
  }
  const top = newer.reduce((best, model) => (compare(model.version, best.version) > 0 ? model : best)).version;
  const latest = newer.filter((model) => compare(model.version, top) === 0);
  return (latest.find((model) => model.effort === base.effort) ?? latest[0]).slug;
}

export function resolveAgyModel(model) {
  const requested = String(model ?? "").trim();
  if (!requested) {
    return DEFAULT_AGY_MODEL;
  }
  return MODEL_ALIASES[requested.toLowerCase()] ?? requested;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function defaultInstallDir() {
  return process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin")
    : path.join(os.homedir(), ".local", "bin");
}

export function resolveAgyLaunch() {
  const override = process.env.GEMINI_COMPANION_AGY?.trim();
  if (override) {
    if (/\.(c|m)?js$/i.test(override)) {
      return { command: process.execPath, prefixArgs: [path.resolve(override)], source: override };
    }
    return { command: /[\\/]/.test(override) ? path.resolve(override) : override, prefixArgs: [], source: override };
  }
  // The installer adds its folder to PATH, but only for terminals opened afterwards.
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), defaultInstallDir()];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isFile(candidate)) {
      return { command: candidate, prefixArgs: [], source: candidate };
    }
  }
  return null;
}

export function agyProfileDir() {
  return path.join(dataRoot(), "agy-profile");
}

function writeIfChanged(file, content) {
  try {
    if (fs.readFileSync(file, "utf8") === content) {
      return;
    }
  } catch {
    // Missing: write it.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, "utf8");
  try {
    fs.renameSync(temporary, file);
  } catch {
    // Windows can refuse the rename while agy reads the file.
    fs.writeFileSync(file, content, "utf8");
    fs.rmSync(temporary, { force: true });
  }
}

// The profile is shared by every Claude session, and a session keeps the
// plugin version it started with. So the copied guard carries the version
// that wrote it, in its last line, and a session never replaces a guard from a
// newer version: an old session would put back a guard that refuses the tools
// a newer agy gives agents. The stamp sits in the guard itself, not in a file
// beside it, because releases before it rewrite the guard and nothing else.
const GUARD_STAMP = /^\/\/ gemini-cc guard from plugin version (\S+)\s*$/m;

function guardStampOf(content) {
  const lastLine = content.trimEnd().split(/\r?\n/).at(-1) ?? "";
  return GUARD_STAMP.exec(lastLine)?.[1] ?? null;
}

// null when the guard is now this version's, or the newer version that wrote
// the guard already in the profile, which stays.
function installGuard(file) {
  const version = installedPluginVersion();
  let existing = null;
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch {
    // Missing: install it.
  }
  const existingVersion = existing == null ? null : guardStampOf(existing);
  if (version && existingVersion && isNewerVersion(existingVersion, version)) {
    return existingVersion;
  }
  const source = fs.readFileSync(GUARD_SOURCE, "utf8");
  writeIfChanged(file, version ? `${source.trimEnd()}\n// gemini-cc guard from plugin version ${version}\n` : source);
  return null;
}

export function staleSessionNotice(newerGuard) {
  return (
    `This Claude session runs Gemini plugin ${installedPluginVersion()}, but another session has installed the guard from ${newerGuard}. ` +
    "The run used the newer guard. Restart this session to use the newer plugin."
  );
}

// Brings the private profile up to date. It is cheap when nothing changed, so
// it runs before every agy call and also picks up plugin updates. newerGuard
// names the newer plugin version whose guard was kept, or is null.
export function prepareAgyProfile(profile = agyProfileDir()) {
  const cliDir = path.join(profile, ".gemini", "antigravity-cli");
  const configDir = path.join(profile, ".gemini", "config");
  const settingsFile = path.join(cliDir, "settings.json");
  let settings = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      settings = parsed;
    }
  } catch {
    // Missing or unreadable: start from an empty object.
  }
  // Keys agy stores itself are kept; the permissions belong to the plugin.
  writeIfChanged(settingsFile, `${JSON.stringify({ ...settings, permissions: profilePermissions(cliDir) }, null, 2)}\n`);
  writeIfChanged(path.join(configDir, "hooks.json"), `${JSON.stringify(HOOKS, null, 2)}\n`);
  const newerGuard = installGuard(path.join(configDir, GUARD_FILE));
  writeIfChanged(path.join(profile, ".gemini", "GEMINI.md"), RULES);
  writeIfChanged(path.join(configDir, "agents", `${AGENT}.md`), AGENT_DEFINITION);
  return { profile, newerGuard };
}

export function ensureAgyProfile(profile = agyProfileDir()) {
  return prepareAgyProfile(profile).profile;
}

function withEnv(base, updates) {
  const env = { ...base };
  for (const [name, value] of Object.entries(updates)) {
    // Windows environment names ignore case: replace an entry, do not add a twin.
    if (process.platform === "win32") {
      for (const key of Object.keys(env)) {
        if (key !== name && key.toUpperCase() === name.toUpperCase()) {
          delete env[key];
        }
      }
    }
    env[name] = value;
  }
  return env;
}

// agy's environment: the private profile as its home folder, this run's
// permissions for the guard, and this Node on PATH for the guard hook.
export function agyEnv({ write = false, web = false, allowUrls = [], profile = agyProfileDir() } = {}, extra = {}) {
  return withEnv(process.env, {
    USERPROFILE: profile,
    HOME: profile,
    GEMINI_CC_PROFILE: profile,
    GEMINI_CC_MODE: write ? "write" : "read-only",
    GEMINI_CC_WEB: web ? "1" : "0",
    GEMINI_CC_WEB_ALLOW: JSON.stringify(allowUrls ?? []),
    PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
    NO_COLOR: "1",
    ...extra
  });
}

function lastLine(text) {
  return (
    String(text ?? "")
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .pop() ?? ""
  );
}

// The newest agy whose behavior was checked live (npm run live-check in the
// plugin's repository). agy updates itself, and 1.3.0 changed how it treats
// file edits, so setup notes a newer version.
export const AGY_CHECKED_VERSION = "1.6.0";

function versionParts(version) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  return match ? match.slice(1).map(Number) : null;
}

export function isNewerThanChecked(version) {
  const parts = versionParts(version);
  const checked = versionParts(AGY_CHECKED_VERSION);
  if (!parts) {
    return false;
  }
  const difference = parts.map((part, index) => part - checked[index]).find((value) => value !== 0) ?? 0;
  return difference > 0;
}

export function getAgyVersion(launch) {
  const result = runCommand(launch.command, [...launch.prefixArgs, "--version"], { timeout: 30000 });
  const output = lastLine(result.stdout);
  return result.status === 0 && output ? output : null;
}

// `agy models` needs a signed-in account, so it doubles as the sign-in check.
export function listAgyModels(launch) {
  const profile = ensureAgyProfile();
  const result = runCommand(launch.command, [...launch.prefixArgs, "models"], { timeout: 60000, env: agyEnv({ profile }) });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    return {
      ok: false,
      signedIn: SIGNED_OUT.test(output) ? false : null,
      message: lastLine(output) || result.error?.message || `agy models exited with code ${result.status}.`
    };
  }
  const models = String(result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^fetching\b/i.test(line))
    .map((line) => {
      const [slug, ...name] = line.split(/\t+/);
      return { slug: slug.trim(), name: name.join(" ").trim() || slug.trim() };
    });
  return { ok: true, signedIn: true, models };
}

function summarizeParams(parameters) {
  if (!parameters || typeof parameters !== "object") {
    return "";
  }
  const value =
    parameters.Path ??
    parameters.TargetFile ??
    parameters.AbsolutePath ??
    parameters.DirectoryPath ??
    parameters.SearchPath ??
    parameters.SearchDirectory ??
    parameters.Query ??
    parameters.query ??
    parameters.Url;
  const text = typeof value === "string" ? value : JSON.stringify(parameters);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function repoRelative(file, workspaceRoot) {
  const relative = workspaceRoot ? path.relative(workspaceRoot, file) : "";
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : file;
}

// agy's models like to cite files as [label](file:///C:/repo/app.js#L6-L9)
// links, which read badly in a terminal; they become `app.js:6-9` instead.
export function plainFileLinks(text, workspaceRoot) {
  return String(text ?? "").replace(/\[([^\]\n]*)\]\((file:\/\/\/[^)\s#]+)(?:#L(\d+)(?:-L?(\d+))?)?\)/g, (match, label, url, start, end) => {
    let file;
    try {
      file = fileURLToPath(url);
    } catch {
      return match;
    }
    const where = `${repoRelative(file, workspaceRoot)}${start ? `:${start}${end && end !== start ? `-${end}` : ""}` : ""}`;
    const name = label.replace(/`/g, "").trim();
    return !name || name === path.basename(file) || where.startsWith(name) ? `\`${where}\`` : `${label} (\`${where}\`)`;
  });
}

// agy 1.3.0 checks file edits itself, and a headless run cannot answer that
// check, so it ends the run. --mode accept-edits approves edits inside the
// workspace and still refuses others; the guard decides first either way.
// Older agy has no such check, and may not know the flag.
const editModeSupport = new Map();
function supportsEditMode(launch) {
  const key = [launch.command, ...launch.prefixArgs].join(" ");
  if (!editModeSupport.has(key)) {
    const result = runCommand(launch.command, [...launch.prefixArgs, "--help"], { timeout: 30000 });
    const supported = /--mode\b[^\n]*accept-edits/.test(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    // A check that could not run is not remembered, so the next run asks again.
    if (result.status !== 0 && !supported) {
      return false;
    }
    editModeSupport.set(key, supported);
  }
  return editModeSupport.get(key);
}

export function runAgy(options) {
  const launch = options.launch ?? resolveAgyLaunch();
  if (!launch) {
    return Promise.reject(agyUnavailableError());
  }
  const model = resolveAgyModel(options.model);
  if (!MODEL_PATTERN.test(model)) {
    return Promise.reject(new Error(`Invalid model name "${model}".`));
  }

  const { profile, newerGuard } = prepareAgyProfile();
  const cliArgs = [
    "-p",
    "",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    // No --agent: agy bills custom-agent conversations at a higher rate.
    "--model",
    model
  ];
  if (options.write && supportsEditMode(launch)) {
    cliArgs.push("--mode", "accept-edits");
  }
  if (options.resumeSessionId) {
    cliArgs.push("--conversation", options.resumeSessionId);
  }
  if (options.jsonSchemaFile) {
    cliArgs.push("--json-schema", options.jsonSchemaFile);
  }
  // Every turn gets the current list: files may have changed since the
  // conversation began. Setup's connectivity check (listFiles: false) runs in
  // the plugin's data folder, which may sit inside an unrelated repository.
  let files = "";
  if (options.listFiles !== false) {
    try {
      files = repositoryFilesBlock(options.cwd, { resumed: Boolean(options.resumeSessionId) });
    } catch (error) {
      options.onLog?.(`Could not list the repository's files for Gemini: ${error.message}`);
    }
  }
  const message = [options.prompt, files, options.finalInstruction].filter((part) => part?.trim()).join("\n\n");

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const log = (line) => options.onLog?.(line);
    const child = spawn(launch.command, [...launch.prefixArgs, ...cliArgs], {
      cwd: options.cwd,
      env: agyEnv({ write: options.write, web: options.web, allowUrls: options.allowUrls, profile }, options.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });

    const state = { sessionId: options.resumeSessionId ?? null, model: null, texts: new Map(), textsDone: new Set(), toolCalls: new Map(), events: 0, errors: [], result: null, rawStdout: "" };
    let stdoutBuffer = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const handleLine = (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        state.rawStdout += `${line}\n`;
        log(`stdout: ${line}`);
        return;
      }
      if (event.event === "init") {
        state.sessionId = event.conversation_id ?? state.sessionId;
        state.model = event.init?.model ?? state.model;
        log(`conversation ${state.sessionId} started (model ${state.model ?? model})`);
      } else if (event.event === "step_update") {
        const step = event.step_update ?? {};
        const index = Number(step.step_index);
        if (step.step_type === "agent_response") {
          if (typeof step.text_delta === "string") {
            state.texts.set(index, (state.texts.get(index) ?? "") + step.text_delta);
          }
          // A response streams as ACTIVE and is DONE once complete.
          if (step.state === "DONE") {
            state.textsDone.add(index);
          }
        } else if (step.step_type === "tool") {
          let call = state.toolCalls.get(index);
          if (!call) {
            // startedAt and endedAt count stream events, so a call can be placed before or after another's result.
            call = { id: index, name: step.tool_name ?? step.tool_info?.name ?? "tool", parameters: step.tool_info?.parameters ?? {}, status: "pending", error: null, startedAt: ++state.events, endedAt: null };
            state.toolCalls.set(index, call);
            log(`tool ${call.name} ${summarizeParams(call.parameters)}`);
          }
          // Keep the latest arguments, in case agy fills them in after the call starts.
          if (step.tool_info?.parameters && Object.keys(step.tool_info.parameters).length) {
            call.parameters = step.tool_info.parameters;
          }
          if (step.state === "DONE") {
            call.status = "success";
            call.endedAt ??= ++state.events;
          } else if (step.state === "ERROR") {
            call.status = "error";
            call.endedAt ??= ++state.events;
            call.error = step.tool_info?.error?.message ?? "failed";
            log(`tool ${call.name} failed: ${call.error.length > 240 ? `${call.error.slice(0, 237)}...` : call.error}`);
          }
        }
      } else if (event.event === "result") {
        state.result = event.result ?? {};
        log(`result: ${state.result.status ?? "unknown"}`);
      } else if (event.error) {
        state.errors.push(typeof event.error === "string" ? event.error : String(event.error.message ?? JSON.stringify(event.error)));
      }
    };

    const timer =
      options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            log(`timed out after ${Math.round(options.timeoutMs / 1000)}s; stopping agy`);
            killProcessTree(child.pid);
          }, options.timeoutMs)
        : null;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) !== -1) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line) {
          handleLine(line);
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 200_000) {
        stderr = stderr.slice(-100_000);
      }
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      options.onExit?.(child);
      if (!settled) {
        settled = true;
        reject(error.code === "ENOENT" ? agyUnavailableError() : error);
      }
    });

    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      options.onExit?.(child);
      if (settled) {
        return;
      }
      settled = true;
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer.trim());
      }
      // result.response joins every message of the turn; the answer is the last one.
      const segments = [...state.texts.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => plainFileLinks(text, options.cwd));
      const answers = segments.filter((text) => text.trim());
      const response = typeof state.result?.response === "string" ? plainFileLinks(state.result.response, options.cwd) : "";
      const structured = state.result?.structured_output ?? null;
      // The turn ended with Gemini's answer: schema-checked output, or a
      // complete response after every tool call.
      const lastText = Math.max(-1, ...[...state.texts.entries()].filter(([, text]) => text.trim()).map(([index]) => index));
      const lastTool = Math.max(-1, ...state.toolCalls.keys());
      const answered = structured != null || (lastText > lastTool && state.textsDone.has(lastText));
      const recovered = recoveredError({ exitCode, timedOut, result: state.result, errors: state.errors, answered });
      resolve({
        exitCode,
        signal,
        timedOut,
        timeoutMs: options.timeoutMs ?? null,
        durationMs: Date.now() - startedAt,
        sessionId: state.sessionId,
        model: state.model ?? model,
        text: answers.at(-1) ?? response,
        transcript: answers.join("\n\n") || response,
        structured,
        toolCalls: [...state.toolCalls.values()],
        deniedActions: Array.isArray(state.result?.denied_actions) ? state.result.denied_actions : [],
        recoveredError: recovered,
        warnings: [],
        // Shown with the answer.
        notices: [
          ...(recovered
            ? [
                `The run ended with a temporary error from Google's API (${recovered}) after Gemini's answer above. agy reports an error it retried and recovered from the same way as one that stopped the run, so this answer may be incomplete. If it looks cut off, run it again.`
              ]
            : []),
          ...(newerGuard ? [staleSessionNotice(newerGuard)] : [])
        ],
        errors: state.errors,
        result: state.result,
        stderr: stderr.trim(),
        rawStdout: state.rawStdout.trim()
      });
    });

    options.onSpawn?.(child);
    child.stdin.on("error", () => {
      // agy may exit before reading stdin, for example on a bad flag.
    });
    child.stdin.end(`${JSON.stringify({ event: "user", message: { content: message } })}\n`, "utf8");
  });
}

function resultErrorMessage(result) {
  const error = result?.error;
  return typeof error === "string" ? error : typeof error?.message === "string" ? error.message : "";
}

// agy retries a temporary API error (503 and the like), and when the retry
// works the run goes on, yet agy still ends it with status ERROR and that
// error. Such a run counts when it ended with Gemini's answer. Returns the
// error message, or null.
const TRANSIENT_ERROR = /\b(UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b|\bcode (500|502|503|504)\b|overloaded/i;
const LASTING_ERROR = /quota|rate[- ]?limit|RESOURCE_EXHAUSTED|\b429\b|\bcredits?\b|PERMISSION_DENIED|UNAUTHENTICATED|sign[- ]?in|log[- ]?in/i;
// Every error the run reported, in the result or as its own event, must be temporary.
function recoveredError({ exitCode, timedOut, result, errors, answered }) {
  const message = resultErrorMessage(result);
  const failed = String(result?.status ?? "").toUpperCase() === "ERROR";
  const temporary = [message, ...errors].every((text) => TRANSIENT_ERROR.test(text) && !LASTING_ERROR.test(text));
  return !timedOut && exitCode === 0 && failed && answered && temporary ? message : null;
}

export function isAgyRunSuccessful(run) {
  return (
    !run.timedOut &&
    run.exitCode === 0 &&
    (String(run.result?.status ?? "").toUpperCase() === "SUCCESS" || Boolean(run.recoveredError)) &&
    (Boolean(run.text.trim()) || run.structured != null)
  );
}

export function classifyAgyFailure(run) {
  const resultMessage = resultErrorMessage(run.result);
  const haystack = [run.stderr, ...run.errors, resultMessage, run.rawStdout].join("\n");
  if (run.timedOut) {
    const minutes = run.timeoutMs ? Math.round(run.timeoutMs / 60000) : null;
    return {
      kind: "timeout",
      message: `Gemini did not finish${minutes ? ` within ${minutes} minute(s)` : ""} and was stopped.`,
      hint: "Run it in the background (--background), narrow the scope, or raise --timeout-min."
    };
  }
  if (SIGNED_OUT.test(haystack)) {
    return {
      kind: "auth",
      message: "The Antigravity CLI is not signed in, or its sign-in has expired.",
      hint: `${AGY_SIGN_IN_STEP} Then run /gemini:setup --check.`
    };
  }
  if (/quota|rate[- ]?limit|RESOURCE_EXHAUSTED|\b429\b|\bcredits?\b|usage limit|limit reached/i.test(haystack)) {
    return {
      kind: "quota",
      message: "Gemini reported a quota or usage limit for your plan.",
      hint: "Wait for the limit to reset. Running `agy usage` shows your quota and when it resets; agy 1.6.0 counts all Gemini models against the same limits."
    };
  }
  if (/unknown model|invalid model|model\b[^\n]*\b(not found|not available|unavailable|not supported)/i.test(haystack)) {
    return {
      kind: "model",
      message: "agy does not offer the requested model to this account.",
      hint: "Run `agy models` to list your models, then pass --model <model> or set GEMINI_COMPANION_MODEL."
    };
  }
  if (run.exitCode === 2 || /flag provided but not defined|unknown (flag|argument)|as its prompt/i.test(haystack)) {
    return {
      kind: "version",
      message: "agy rejected the plugin's command line, so the installed agy probably differs from the one the plugin was built for.",
      hint: "Update it with `agy update`, then run /gemini:setup."
    };
  }
  if (run.exitCode === 0 && !run.text.trim() && run.structured == null) {
    if (run.deniedActions.length || /no output produced/i.test(haystack)) {
      const actions = run.deniedActions.map((action) => action.display_name ?? action.action).filter(Boolean).join(", ");
      return {
        kind: "blocked",
        message: `Gemini stopped because it needed an action this run does not allow${actions ? ` (${actions})` : ""}.`,
        hint: "Rephrase the request so Gemini can answer from the files alone, or use --write when it has to edit files."
      };
    }
    return { kind: "empty", message: "Gemini finished without an answer.", hint: "Try again, or rephrase the request." };
  }
  return {
    kind: "error",
    message: resultMessage || lastLine(run.stderr) || `agy exited with code ${run.exitCode}.`,
    hint: "See the output below and the job log."
  };
}

export function agyModelsUsed(run) {
  return run.model ? [run.model] : [];
}

export function agyUsageSummary(run) {
  const usage = run.result?.usage;
  if (!usage || typeof usage !== "object") {
    return null;
  }
  const count = (value) => (Number.isFinite(value) ? value : null);
  return { inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens), totalTokens: count(usage.total_tokens) };
}

export function agyTouchedFiles(run, workspaceRoot) {
  const files = new Set();
  for (const call of run.toolCalls) {
    if (!TOUCH_TOOLS.has(call.name) || call.status !== "success") {
      continue;
    }
    const target = call.parameters?.Path ?? call.parameters?.TargetFile ?? call.parameters?.FilePath ?? call.parameters?.AbsolutePath;
    if (typeof target === "string" && target) {
      files.add(repoRelative(path.resolve(workspaceRoot, target), workspaceRoot));
    }
  }
  return [...files].sort();
}
