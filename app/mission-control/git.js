// Ntox Dive — Git & GitHub Integration Engine (safe execFile, zero shell injection)
const { execFile } = require("node:child_process");
const path = require("node:path");

function runGit(workspaceRoot, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd: path.resolve(workspaceRoot),
        timeout,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err?.code ?? 0,
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
        });
      },
    );
  });
}

async function gitStatus(workspaceRoot) {
  const inside = await runGit(workspaceRoot, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (!inside.ok || inside.stdout !== "true") {
    return {
      ok: true,
      isRepo: false,
      branch: "",
      remote: "",
      changes: [],
    };
  }
  const [branchRes, remoteRes, statusRes, nameRes, emailRes] =
    await Promise.all([
      runGit(workspaceRoot, ["branch", "--show-current"]),
      runGit(workspaceRoot, ["remote", "get-url", "origin"]),
      runGit(workspaceRoot, ["status", "--porcelain"]),
      runGit(workspaceRoot, ["config", "user.name"]),
      runGit(workspaceRoot, ["config", "user.email"]),
    ]);
  const changes = statusRes.stdout
    ? statusRes.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => ({
          status: line.slice(0, 2).trim() || "M",
          file: line.slice(3).trim(),
        }))
    : [];
  return {
    ok: true,
    isRepo: true,
    branch: branchRes.stdout || "main",
    remote: remoteRes.ok ? remoteRes.stdout : "",
    gitUser: nameRes.stdout || "",
    gitEmail: emailRes.stdout || "",
    changes,
  };
}

async function gitInit(workspaceRoot) {
  const res = await runGit(workspaceRoot, ["init", "-b", "main"]);
  if (!res.ok) {
    // Fallback for older git versions without -b
    const fb = await runGit(workspaceRoot, ["init"]);
    if (!fb.ok) return fb;
  }
  return await gitStatus(workspaceRoot);
}

async function gitSetRemote(workspaceRoot, remoteUrl) {
  const url = String(remoteUrl || "").trim();
  if (
    !url ||
    !/^(https:\/\/|git@|ssh:\/\/)[A-Za-z0-9._:@/-]+(\.git)?$/i.test(url)
  ) {
    return {
      ok: false,
      error: "INVALID_REMOTE_URL",
      detail: "Provide a valid GitHub HTTPS or SSH URL.",
    };
  }
  const existing = await runGit(workspaceRoot, ["remote", "get-url", "origin"]);
  const res = existing.ok
    ? await runGit(workspaceRoot, ["remote", "set-url", "origin", url])
    : await runGit(workspaceRoot, ["remote", "add", "origin", url]);
  if (!res.ok) return res;
  return await gitStatus(workspaceRoot);
}

async function gitCommit(workspaceRoot, message) {
  const msg = String(message || "").trim() || "chore: update via Ntox Dive";
  const add = await runGit(workspaceRoot, ["add", "-A"]);
  if (!add.ok) return add;
  const commit = await runGit(workspaceRoot, ["commit", "-m", msg]);
  if (!commit.ok) {
    return {
      ok: false,
      error: commit.stderr || commit.stdout || "COMMIT_FAILED",
    };
  }
  const status = await gitStatus(workspaceRoot);
  return { ok: true, output: commit.stdout, status };
}

async function gitPush(workspaceRoot) {
  const st = await gitStatus(workspaceRoot);
  if (!st.isRepo) return { ok: false, error: "NOT_A_GIT_REPO" };
  if (!st.remote)
    return {
      ok: false,
      error: "NO_REMOTE_CONFIGURED",
      detail: "Set a GitHub remote URL first.",
    };
  const branch = st.branch || "main";
  const push = await runGit(
    workspaceRoot,
    ["push", "-u", "origin", branch],
    30000,
  );
  if (!push.ok) {
    return {
      ok: false,
      error: push.stderr || push.stdout || "PUSH_FAILED",
    };
  }
  return { ok: true, output: push.stdout || push.stderr || "Pushed to origin" };
}

async function gitSetIdentity(workspaceRoot, { name, email } = {}) {
  const cleanName = String(name || "").trim();
  const cleanEmail = String(email || "").trim();
  if (!cleanName || !cleanEmail || !cleanEmail.includes("@")) {
    return {
      ok: false,
      error: "INVALID_IDENTITY",
      detail: "Enter both your GitHub name and a valid email address.",
    };
  }
  const r1 = await runGit(workspaceRoot, ["config", "user.name", cleanName]);
  const r2 = await runGit(workspaceRoot, ["config", "user.email", cleanEmail]);
  if (!r1.ok || !r2.ok) {
    return {
      ok: false,
      error: r1.stderr || r2.stderr || "CONFIG_FAILED",
    };
  }
  return await gitStatus(workspaceRoot);
}

async function gitDisconnectRemote(workspaceRoot) {
  await runGit(workspaceRoot, ["remote", "remove", "origin"]);
  return await gitStatus(workspaceRoot);
}

module.exports = {
  gitStatus,
  gitInit,
  gitSetRemote,
  gitDisconnectRemote,
  gitSetIdentity,
  gitCommit,
  gitPush,
};
