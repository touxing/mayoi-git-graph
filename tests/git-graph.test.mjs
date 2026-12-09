import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createGit, filePath, parseChanges, parseStatus } from "../src/git.mjs";
import { layoutGraph } from "../src/graph.mjs";
import { planAction } from "../src/actions.mjs";
import { createSession, pullRequestUrl } from "../src/session.mjs";

const gitExe = process.env.GIT_GRAPH_TEST_GIT || "git";

function run(_command, args, { cwd, input, timeout = 12_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(gitExe, args, { cwd, timeout, windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (text) => { stdout += text; });
    child.stderr.on("data", (text) => { stderr += text; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const git = createGit(run);
const output = async (root, args) => (await git.output(root, args)).trim();

async function fixture(context) {
  const folder = await mkdtemp(join(tmpdir(), "mayoi-git-graph-test-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const root = join(folder, "repo with spaces");
  await mkdir(root);
  await output(root, ["init", "-b", "main"]);
  await output(root, ["config", "user.name", "测试 Contributor"]);
  await output(root, ["config", "user.email", "test@example.invalid"]);
  await output(root, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(root, "file [1].txt"), "root\n");
  await output(root, ["add", "."]);
  await output(root, ["commit", "-m", "Initial revision"]);
  const first = await output(root, ["rev-parse", "HEAD"]);
  await output(root, ["switch", "-c", "feature/topic"]);
  await writeFile(join(root, "feature.txt"), "feature\n");
  await output(root, ["add", "."]);
  await output(root, ["commit", "-m", "Feature branch"]);
  const feature = await output(root, ["rev-parse", "HEAD"]);
  await output(root, ["switch", "main"]);
  await rename(join(root, "file [1].txt"), join(root, "renamed file.txt"));
  await writeFile(join(root, "main.txt"), "main\n");
  await output(root, ["add", "-A"]);
  await output(root, ["commit", "-m", "Main branch"]);
  const main = await output(root, ["rev-parse", "HEAD"]);
  await output(root, ["merge", "--no-ff", "--no-edit", "feature/topic"]);
  const head = await output(root, ["rev-parse", "HEAD"]);
  await output(root, ["tag", "-a", "v1", "-m", "A release tag"]);
  return { folder, root, first, feature, main, head };
}

function host(root) {
  const saved = new Map();
  return { root: () => root, activePath: () => null, findRepositories: () => [],
    get: (key) => saved.get(key), set: (key, value) => saved.set(key, value) };
}

test("Git record parsers keep renamed paths and avoid pathspec interpretation", () => {
  assert.deepEqual(parseChanges("R100\0old name\0new name\0A\0new\0"), [
    { status: "R100", before: "old name", path: "new name" }, { status: "A", path: "new" }
  ]);
  assert.deepEqual(parseStatus("R  new name\0old name\0?? untracked\0"), [
    { status: "R ", before: "old name", path: "new name" }, { status: "??", path: "untracked" }
  ]);
  assert.equal(filePath("a/[b].txt"), "a/[b].txt");
  assert.throws(() => filePath("../settings"), /Invalid/);
});

test("layout retains all merge parents and keeps branch continuations across loaded rows", () => {
  const data = [
    { id: "merge", parents: ["left", "right"] }, { id: "left", parents: ["root"] },
    { id: "right", parents: ["root"] }, { id: "root", parents: [] }
  ];
  const graph = layoutGraph(data);
  assert.equal(graph[0].graph.exits.length, 2);
  assert.equal(graph[1].graph.passing.length, 1);
  assert.equal(graph[2].graph.exits[0].to, graph[3].graph.at);
  assert.equal(graph[3].graph.incoming, true);
  assert.deepEqual(layoutGraph(data.slice(0, 3)), graph.slice(0, 3));
});

test("action plans validate user-supplied references and choices", () => {
  const context = { state: { remotes: [], branch: "main", head: "a".repeat(40) } };
  const commit = { type: "commit", id: "a".repeat(40), parents: ["b".repeat(40)] };
  assert.throws(() => planAction("branch-create", commit, { name: "--force" }, context), /Invalid branch/);
  assert.throws(() => planAction("reset", commit, { mode: "keep" }, context), /Invalid Reset mode/);
  assert.equal(planAction("reset", commit, { mode: "hard" }, context).impact,
    "Moves HEAD and discards changes to tracked files and the index.");
  assert.equal(pullRequestUrl({ fetch: "git@github.com:example/repo.git" }, "feature/t", "main"),
    "https://github.com/example/repo/compare/main...feature%2Ft?expand=1");
  assert.equal(pullRequestUrl({ fetch: "ssh://git@gitlab.com/test/repo.git" }, "topic", "main"),
    "https://gitlab.com/test/repo/-/merge_requests/new?merge_request%5Bsource_branch%5D=topic&merge_request%5Btarget_branch%5D=main");
  assert.equal(pullRequestUrl(null, "topic", "main", "javascript:{source}"), null);
});

test("real Git returns paginated topology, merge details, annotated tags, renames, stashes and patches", async (context) => {
  const { root, first, feature, main, head } = await fixture(context);
  const before = await git.readState(root);
  assert.equal(before.head, head);
  assert.equal(before.branch, "main");
  const tag = before.refs.find(({ name }) => name === "v1");
  assert.equal(tag.id, head);
  assert.match(await git.tag(root, tag), /A release tag/);
  const page1 = await git.history(root, [head], { limit: 2 });
  const page2 = await git.history(root, [head], { limit: 2, offset: 2 });
  assert.equal(page1.more, true);
  assert.equal(page2.more, false);
  assert.equal(page1.commits[0].id, head);
  assert.deepEqual(page1.commits[0].parents, [main, feature]);
  assert.equal(page2.commits.at(-1).id, first);
  assert.match(page1.commits[0].author, /Contributor/);
  const rootChanges = await git.changes(root, { from: null, to: first });
  assert.deepEqual(rootChanges, [{ status: "A", path: "file [1].txt" }]);
  assert.deepEqual(await git.changes(root, { from: null, to: head }), [{ status: "A", path: "feature.txt" }]);
  const renameChanges = await git.changes(root, { from: first, to: main });
  assert.ok(renameChanges.some((change) => change.status === "R100" && change.before === "file [1].txt"));
  const patch = await git.patch(root, { from: null, to: first, path: "file [1].txt" });
  assert.match(patch.text, /\+root/);
  assert.match((await git.describe(root, head)).body, /Merge branch/);

  await writeFile(join(root, "new.txt"), "untracked contents\n");
  await output(root, ["stash", "push", "-u", "-m", "Saved untracked"]);
  await writeFile(join(root, "new.txt"), "current content\n");
  await writeFile(join(root, "renamed file.txt"), "worktree changes\n");
  const after = await git.readState(root);
  assert.equal(after.stashes[0].stash, "stash@{0}");
  assert.deepEqual(after.stashes[0].parents, [head]);
  assert.ok(after.changes.some(({ status, path }) => status === "??" && path === "new.txt"));
  const workPatch = await git.patch(root, { from: head, to: "worktree", path: "new.txt", untracked: true });
  assert.match(workPatch.text, /\+current content/);
  const membership = await git.membership(root, feature, after);
  assert.equal(membership.head, true);
  assert.ok(membership.refs.includes("feature/topic"));
  assert.deepEqual(membership.stashes, ["stash@{0}"]);
  await output(root, ["switch", "--detach", head]);
  assert.equal((await git.readState(root)).branch, null);
});

test("session plans, confirms, refreshes, preserves review progress and reports a merge conflict", async (context) => {
  const { root, head, feature } = await fixture(context);
  const adapter = host(root);
  let session = createSession(git, adapter);
  const initial = await session.dispatch("initialize");
  const args = { root: initial.root };
  const prepared = await session.dispatch("prepare", { ...args, kind: "commit", key: feature,
    action: "branch-create", values: { name: "from-graph" } });
  const created = await session.dispatch("execute", { ...args, token: prepared.token });
  assert.equal(created.error, "");
  assert.ok(created.graph.refs.some(({ name, id }) => name === "from-graph" && id === feature));
  await assert.rejects(session.dispatch("execute", { ...args, token: prepared.token }), /Prepare/);
  const comparison = { ...args, from: null, to: feature };
  await session.dispatch("review", { ...comparison, action: "start" });
  await session.dispatch("review", { ...comparison, action: "mark", path: "feature.txt", checked: true });
  session = createSession(git, adapter);
  await session.dispatch("initialize");
  assert.deepEqual((await session.dispatch("details", comparison)).review.files, ["feature.txt"]);
  const saved = await session.dispatch("savedReviews", args);
  assert.equal(saved[0].files, 1);
  assert.deepEqual(await session.dispatch("savedReviews", { ...args, end: "*" }), []);
  assert.equal((await session.dispatch("details", comparison)).review, null);

  await writeFile(join(root, "expendable.txt"), "scratch");
  await session.dispatch("refresh", args);
  const clean = await session.dispatch("prepare", { ...args, kind: "worktree", action: "clean" });
  assert.match(clean.preview, /expendable.txt/);
  await assert.rejects(session.dispatch("execute", { ...args, token: clean.token }), /Confirm/);
  const cleaned = await session.dispatch("execute", { ...args, token: clean.token, confirm: true });
  assert.equal(cleaned.error, "");
  assert.equal(cleaned.graph.changed, 0);

  await output(root, ["switch", "-c", "conflict", head]);
  await writeFile(join(root, "main.txt"), "conflict branch\n");
  await output(root, ["commit", "-am", "Conflict branch"]);
  await output(root, ["switch", "main"]);
  await writeFile(join(root, "main.txt"), "current branch\n");
  await output(root, ["commit", "-am", "Current branch"]);
  await session.dispatch("refresh", args);
  const merge = await session.dispatch("prepare", { ...args, kind: "branch", key: "refs/heads/conflict", action: "merge" });
  const conflict = await session.dispatch("execute", { ...args, token: merge.token });
  assert.match(conflict.error, /CONFLICT|merge failed/i);
  assert.ok(conflict.graph.rows.some(({ id }) => id === "worktree"));
  await output(root, ["merge", "--abort"]);
});

test("unborn repositories load as empty and can show staged patches", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "mayoi-git-graph-empty-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  await output(dir, ["init", "-b", "main"]);
  const session = createSession(git, host(dir));
  const start = await session.dispatch("initialize");
  assert.equal(start.head, null);
  assert.deepEqual(start.rows, []);
  await writeFile(join(dir, "staged.txt"), "first addition\n");
  await output(dir, ["add", "staged.txt"]);
  await writeFile(join(dir, "staged.txt"), "first addition\nsecond change\n");
  const next = await session.dispatch("refresh", { root: start.root });
  assert.equal(next.rows[0].id, "worktree");
  const diff = await session.dispatch("patch", { root: start.root, from: null, to: "worktree", path: "staged.txt" });
  assert.match(diff.text, /\+second change/);
  const staged = await session.dispatch("patch", { root: start.root, from: null, to: "worktree",
    path: "staged.txt", stagedOnly: true });
  assert.match(staged.text, /\+first addition/);
  assert.doesNotMatch(staged.text, /second change/);
});

test("remote actions publish to a local bare repository and reject a stale destructive preview", async (context) => {
  const { folder, root, first } = await fixture(context);
  const remote = join(folder, "remote with spaces.git");
  await mkdir(remote);
  await output(remote, ["init", "--bare", "-b", "main"]);
  const session = createSession(git, host(root));
  const graph = await session.dispatch("initialize");
  const args = { root: graph.root };

  async function operation(action, target, values) {
    const plan = await session.dispatch("prepare", { ...args, ...target, action, values });
    const result = await session.dispatch("execute", { ...args, token: plan.token, confirm: Boolean(plan.impact) });
    assert.equal(result.error, "");
    return result.graph;
  }

  await operation("remote-add", { kind: "repository" }, { name: "origin", url: remote });
  const pushed = await operation("push", { kind: "branch", key: "refs/heads/main" }, {
    remote: "origin", branch: "main", tracking: true
  });
  assert.ok(pushed.refs.some(({ fullName }) => fullName === "refs/remotes/origin/main"));
  assert.equal(await output(remote, ["rev-parse", "HEAD"]), pushed.head);
  await operation("tag-push", { kind: "tag", key: "refs/tags/v1" }, { remote: "origin" });
  assert.equal(await output(remote, ["rev-parse", "refs/tags/v1^{}"]), pushed.head);
  await operation("fetch", { kind: "repository" }, { remote: "*", prune: true });

  const plan = await session.dispatch("prepare", { ...args, kind: "commit", key: first,
    action: "reset", values: { mode: "hard" } });
  await writeFile(join(root, "after-preview.txt"), "Keep this file.");
  const stale = await session.dispatch("execute", { ...args, token: plan.token, confirm: true });
  assert.match(stale.error, /changed after the action preview/);
  assert.equal(stale.graph.head, pushed.head);
});

test("linked worktrees, branch filtering, cherry-pick, revert and stash actions work through the session", async (context) => {
  const { folder, root, first, feature, main } = await fixture(context);
  const linked = join(folder, "linked worktree");
  await output(root, ["worktree", "add", "--detach", linked, first]);
  const session = createSession(git, host(root));
  const initial = await session.dispatch("initialize");
  const args = { root: initial.root };
  const linkedRepo = initial.repositories.find(({ name }) => name === "linked worktree");
  assert.ok(linkedRepo);
  const other = await session.dispatch("selectRepository", { root: linkedRepo.path });
  assert.equal(other.head, first);
  assert.equal(other.branch, null);
  const restored = await session.dispatch("selectRepository", args);
  const filtered = await session.dispatch("preferences", {
    ...args, values: { ...restored.prefs, branches: ["refs/heads/feature/topic"] }
  });
  assert.ok(filtered.rows.some(({ id }) => id === feature));
  assert.ok(filtered.rows.every(({ id }) => id !== main));
  await session.dispatch("preferences", { ...args, values: restored.prefs });

  const perform = async (action, target, values) => {
    const plan = await session.dispatch("prepare", { ...args, ...target, action, values });
    const result = await session.dispatch("execute", { ...args, token: plan.token, confirm: Boolean(plan.impact) });
    assert.equal(result.error, "");
    return result.graph;
  };
  const branch = await perform("branch-create", { kind: "commit", key: first },
    { name: "operations", switch: true });
  assert.equal(branch.branch, "operations");
  const picked = await perform("cherry-pick", { kind: "commit", key: feature });
  assert.match(await output(root, ["show", "HEAD:feature.txt"]), /feature/);
  const reverted = await perform("revert", { kind: "commit", key: picked.head });
  assert.match(reverted.rows[0].subject, /Revert.*Feature branch/);
  assert.equal(await output(root, ["ls-tree", "--name-only", "HEAD", "feature.txt"]), "");

  await writeFile(join(root, "stash.txt"), "temporary contents\n");
  await session.dispatch("refresh", args);
  const stashed = await perform("stash-save", { kind: "worktree" }, { untracked: true, message: "Session stash" });
  const entry = stashed.rows.find(({ stash }) => stash);
  assert.ok(entry);
  assert.equal(stashed.changed, 0);
  const popped = await perform("stash-pop", { kind: "stash", key: entry.id });
  assert.equal(popped.stashCount, 0);
  assert.equal(popped.changed, 1);
  assert.match(await output(root, ["status", "--short"]), /stash\.txt/);
});
