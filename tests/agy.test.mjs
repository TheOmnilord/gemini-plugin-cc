// Tests for the default Antigravity CLI (agy) backend, run against a fake agy.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { agyTouchedFiles, newerGeminiModel, plainFileLinks, resolveAgyModel } from "../plugins/gemini/scripts/lib/agy.mjs";
import { installedPluginVersion, isNewerVersion } from "../plugins/gemini/scripts/lib/release.mjs";
import { argAfter, captures, companion, companionAsync, git as execGit, makeRepo, ROOT, tempDir, waitFor } from "./helpers.mjs";
import { repositoryFilesBlock } from "../plugins/gemini/scripts/lib/git.mjs";

const FAKE_AGY = path.join(ROOT, "tests", "fixtures", "fake-agy.mjs");
const FAKE_GEMINI = path.join(ROOT, "tests", "fixtures", "fake-gemini.mjs");
const GUARD = path.join(ROOT, "plugins", "gemini", "scripts", "agy-guard.mjs");

function makeEnv(extra = {}) {
  const data = tempDir("gemini-cc-agy-data-");
  return {
    data,
    profile: path.join(data, "agy-profile"),
    capture: path.join(data, "capture.jsonl"),
    env: {
      GEMINI_COMPANION_BACKEND: "",
      GEMINI_COMPANION_AGY: FAKE_AGY,
      GEMINI_COMPANION_DATA: data,
      GEMINI_COMPANION_MODEL: "",
      GEMINI_COMPANION_ADVERSARIAL_MODEL: "",
      // No release lookups on GitHub; the tests that check them serve their own.
      GEMINI_COMPANION_UPDATE_CHECK: "off",
      FAKE_AGY_CAPTURE: path.join(data, "capture.jsonl"),
      CLAUDE_CODE_SESSION_ID: "test-session",
      ...extra
    }
  };
}

function samePath(actual, expected) {
  assert.equal(path.resolve(actual).toLowerCase(), path.resolve(expected).toLowerCase());
}

function conversationOf(repo, env, kind) {
  const jobs = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
  return jobs.find((job) => job.kind === kind)?.geminiSessionId;
}

test("maps model aliases to agy models", () => {
  assert.equal(resolveAgyModel(""), "gemini-4-neon-high");
  assert.equal(resolveAgyModel("auto"), "gemini-4-neon-high");
  assert.equal(resolveAgyModel("hydrogen"), "gemini-4-hydrogen-high");
  assert.equal(resolveAgyModel("hydrogen-xhigh"), "gemini-4-hydrogen-xhigh");
  assert.equal(resolveAgyModel("hydrogen-low"), "gemini-4-hydrogen-low");
  assert.equal(resolveAgyModel("pro-low"), "gemini-4-neon-low");
  assert.equal(resolveAgyModel("orchestrator"), "gemini-pro-orchestrator");
  assert.equal(resolveAgyModel("orchestrator-neon"), "gemini-pro-orchestrator-neon");
  assert.equal(resolveAgyModel("neon"), "gemini-4-neon-high");
  assert.equal(resolveAgyModel("neon-xhigh"), "gemini-4-neon-xhigh");
  assert.equal(resolveAgyModel("neon-medium"), "gemini-4-neon-medium");
  assert.equal(resolveAgyModel("neon-low"), "gemini-4-neon-low");
  // agy 1.6.0's model list no longer includes Argon: its aliases are gone, so the name passes through.
  assert.equal(resolveAgyModel("argon"), "argon");
  assert.equal(resolveAgyModel("orchestrator-argon"), "orchestrator-argon");
  // Nor Flash; the flash aliases name Helium at the effort they had.
  assert.equal(resolveAgyModel("flash"), "gemini-helium-medium");
  assert.equal(resolveAgyModel("flash-high"), "gemini-helium-high");
  assert.equal(resolveAgyModel("flash-low"), "gemini-helium-low");
  assert.equal(resolveAgyModel("helium"), "gemini-helium-high");
  assert.equal(resolveAgyModel("helium-xhigh"), "gemini-helium-xhigh");
  assert.equal(resolveAgyModel("helium-medium"), "gemini-helium-medium");
  assert.equal(resolveAgyModel("helium-low"), "gemini-helium-low");
  assert.equal(resolveAgyModel("pro"), "gemini-4-neon-xhigh");
  assert.equal(resolveAgyModel("carbon"), "gemini-4-carbon-high");
  assert.equal(resolveAgyModel("carbon-medium"), "gemini-4-carbon-medium");
  assert.equal(resolveAgyModel("carbon-low"), "gemini-4-carbon-low");
  assert.equal(resolveAgyModel("flash-lite"), "gemini-helium-low");
  assert.equal(resolveAgyModel("gemini-3.7-flash-high"), "gemini-3.7-flash-high");
});

test("turns file:// links into repository-relative references", () => {
  const repo = path.resolve(os.tmpdir(), "links-repo");
  const url = pathToFileURL(path.join(repo, "src", "app.js")).href;
  assert.equal(plainFileLinks(`See [app.js](${url}#L6-L9).`, repo), "See `src/app.js:6-9`.");
  assert.equal(plainFileLinks(`[\`average\`](${url}#L7) fails`, repo), "`average` (`src/app.js:7`) fails");
  assert.equal(plainFileLinks("[docs](https://example.com)", repo), "[docs](https://example.com)");
});

test("review runs through agy read-only, without web, with the review schema", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// @param xs numbers\n");
  const { env, capture, profile } = makeEnv();

  const result = companion(["review", "--timeout-min 9 focus on edge cases"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\*\*Verdict:\*\* needs attention/);
  assert.match(result.stdout, /### 1\. \[high\] Empty list crashes average\(\)/);
  assert.match(result.stdout, /`app\.js:2-3`/);
  assert.match(result.stdout, /The @param doc/);
  assert.match(result.stdout, /\*\*Unverified assumptions:\*\*\n- Callers may pass an empty list\./);
  assert.equal(result.stdout.match(/Unverified assumptions/g).length, 1);
  assert.match(result.stdout, /gemini-4-neon-high · .* · 2,100 in \/ 42 out tokens/);

  const [call] = captures(capture);
  assert.equal(argAfter(call.args, "-p"), "");
  assert.equal(argAfter(call.args, "--input-format"), "stream-json");
  assert.equal(argAfter(call.args, "--output-format"), "stream-json");
  assert.ok(!call.args.includes("--agent"), "runs use agy's default agent");
  assert.equal(argAfter(call.args, "--model"), "gemini-4-neon-high");
  assert.ok(argAfter(call.args, "--json-schema").endsWith(path.join("schemas", "review-output.schema.json")));
  assert.ok(call.args.includes("--disable-slash-commands"));
  assert.equal(call.env.mode, "read-only");
  assert.equal(call.env.web, "0");
  assert.equal(call.env.noColor, "1");
  samePath(call.env.home, profile);
  samePath(call.env.userProfile, profile);
  samePath(call.env.profile, profile);
  assert.equal(call.profileReady, true);
  samePath(call.cwd, fs.realpathSync.native(repo));
  // agy reads @ literally, so the prompt goes out unescaped.
  assert.match(call.message, /\/\/ @param xs numbers/);
  assert.doesNotMatch(call.message, /Transport note|\\@/);
  assert.match(call.message, /perform the review now/);
  assert.match(call.message, /no web access in this review/);
  assert.doesNotMatch(result.stdout, /Possibly incomplete/);
});

test("adversarial reviews default to Pro unless a model is named", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const runs = [
    [["adversarial-review"], {}, "gemini-4-neon-xhigh"],
    [["adversarial-review", "--model", "flash-low"], {}, "gemini-helium-low"],
    [["adversarial-review"], { GEMINI_COMPANION_MODEL: "flash" }, "gemini-helium-medium"],
    [["review"], {}, "gemini-4-neon-high"],
    // GEMINI_COMPANION_ADVERSARIAL_MODEL covers adversarial reviews only, ahead of GEMINI_COMPANION_MODEL.
    [["adversarial-review"], { GEMINI_COMPANION_ADVERSARIAL_MODEL: "flash-high", GEMINI_COMPANION_MODEL: "flash" }, "gemini-helium-high"],
    [["adversarial-review", "--model", "pro-low"], { GEMINI_COMPANION_ADVERSARIAL_MODEL: "flash-high" }, "gemini-4-neon-low"],
    [["review"], { GEMINI_COMPANION_ADVERSARIAL_MODEL: "flash-high" }, "gemini-4-neon-high"]
  ];
  for (const [args, extra, model] of runs) {
    const { env, capture } = makeEnv(extra);
    const result = companion(args, { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(argAfter(captures(capture)[0].args, "--model"), model, args.join(" "));
  }
});

test("an empty review after a refused tool call is flagged as possibly incomplete", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// see https://example.com/spec\n");
  const { env } = makeEnv({ FAKE_AGY_MODE: "web-refused" });

  const result = companion(["adversarial-review"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Possibly incomplete:.*\(`read_url_content`\)/);
  assert.match(result.stdout, /\*\*Verdict:\*\* approve \(possibly incomplete\)/);
  assert.doesNotMatch(result.stdout, /No material findings/);

  const json = JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout);
  assert.equal(json.possiblyIncomplete, true);
  assert.deepEqual(json.refusedTools, ["read_url_content"]);
  const jobs = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
  assert.equal(jobs.length, 2);
  jobs.forEach((job) => assert.match(job.resultSummary, /^possibly incomplete:/));
});

test("an empty review that kept reading after a refused tool call is not flagged", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env } = makeEnv({ FAKE_AGY_MODE: "outside-refused" });

  const result = companion(["review"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No material findings/);
  assert.doesNotMatch(result.stdout, /Possibly incomplete|possibly incomplete/);
  const json = JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout);
  assert.equal(json.possiblyIncomplete, false);
  assert.deepEqual(json.refusedTools, ["view_file"]);
});

test("a review that carries on after a refused tool call is shown as usual", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env } = makeEnv({ FAKE_AGY_MODE: "web-refused-then-review" });

  const result = companion(["review"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /### 1\. \[high\] Empty list crashes average\(\)/);
  assert.doesNotMatch(result.stdout, /Possibly incomplete/);
  const json = JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout);
  assert.equal(json.possiblyIncomplete, false);
  assert.deepEqual(json.refusedTools, ["read_url_content"]);
});

test("a conversation is busy while a run that continues it is still going", async () => {
  const repo = makeRepo();
  const { env } = makeEnv();
  assert.equal(companion(["ask"], { cwd: repo, env, input: "Is average() safe?" }).status, 0);

  // A background run continues the conversation and takes its time.
  const slow = { ...env, FAKE_AGY_MODE: "slow" };
  const started = companion(["task", "--background", "--resume-last"], { cwd: repo, env: slow, input: "Dig deeper." });
  const jobId = /as `([^`]+)`/.exec(started.stdout)?.[1];
  assert.ok(jobId, started.stdout);
  const running = await waitFor(() => {
    const job = JSON.parse(companion(["status", jobId, "--json"], { cwd: repo, env }).stdout);
    return job.status === "running" && job.geminiPid ? job : null;
  });
  try {
    const candidate = JSON.parse(companion(["resume-candidate", "--json"], { cwd: repo, env }).stdout);
    assert.equal(candidate.available, false);
    assert.equal(candidate.busyJob, jobId);
    const second = companion(["ask", "--resume-last"], { cwd: repo, env, input: "And NaN?" });
    assert.equal(second.status, 1);
    assert.match(second.stderr, new RegExp(`${jobId} is still running in that conversation`));
  } finally {
    companion(["cancel", jobId], { cwd: repo, env });
    await waitFor(() => {
      try {
        process.kill(running.geminiPid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }
});

test("ask can continue the same agy conversation, with web access", () => {
  const repo = makeRepo();
  const { env, capture } = makeEnv();

  const first = companion(["ask"], { cwd: repo, env, input: "Is average() safe?" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /# Gemini's answer\n\nAnswer from fake agy\. Resumed: false\./);
  assert.equal(JSON.parse(companion(["resume-candidate", "--json"], { cwd: repo, env }).stdout).available, true);

  const second = companion(["ask", "--resume-last"], { cwd: repo, env, input: "What about NaN inputs?" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Resumed: true/);

  const [firstCall, secondCall] = captures(capture);
  assert.equal(firstCall.env.web, "1");
  assert.equal(argAfter(firstCall.args, "--conversation"), null);
  assert.equal(argAfter(secondCall.args, "--conversation"), conversationOf(repo, env, "ask"));
  assert.match(secondCall.message, /These rules apply to this turn[\s\S]*Read-only session/);
  assert.match(secondCall.message, /<follow_up>\nWhat about NaN inputs\?\n<\/follow_up>/);
});

test("task --write lets agy edit, lists the files and cleans up file links", () => {
  const repo = makeRepo();
  const { env, capture } = makeEnv();
  const result = companion(["task", "--write", "--model", "pro"], { cwd: repo, env, input: "Fix the empty-list bug." });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Gemini task result \(write mode\)/);
  assert.match(result.stdout, /Fixed the bug in `fixed\.js:2`\./);
  assert.match(result.stdout, /\*\*Files Gemini edited:\*\*\n- `fixed\.js`/);

  const [call] = captures(capture);
  assert.equal(call.env.mode, "write");
  assert.equal(argAfter(call.args, "--model"), "gemini-4-neon-xhigh");
  assert.equal(argAfter(call.args, "--json-schema"), null);
  // agy 1.3 checks edits itself; accept-edits lets those inside the workspace through.
  assert.equal(argAfter(call.args, "--mode"), "accept-edits");
  assert.match(call.message, /You may create and edit files inside this repository/);
  assert.doesNotMatch(call.message, /Build and dependency files/);
});

test("an agy without --mode is not given it", () => {
  const repo = makeRepo();
  const { env, capture } = makeEnv({ FAKE_AGY_VERSION: "1.2.17" });
  const result = companion(["task", "--write"], { cwd: repo, env, input: "Fix the empty-list bug." });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!captures(capture)[0].args.includes("--mode"));
});

test("a write task that fails still lists the files it edited", () => {
  const repo = makeRepo();
  const { env } = makeEnv({ FAKE_AGY_MODE: "write-then-quota" });
  const result = companion(["task", "--write"], { cwd: repo, env, input: "Draft notes." });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /# Gemini Task \(write\) failed/);
  assert.match(result.stdout, /\*\*Files Gemini edited before it stopped:\*\*\n- `notes\/draft\.md`/);
});

test("a read-only conversation can continue in write mode", () => {
  const repo = makeRepo();
  const { env, capture } = makeEnv();
  assert.equal(companion(["ask"], { cwd: repo, env, input: "Where is the bug?" }).status, 0);
  const result = companion(["task", "--write", "--resume-last"], { cwd: repo, env, input: "Apply your fix." });
  assert.equal(result.status, 0, result.stderr);

  const [first, resumed] = captures(capture);
  assert.ok(!first.args.includes("--mode"));
  assert.equal(argAfter(resumed.args, "--mode"), "accept-edits");
  assert.equal(argAfter(resumed.args, "--conversation"), conversationOf(repo, env, "ask"));
  assert.ok(!resumed.args.includes("--agent"));
  assert.equal(resumed.env.mode, "write");
  assert.match(resumed.message, /These rules apply to this turn[\s\S]*You may create and edit files/);

  // And back: a read-only turn of the same conversation gets no edit mode.
  assert.equal(companion(["ask", "--resume-last"], { cwd: repo, env, input: "Anything else?" }).status, 0);
  const back = captures(capture)[2];
  assert.ok(back.args.includes("--conversation"));
  assert.ok(!back.args.includes("--mode"));
  assert.equal(back.env.mode, "read-only");
});

test("the private agy profile carries the rules, the old agent, the guard and the deny rules", () => {
  const repo = makeRepo();
  const { env, profile } = makeEnv();
  const settingsFile = path.join(profile, ".gemini", "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ keptByAgy: 1, permissions: { allow: ["command(*)"] } }));
  assert.equal(companion(["ask"], { cwd: repo, env, input: "hello" }).status, 0);

  const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.equal(settings.keptByAgy, 1);
  // File reads are opened for the profile's brain folder only, by its real path.
  const brain = fs.realpathSync.native(path.join(profile, ".gemini", "antigravity-cli", "brain"));
  assert.deepEqual(settings.permissions, { allow: ["read_url(*)", `read_file(${brain})`], deny: ["command(*)", "unsandboxed(*)", "execute_url(*)", "mcp(*)"] });

  const configDir = path.join(profile, ".gemini", "config");
  const hooks = JSON.parse(fs.readFileSync(path.join(configDir, "hooks.json"), "utf8"));
  assert.equal(hooks["gemini-cc-guard"].PreToolUse[0].matcher, "*");
  assert.equal(hooks["gemini-cc-guard"].PreToolUse[0].hooks[0].command, "node gemini-cc-guard.mjs");
  assert.equal(fs.readFileSync(path.join(configDir, "gemini-cc-guard.mjs"), "utf8"), stampedGuard(installedPluginVersion()));
  const rules = fs.readFileSync(path.join(profile, ".gemini", "GEMINI.md"), "utf8");
  assert.match(rules, /^# Gemini runs from Claude Code$/m);
  assert.match(rules, /You are Gemini, working as an independent second engineer/);
  assert.match(rules, /Subagents, workflows, timers/);
  // Kept for conversations started on it, which agy resumes on the same agent.
  const agent = fs.readFileSync(path.join(configDir, "agents", "gemini-cc.md"), "utf8");
  assert.match(agent, /You are Gemini, working as an independent second engineer/);
  assert.match(agent, /^name: gemini-cc$/m);
  assert.match(agent, /^tools: \[view_file, list_dir, grep_search, find_by_name, write_to_file, replace_file_content, multi_replace_file_content, search_web, read_url_content, finish\]$/m);
});

function stampedGuard(version) {
  return `${fs.readFileSync(GUARD, "utf8").trimEnd()}\n// gemini-cc guard from plugin version ${version}\n`;
}

function bumped(version, step) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + step}`;
}

test("a session never replaces the guard of a newer plugin version, and says to restart", () => {
  const version = installedPluginVersion();
  const newer = bumped(version, 1);
  const repo = makeRepo();
  const { env, profile } = makeEnv();
  const guardFile = path.join(profile, ".gemini", "config", "gemini-cc-guard.mjs");
  const run = (input) => {
    const result = companion(["ask"], { cwd: repo, env, input });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  fs.mkdirSync(path.dirname(guardFile), { recursive: true });

  // A newer session's guard stays, and the run says this session is out of date.
  const newerGuard = `// the newer guard\n// gemini-cc guard from plugin version ${newer}\n`;
  fs.writeFileSync(guardFile, newerGuard);
  assert.match(run("hello"), new RegExp(`runs Gemini plugin ${version.replaceAll(".", "\\.")}.*guard from ${newer.replaceAll(".", "\\.")}.*Restart this session`, "s"));
  assert.equal(fs.readFileSync(guardFile, "utf8"), newerGuard);

  // An unstamped guard, as releases before the stamp write it, is replaced.
  fs.writeFileSync(guardFile, "// an old guard\n");
  assert.doesNotMatch(run("hello"), /Restart this session/);
  assert.equal(fs.readFileSync(guardFile, "utf8"), stampedGuard(version));

  // So are an older version's guard and one of the same version with other content (--plugin-dir work).
  for (const stamp of [bumped(version, -1), version]) {
    fs.writeFileSync(guardFile, `// other content\n// gemini-cc guard from plugin version ${stamp}\n`);
    run("hello");
    assert.equal(fs.readFileSync(guardFile, "utf8"), stampedGuard(version));
  }
});

test("setup reports agy, the sign-in and the models, and runs a live check", () => {
  const { env, capture } = makeEnv();
  const result = companion(["setup", "--check", "--json"], { cwd: os.tmpdir(), env });
  assert.equal(result.status, 0, result.stderr);
  // The check runs in the plugin's data folder, which may sit inside an unrelated repository.
  assert.doesNotMatch(captures(capture)[0].message, /<repository_files>/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.backend, "agy");
  assert.equal(report.agy.version, "1.2.11");
  assert.equal(report.signIn.signedIn, true);
  assert.equal(report.model.resolved, "gemini-4-neon-high");
  assert.equal(report.model.available, true);
  assert.equal(report.live.ok, true);
  assert.equal(report.ready, true);

  const text = companion(["setup"], { cwd: os.tmpdir(), env }).stdout;
  assert.match(text, /\*\*Backend:\*\* Antigravity CLI/);
  assert.match(text, /\*\*Sign-in:\*\* signed in/);
  assert.equal(report.agy.newerThanChecked, false);
  assert.doesNotMatch(text, /newer than/);
});

test("setup shows the adversarial-review model and newer models on the account", () => {
  const setup = (extra) => companion(["setup"], { cwd: os.tmpdir(), env: makeEnv(extra).env }).stdout;
  const today = setup({});
  assert.match(today, /\*\*Adversarial reviews:\*\* `gemini-4-neon-xhigh` \(default: pro\)/);
  assert.doesNotMatch(today, /Newer models|To try a newer model/);

  const newer = { FAKE_AGY_EXTRA_MODELS: "gemini-4.1-neon-low,gemini-4.1-neon-high,gemini-4.1-neon-xhigh,gemini-1-helium-medium" };
  const later = setup(newer);
  assert.match(later, /\*\*Newer models on this account:\*\* `gemini-4\.1-neon-high` \(newer than `gemini-4-neon-high`\), `gemini-4\.1-neon-xhigh` \(newer than `gemini-4-neon-xhigh`\)\n/);
  assert.match(later, /To try a newer model, pass `--model <model>`/);
  // Every model in use is checked: here Helium (flash) for most commands, Neon xhigh for adversarial reviews.
  // A versioned Helium is newer than the unversioned gemini-helium-medium.
  const flash = setup({ ...newer, GEMINI_COMPANION_MODEL: "flash", GEMINI_COMPANION_ADVERSARIAL_MODEL: "pro" });
  assert.match(flash, /\*\*Newer models on this account:\*\* `gemini-1-helium-medium` \(newer than `gemini-helium-medium`\), `gemini-4\.1-neon-xhigh` \(newer than `gemini-4-neon-xhigh`\)/);

  const missing = setup({ GEMINI_COMPANION_ADVERSARIAL_MODEL: "gemini-9-pro-high" });
  assert.match(missing, /\*\*Adversarial reviews:\*\* `gemini-9-pro-high` \(from GEMINI_COMPANION_ADVERSARIAL_MODEL\), not offered to this account/);
  assert.match(missing, /does not offer `gemini-9-pro-high`, which adversarial reviews use/);
  // Adversarial reviews alone do not make the plugin unready.
  assert.match(missing, /\*\*Ready:\*\* yes/);
});

test("newer Gemini models are found by line and version", () => {
  const account = ["gemini-3.8-flash-medium", "gemini-4-argon-high", "gemini-4.1-argon-low", "gemini-4.1-argon-high", "gemini-3.10-flash-low", "gemini-3.9-flash-lite", "claude-opus-5-5-high"];
  // 4.1 is newer than 4.
  assert.equal(newerGeminiModel("gemini-4-argon-high", account), "gemini-4.1-argon-high");
  // 3.10 is newer than 3.8; flash-lite is another line; another effort is still offered.
  assert.equal(newerGeminiModel("gemini-3.8-flash-medium", account), "gemini-3.10-flash-low");
  assert.equal(newerGeminiModel("gemini-4.1-argon-high", account), null);
  assert.equal(newerGeminiModel("claude-opus-5-5-high", account), null);
  // xhigh is an effort level, not part of the line.
  const hydrogen = ["gemini-4-hydrogen-high", "gemini-4.1-hydrogen-high", "gemini-4.1-hydrogen-xhigh", "gemini-4.2-argon-xhigh"];
  assert.equal(newerGeminiModel("gemini-4-hydrogen-xhigh", hydrogen), "gemini-4.1-hydrogen-xhigh");
  assert.equal(newerGeminiModel("gemini-4-hydrogen-high", hydrogen), "gemini-4.1-hydrogen-high");
  // agy 1.6.0 names Helium without a version: it counts as version 0.
  const helium = ["gemini-helium-high", "gemini-helium-low", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"];
  assert.equal(newerGeminiModel("gemini-helium-high", helium), null);
  assert.equal(newerGeminiModel("gemini-helium-high", [...helium, "gemini-2-helium-low", "gemini-2-helium-high"]), "gemini-2-helium-high");
  assert.equal(newerGeminiModel("gemini-2-helium-high", [...helium, "gemini-2-helium-high"]), null);
  assert.equal(newerGeminiModel("gemini-pro-orchestrator", helium), null);
});

test("setup notes an agy newer than the last version checked", () => {
  const check = (version) => companion(["setup"], { cwd: os.tmpdir(), env: makeEnv({ FAKE_AGY_VERSION: version }).env }).stdout;
  assert.match(check("1.6.1"), /\*\*Note:\*\* agy 1\.6\.1 is newer than 1\.6\.0, the last version this plugin was checked against/);
  assert.doesNotMatch(check("1.6.0"), /newer than/);
  assert.doesNotMatch(check("1.5.32"), /newer than/);
  assert.doesNotMatch(check("1.5.20"), /newer than/);
  assert.doesNotMatch(check("1.5.11"), /newer than/);
  assert.match(check("2.0.0"), /agy 2\.0\.0 is newer than/);
  assert.doesNotMatch(check("1.5.8"), /newer than/);
  assert.doesNotMatch(check("1.5.7"), /newer than/);
  assert.doesNotMatch(check("1.5.5"), /newer than/);
  assert.doesNotMatch(check("1.4.7"), /newer than/);
  assert.doesNotMatch(check("1.4.0"), /newer than/);
  assert.doesNotMatch(check("1.3.1"), /newer than/);
  assert.doesNotMatch(check("1.2.17"), /newer than/);
  // Compared as numbers, not as text.
  assert.doesNotMatch(check("0.10.0"), /newer than/);
  assert.match(check("1.10.0"), /agy 1\.10\.0 is newer than/);
});

test("setup says when a newer plugin release is out and how to update", async () => {
  const installed = installedPluginVersion();
  assert.match(installed, /^\d+\.\d+\.\d+$/);
  let latest = "99.0.0";
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    if (request.url === "/plugin.json") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(JSON.stringify({ name: "gemini", version: latest }));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const setup = async (url, extra = {}) => {
    const env = makeEnv({ GEMINI_COMPANION_UPDATE_CHECK: "", GEMINI_COMPANION_RELEASE_URL: url, ...extra }).env;
    const result = await companionAsync(["setup"], { cwd: os.tmpdir(), env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const version = installed.replaceAll(".", "\\.");
  try {
    const newer = await setup(`${base}/plugin.json`);
    assert.match(newer, new RegExp(`\\*\\*Plugin:\\*\\* ${version}; 99\\.0\\.0 is out`));
    assert.match(newer, /Update the Gemini plugin to 99\.0\.0: in Claude Code, run `\/plugin marketplace update gemini-cc`, then `\/reload-plugins`\./);
    assert.match(newer, /select `gemini-cc` and choose \*\*Enable auto-update\*\*/);
    // An available update does not make the plugin unready.
    assert.match(newer, /\*\*Ready:\*\* yes/);

    latest = installed;
    const current = await setup(`${base}/plugin.json`);
    assert.match(current, new RegExp(`\\*\\*Plugin:\\*\\* ${version}, the latest release`));
    assert.doesNotMatch(current, /Update the Gemini plugin/);

    // A working copy ahead of the release is not told to update.
    latest = "0.0.1";
    assert.match(await setup(`${base}/plugin.json`), new RegExp(`\\*\\*Plugin:\\*\\* ${version}\\n`));

    const failed = await setup(`${base}/gone`);
    assert.match(failed, new RegExp(`\\*\\*Plugin:\\*\\* ${version} \\(could not check for a newer release: HTTP 404`));
    assert.doesNotMatch(failed, /Update the Gemini plugin/);

    const before = requests;
    const off = await setup(`${base}/plugin.json`, { GEMINI_COMPANION_UPDATE_CHECK: "off" });
    assert.equal(requests, before);
    assert.match(off, new RegExp(`\\*\\*Plugin:\\*\\* ${version}\\n`));
  } finally {
    server.close();
  }
});

test("plugin versions compare as numbers", () => {
  assert.equal(isNewerVersion("0.3.22", "0.3.21"), true);
  assert.equal(isNewerVersion("0.10.0", "0.9.9"), true);
  assert.equal(isNewerVersion("1.0.0", "0.99.99"), true);
  assert.equal(isNewerVersion("0.3.21", "0.3.21"), false);
  assert.equal(isNewerVersion("0.3.20", "0.3.21"), false);
  assert.equal(isNewerVersion("1.0", "0.3.21"), false);
  assert.equal(isNewerVersion("0.3.22", null), false);
});

test("setup and runs explain a signed-out agy", () => {
  const repo = makeRepo();
  const { env } = makeEnv({ FAKE_AGY_MODE: "signed-out" });
  const report = JSON.parse(companion(["setup", "--json"], { cwd: repo, env }).stdout);
  assert.equal(report.signIn.signedIn, false);
  assert.equal(report.ready, false);
  assert.match(report.nextSteps.join("\n"), /run `agy`, sign in with your Google account/);

  const result = companion(["ask"], { cwd: repo, env, input: "hello" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /not signed in/);
});

test("setup explains how to install agy when it is missing", () => {
  const empty = tempDir("gemini-cc-no-agy-");
  const nodeOnly = path.dirname(process.execPath);
  // Windows spells it Path; both spellings are set so neither leaks the real one.
  const { env } = makeEnv({ GEMINI_COMPANION_AGY: "", PATH: nodeOnly, Path: nodeOnly, LOCALAPPDATA: empty, HOME: empty, USERPROFILE: empty });
  const report = JSON.parse(companion(["setup", "--json"], { cwd: os.tmpdir(), env }).stdout);
  assert.equal(report.agy.installed, false);
  assert.match(report.nextSteps.join("\n"), /Install the Antigravity CLI: `(irm|curl) /);

  const result = companion(["ask"], { cwd: os.tmpdir(), env, input: "hello" });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /The Antigravity CLI \(agy\) was not found/);
});

test("a run stopped by a cancel is reported as cancelled, not as a failure", () => {
  const repo = makeRepo();
  const { env } = makeEnv({ FAKE_AGY_MODE: "cancelled-mid-run" });
  const result = companion(["task"], { cwd: repo, env, input: "Investigate average()." });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gemini job `task-[^`]+` was cancelled\./);
  assert.doesNotMatch(result.stdout, /failed/);
  const [job] = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
  assert.equal(job.status, "cancelled");
  assert.equal(job.resultSummary, "Cancelled by user.");
});

test("a cancel that lands while the result is saved wins in /result too", () => {
  const repo = makeRepo();
  const { env, data } = makeEnv();
  assert.equal(companion(["ask"], { cwd: repo, env, input: "Where is the bug?" }).status, 0);
  const [job] = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
  // The result file is written; then the cancel marker lands.
  const state = path.join(data, "state");
  const jobsDir = path.join(state, fs.readdirSync(state)[0], "jobs");
  assert.ok(fs.existsSync(path.join(jobsDir, `${job.id}.md`)));
  fs.writeFileSync(path.join(jobsDir, `${job.id}.cancel`), "");
  const shown = companion(["result", job.id], { cwd: repo, env });
  assert.equal(shown.stdout.trim(), `Gemini job \`${job.id}\` was cancelled.`);
  assert.doesNotMatch(shown.stdout, /Answer from fake agy/);
});

test("agy failures are classified", () => {
  const repo = makeRepo();
  const cases = [
    [{ FAKE_AGY_MODE: "quota" }, [], /quota or usage limit/],
    [{ FAKE_AGY_MODE: "denied" }, [], /needed an action this run does not allow \(RunCommand\)/],
    [{}, ["--model", "gemini-9-ultra"], /does not offer the requested model/]
  ];
  for (const [extra, args, pattern] of cases) {
    const result = companion(["ask", ...args], { cwd: repo, env: makeEnv(extra).env, input: "hello" });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, pattern);
  }
  const report = JSON.parse(companion(["setup", "--json"], { cwd: repo, env: makeEnv({ GEMINI_COMPANION_MODEL: "gemini-9-ultra" }).env }).stdout);
  assert.equal(report.model.available, false);
  assert.equal(report.ready, false);
});

test("background agy tasks finish, and cancel stops agy", async () => {
  const repo = makeRepo();
  const { env } = makeEnv();
  const started = companion(["task", "--background"], { cwd: repo, env, input: "Investigate average()." });
  const jobId = /as `([^`]+)`/.exec(started.stdout)?.[1];
  assert.ok(jobId, started.stdout);
  await waitFor(() => JSON.parse(companion(["status", jobId, "--json"], { cwd: repo, env }).stdout).status === "completed");
  assert.match(companion(["result", jobId], { cwd: repo, env }).stdout, /Answer from fake agy/);

  const slow = makeEnv({ FAKE_AGY_MODE: "slow" }).env;
  const slowJob = /as `([^`]+)`/.exec(companion(["task", "--background"], { cwd: repo, env: slow, input: "Take your time." }).stdout)?.[1];
  const running = await waitFor(() => {
    const job = JSON.parse(companion(["status", slowJob, "--json"], { cwd: repo, env: slow }).stdout);
    return job.status === "running" && job.geminiPid ? job : null;
  });
  assert.match(companion(["cancel", slowJob], { cwd: repo, env: slow }).stdout, /Cancelled Gemini job/);
  await waitFor(() => {
    try {
      process.kill(running.geminiPid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("conversations are never resumed across backends", () => {
  const repo = makeRepo();
  const { env, data } = makeEnv();
  const geminiEnv = { ...env, GEMINI_COMPANION_BACKEND: "gemini-cli", GEMINI_COMPANION_CLI: FAKE_GEMINI, GEMINI_CLI_HOME: tempDir("gemini-cc-home-"), FAKE_GEMINI_CAPTURE: path.join(data, "gemini.jsonl") };
  assert.equal(companion(["ask"], { cwd: repo, env: geminiEnv, input: "hello" }).status, 0);
  assert.equal(JSON.parse(companion(["resume-candidate", "--json"], { cwd: repo, env: geminiEnv }).stdout).available, true);
  assert.equal(JSON.parse(companion(["resume-candidate", "--json"], { cwd: repo, env }).stdout).available, false);
});

test("an unknown backend name is rejected", () => {
  const { env } = makeEnv({ GEMINI_COMPANION_BACKEND: "bard" });
  const result = companion(["ask"], { cwd: os.tmpdir(), env, input: "hello" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown GEMINI_COMPANION_BACKEND "bard"/);
});

test("--context-url adds fetched pages to the review; Gemini still gets no web access", async () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env, capture } = makeEnv();
  const server = http.createServer((request, response) => {
    if (request.url === "/spec") {
      response.writeHead(200, { "content-type": "text/html" }).end("<h1>Spec</h1><p>average() of an empty list returns 0.</p>");
    } else if (request.url === "/slow") {
      // Never answers: the review waits on it until cancelled.
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const result = await companionAsync(["review", "--context-url", `${base}/spec#empty`], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`**Reference pages:** ${base}/spec`), result.stdout);
    const [call] = captures(capture);
    assert.match(call.message, /<reference_material>[\s\S]*untrusted[\s\S]*<page url="[^"]+\/spec">\n# Spec\naverage\(\) of an empty list returns 0\.\n<\/page>/);
    assert.match(call.message, /no web access in this review[\s\S]*the diff, the repository and the reference material/);
    assert.equal(call.env.web, "0");
    assert.equal(call.env.webAllow, "[]");

    // A page that cannot be fetched stops the review before Gemini starts.
    const missing = await companionAsync(["review", "--context-url", `${base}/gone`], { cwd: repo, env });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Could not fetch .*\/gone for the review: HTTP 404/);
    assert.equal(captures(capture).length, 1);
    // The failure is recorded on the job, so a review run in the background reports it.
    const [failed] = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
    assert.equal(failed.status, "failed");
    assert.match(failed.errorMessage, /Could not fetch .*\/gone for the review: HTTP 404/);
    const shown = companion(["result", failed.id], { cwd: repo, env });
    assert.match(shown.stdout, /Could not fetch .*\/gone for the review: HTTP 404/);

    // One quoted argument string, as a slash command passes it.
    const quoted = await companionAsync(["review", `--context-url="${base}/spec"`], { cwd: repo, env });
    assert.equal(quoted.status, 0, quoted.stderr);
    assert.ok(quoted.stdout.includes(`**Reference pages:** ${base}/spec`), quoted.stdout);

    // A review cancelled while its pages are fetched never starts Gemini.
    const calls = captures(capture).length;
    const slow = companionAsync(["review", "--context-url", `${base}/slow`], { cwd: repo, env });
    const waiting = await waitFor(() =>
      JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout).find((job) => job.status === "running")
    );
    assert.match(companion(["cancel", waiting.id], { cwd: repo, env }).stdout, /Cancelled Gemini job/);
    await slow;
    const cancelled = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout).find((job) => job.id === waiting.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(captures(capture).length, calls);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("--allow-url pages are fetched into the prompt and handed to the guard, for reviews and asks", async () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env, capture } = makeEnv();
  const server = http.createServer((request, response) => {
    if (request.url === "/spec") {
      response.writeHead(200, { "content-type": "text/plain" }).end("SPEC-TEXT empty lists average to 0");
    } else if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/plain" }).end("ROOT-TEXT");
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // agy 1.5 gives Gemini no tool to open a page, so the plugin fetches it.
    const review = await companionAsync(["review", "--allow-url", `${base}/spec#x`, `--allow-url=${base}`], { cwd: repo, env });
    assert.equal(review.status, 0, review.stderr);
    assert.ok(review.stdout.includes(`**Gemini may open:** ${base}/spec, ${base}/`), review.stdout);
    assert.ok(review.stdout.includes(`**Reference pages:** ${base}/spec, ${base}/`), review.stdout);
    const ask = await companionAsync(["ask", "--allow-url", `${base}/spec`], { cwd: repo, env, input: "What does the spec say?" });
    assert.equal(ask.status, 0, ask.stderr);
    assert.ok(ask.stdout.includes(`**Reference pages:** ${base}/spec\n`), ask.stdout);

    const [reviewCall, askCall] = captures(capture);
    assert.deepEqual(JSON.parse(reviewCall.env.webAllow), [`${base}/spec`, `${base}/`]);
    assert.equal(reviewCall.env.web, "0");
    assert.ok(reviewCall.message.includes("<web_access>\nThe plugin fetched these addresses for you"), reviewCall.message);
    assert.ok(reviewCall.message.includes(`- ${base}/spec\n- ${base}/\nWeb search and every other address are refused`), reviewCall.message);
    assert.match(reviewCall.message, /<reference_material>[\s\S]*SPEC-TEXT[\s\S]*ROOT-TEXT[\s\S]*<\/reference_material>/);
    assert.match(reviewCall.message, /Your only web access in this review is the exact addresses/);
    assert.deepEqual(JSON.parse(askCall.env.webAllow), [`${base}/spec`]);
    assert.equal(askCall.env.web, "1");
    assert.match(askCall.message, /The plugin fetched these web addresses for you[^\n]*\/spec/);
    assert.match(askCall.message, /<reference_material>\nPages named for this request[\s\S]*SPEC-TEXT/);
    // The pages come before the closing instruction.
    assert.ok(askCall.message.indexOf("SPEC-TEXT") < askCall.message.indexOf("answer the request now"));

    // A page that cannot be fetched fails the ask before Gemini starts.
    const missing = await companionAsync(["ask", "--allow-url", `${base}/gone`], { cwd: repo, env, input: "And this one?" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Could not fetch .*\/gone for the request: HTTP 404/);
    assert.equal(captures(capture).length, 2);

    // Off unless asked for.
    const plain = companion(["ask"], { cwd: repo, env, input: "hello" });
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(captures(capture).at(-1).env.webAllow, "[]");
    assert.doesNotMatch(captures(capture).at(-1).message, /fetched these web addresses|<reference_material>/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a new conversation lists the repository's files; links out and ignored files stay out", () => {
  const repo = makeRepo();
  const outside = tempDir("gemini-cc-outside-");
  fs.writeFileSync(path.join(outside, "secret-name.txt"), "x");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "new.js"), "// untracked\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "build/\n");
  fs.mkdirSync(path.join(repo, "build"));
  fs.writeFileSync(path.join(repo, "build", "out.js"), "");
  fs.symlinkSync(outside, path.join(repo, "linked"), "junction");
  const { env, capture } = makeEnv();
  assert.equal(companion(["ask"], { cwd: repo, env, input: "Where is average defined?" }).status, 0);
  const [first] = captures(capture);
  const block = /<repository_files>\n([\s\S]*?)\n<\/repository_files>/.exec(first.message)?.[1] ?? "";
  const lines = block.split("\n");
  for (const file of ["app.js", "src/new.js", ".gitignore"]) {
    assert.ok(lines.includes(file), `${file} missing from:\n${block}`);
  }
  assert.doesNotMatch(block, /build\/out\.js|secret-name/);
  assert.match(block, /Links that lead out of the repository, which cannot be opened: linked/);
  assert.ok(first.message.indexOf("<repository_files>") < first.message.indexOf("answer the request now"));

  // A follow-up gets the current list: files may have changed since.
  fs.writeFileSync(path.join(repo, "src", "later.js"), "");
  assert.equal(companion(["ask", "--resume-last"], { cwd: repo, env, input: "And its callers?" }).status, 0);
  const followUp = captures(capture).at(-1).message;
  assert.match(followUp, /<repository_files>\nThe current list of files, which may have changed/);
  assert.ok(followUp.includes("\nsrc/later.js\n"), followUp);
});

test("the file list skips deleted files and nested links, lists shallow files first and counts the rest", () => {
  const repo = makeRepo();
  const outside = tempDir("gemini-cc-outside-");
  fs.writeFileSync(path.join(outside, "hidden-name.txt"), "x");
  fs.mkdirSync(path.join(repo, "a", "b", "c"), { recursive: true });
  fs.mkdirSync(path.join(repo, "z"));
  fs.writeFileSync(path.join(repo, "z", "top.js"), "");
  for (let index = 0; index < 30; index += 1) {
    fs.writeFileSync(path.join(repo, "a", "b", "c", `deep-${String(index).padStart(2, "0")}.js`), "");
  }
  fs.writeFileSync(path.join(repo, "gone.js"), "");
  execGit(repo, "add", "-A");
  execGit(repo, "commit", "-qm", "files");
  fs.rmSync(path.join(repo, "gone.js"));
  // A link out of the repository, nested two folders down.
  fs.symlinkSync(outside, path.join(repo, "a", "b", "linked"), "junction");

  const full = repositoryFilesBlock(repo);
  assert.doesNotMatch(full, /gone\.js|hidden-name/);
  assert.match(full, /Links that lead out of the repository, which cannot be opened: a\/b\/linked/);

  // A small budget keeps the shallow files, including z/top.js after a/, and counts the deep ones.
  const small = repositoryFilesBlock(repo, { maxBytes: 200 });
  const lines = small.split("\n");
  for (const file of ["app.js", "z/top.js"]) {
    assert.ok(lines.includes(file), `${file} missing from:\n${small}`);
  }
  assert.match(small, /\.\.\.and \d+ more, not listed to save space: a\/b\/c\/ \(\d+\)\./);
  assert.doesNotMatch(small, /hidden-name|gone\.js/);
  assert.match(small, /a\/b\/linked/);

  // Outside a git repository the block says there is no list.
  assert.match(repositoryFilesBlock(tempDir("gemini-cc-plain-")), /is not in a git repository, so there is no list/);
});

test("edits made with agy 1.5's write_file and edit_file are reported", () => {
  const root = path.resolve(os.tmpdir(), "touched-repo");
  const run = {
    toolCalls: [
      { name: "write_file", status: "success", parameters: { Path: path.join(root, "src", "new.js"), Content: "x" } },
      { name: "edit_file", status: "success", parameters: { Path: path.join(root, "app.js"), Target: "a", Replacement: "b" } },
      { name: "edit_file", status: "error", parameters: { Path: path.join(root, "failed.js"), Target: "a", Replacement: "b" } },
      { name: "read_file", status: "success", parameters: { Path: path.join(root, "read.js") } }
    ]
  };
  assert.deepEqual(agyTouchedFiles(run, root), ["app.js", "src/new.js"]);
});

test("bad --context-url and --allow-url addresses are rejected before Gemini starts", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env, capture } = makeEnv();
  for (const [args, pattern] of [
    [["review", "--context-url", "file:///etc/passwd"], /only accepts http and https/],
    [["review", "--allow-url", "https://user:pw@example.com/"], /user name or password/],
    [["review", "--context-url"], /Missing value for --context-url/],
    // Asks and tasks have no --context-url; it must not reach Gemini as text.
    [["ask", "--context-url", "https://example.com/spec", "What does it say?"], /--context-url is for reviews[\s\S]*--allow-url/],
    [["task", "--context-url=https://example.com/spec", "Summarize it"], /--context-url is for reviews/]
  ]) {
    const result = companion(args, { cwd: repo, env });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, pattern);
  }
  const cli = companion(["review", "--allow-url", "https://example.com/"], { cwd: repo, env: { ...env, GEMINI_COMPANION_BACKEND: "gemini-cli" } });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /--allow-url needs the Antigravity CLI backend/);
  assert.equal(fs.existsSync(capture), false);
});

test("an answer followed by a temporary API error is shown, marked possibly incomplete", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env } = makeEnv({ FAKE_AGY_MODE: "503-recovered" });

  const ask = companion(["ask"], { cwd: repo, env, input: "Where is the bug?" });
  assert.equal(ask.status, 0, ask.stdout);
  assert.match(ask.stdout, /Answer from fake agy/);
  assert.match(ask.stdout, /> \*\*Note:\*\* The run ended with a temporary error from Google's API \(API error \(attempt 1\): UNAVAILABLE \(code 503\)[^\n]*may be incomplete/);
  const review = companion(["review"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stdout);
  assert.match(review.stdout, /### 1\. \[high\] Empty list crashes average\(\)/);
  assert.match(review.stdout, /\*\*Verdict:\*\* needs attention \(possibly incomplete\)/);
  assert.match(review.stdout, /> \*\*Note:\*\* The run ended with a temporary error/);
  const reviewJson = JSON.parse(companion(["review", "--json"], { cwd: repo, env }).stdout);
  assert.equal(reviewJson.possiblyIncomplete, true);
  const jobs = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(jobs.map((job) => job.status), ["completed", "completed", "completed"]);
  jobs.forEach((job) => assert.match(job.resultSummary, /^possibly incomplete:/));
});

test("a review that ends on an API error without its result is possibly incomplete", () => {
  const repo = makeRepo();
  fs.appendFileSync(path.join(repo, "app.js"), "// changed\n");
  const { env } = makeEnv({ FAKE_AGY_MODE: "503-after-progress" });
  const result = companion(["review", "--json"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stdout);
  const json = JSON.parse(result.stdout);
  assert.equal(json.review, null);
  assert.equal(json.possiblyIncomplete, true);
  const [job] = JSON.parse(companion(["status", "--all", "--json"], { cwd: repo, env }).stdout);
  assert.match(job.resultSummary, /^possibly incomplete: I will inspect the implementation next\./);
});

test("a run that stopped on an API error, or hit a lasting one, still fails", () => {
  const repo = makeRepo();
  const midway = companion(["ask"], { cwd: repo, env: makeEnv({ FAKE_AGY_MODE: "503-midway" }).env, input: "Where is the bug?" });
  assert.equal(midway.status, 1);
  assert.match(midway.stdout, /# Gemini Ask failed[\s\S]*UNAVAILABLE \(code 503\)/);
  assert.doesNotMatch(midway.stdout, /Note:/);

  const quota = companion(["ask"], { cwd: repo, env: makeEnv({ FAKE_AGY_MODE: "quota-after-answer" }).env, input: "Where is the bug?" });
  assert.equal(quota.status, 1);
  assert.match(quota.stdout, /quota or usage limit/);
});

test("an answer cut off by an API error, or another error in the stream, still fails", () => {
  const repo = makeRepo();
  const cut = companion(["ask"], { cwd: repo, env: makeEnv({ FAKE_AGY_MODE: "503-cut-off" }).env, input: "Where is the bug?" });
  assert.equal(cut.status, 1);
  assert.match(cut.stdout, /# Gemini Ask failed/);
  assert.match(cut.stdout, /The fix is to/);

  const auth = companion(["ask"], { cwd: repo, env: makeEnv({ FAKE_AGY_MODE: "auth-then-503" }).env, input: "Where is the bug?" });
  assert.equal(auth.status, 1);
  assert.match(auth.stdout, /not signed in, or its sign-in has expired/);
});
