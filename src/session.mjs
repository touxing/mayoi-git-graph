import { listActions, planAction } from "./actions.mjs";
import { filePath, gitPath, isOid, WORKTREE } from "./git.mjs";
import { historyTips, layoutGraph, mergeGraphRows } from "./graph.mjs";

const defaults = {
  showRemotes: true, showRemoteHeads: true, showTags: true, tagHistory: true, showStashes: true,
  showWorking: true, showUntracked: true, firstParent: false, reflog: false, order: "topo", branches: [],
  branchPattern: "", pageSize: 150, autoPage: false, edgeStyle: "smooth", palette: "default",
  showAuthor: true, showDate: true, showHash: true, dateType: "author", mutedMerges: false,
  openAtHead: false, theme: "system", issueUrl: "", prUrl: "", badgeDate: "relative",
  useMailmap: false, showSignatures: false, markdown: true, combineLabels: false, columnWidths: {},
  showAvatars: false, emoji: true, emojiMappings: ""
};

const options = {
  order: ["topo", "date", "author"], edgeStyle: ["smooth", "angular"], palette: ["default", "vivid", "pastel"],
  dateType: ["author", "commit"], theme: ["system", "light", "dark"], badgeDate: ["relative", "absolute"]
};

const settingsFile = ".git-graph.json";

function preferences(input = {}) {
  const result = { ...defaults };
  for (const key of Object.keys(defaults)) {
    const value = input[key];
    if (typeof defaults[key] === "boolean" && typeof value === "boolean") result[key] = value;
    if (options[key]?.includes(value)) result[key] = value;
    if (["branchPattern", "issueUrl", "prUrl", "emojiMappings"].includes(key) && typeof value === "string") result[key] = value.slice(0, 8192);
  }
  if (Array.isArray(input.branches)) {
    result.branches = input.branches.filter((branch) => typeof branch === "string" && /^refs\/(heads|remotes)\//.test(branch)).slice(0, 512);
  }
  if (Number.isInteger(input.pageSize)) result.pageSize = Math.min(500, Math.max(25, input.pageSize));
  if (input.columnWidths && typeof input.columnWidths === "object") {
    result.columnWidths = Object.fromEntries(["graph", "author", "date", "hash"].flatMap((key) => {
      const width = input.columnWidths[key];
      return Number.isInteger(width) ? [[key, Math.max(44, Math.min(width, 320))]] : [];
    }));
  }
  return result;
}

function remotePath(reference, resolved) {
  const prefix = reference.match(/^\/(?:ssh|wsl):[^/]+/)?.[0];
  return prefix && resolved.startsWith("/") && !resolved.startsWith(prefix + "/") ? prefix + resolved : resolved;
}

export function parentPath(path) {
  return path.replace(/[^/\\]+$/, "").replace(/(?<=[^:/\\])[/\\]$/, "");
}

function displayName(root) {
  return root.replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) || root;
}

function publicRef(ref) {
  return { ...ref, key: ref.fullName };
}

function relevantState(state, plan) {
  return JSON.stringify({
    head: state.head, branch: state.branch, refs: state.refs, stashes: state.stashes.map(({ id }) => id),
    changes: plan.impact ? state.changes : undefined,
    remotes: state.remotes
  });
}

function webLink(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function pullRequestUrl(remote, source, destination, template) {
  const values = { source: encodeURIComponent(source), target: encodeURIComponent(destination) };
  if (template) return webLink(template.replace(/\{(source|target)\}/g, (_match, key) => values[key]));
  const normalized = remote?.fetch?.replace(/^([^@/]+@)?([^:/]+):(?=[^/])/, "https://$2/")
    .replace(/^ssh:\/\/(?:[^@/]+@)?/, "https://").replace(/\.git\/?$/, "").replace(/\/$/, "");
  const base = normalized && webLink(normalized);
  if (!base) return null;
  const host = new URL(base).hostname;
  if (host === "github.com") return base + `/compare/${values.target}...${values.source}?expand=1`;
  if (host === "gitlab.com") return base + `/-/merge_requests/new?merge_request%5Bsource_branch%5D=${values.source}&merge_request%5Btarget_branch%5D=${values.target}`;
  if (host === "bitbucket.org") return base + `/pull-requests/new?source=${values.source}&dest=${values.target}`;
  return null;
}

export function createSession(git, host) {
  const repositories = new Map();
  let root = null;
  let state = null;
  let picks = defaults;
  let commits = [];
  let visibleCommits = new Map();
  let tips = [];
  let more = false;
  let generation = 0;
  let pending = null;
  let sequence = 0;
  let busy = false;

  const storageKey = "git-graph-settings";

  async function addCandidate(path) {
    if (!path) return null;
    if (repositories.has(path)) return path;
    const discovered = await git.repository(path);
    if (!discovered) return null;
    const canonical = remotePath(path, discovered);
    repositories.set(canonical, { path: canonical, name: displayName(canonical) });
    return canonical;
  }

  async function discover(preferred) {
    repositories.clear();
    const folder = await host.root();
    const active = await host.activePath();
    const remembered = await host.get("git-graph-repositories") ?? [];
    const requested = preferred ? await addCandidate(preferred).catch(() => null) : null;
    const activeRepository = active ? await addCandidate(parentPath(active)).catch(() => null) : null;
    const primary = folder ? await addCandidate(folder) : null;
    const markers = folder ? await host.findRepositories() : [];
    const candidates = [...new Set([...remembered, ...markers])].slice(0, 100);
    for (const candidate of candidates) await addCandidate(candidate).catch(() => null);
    const work = Array.from(repositories.keys()).slice(0, 100);
    for (const candidate of work) {
      const [trees, modules] = await Promise.all([
        git.worktrees(candidate).catch(() => []), git.submodules(candidate).catch(() => [])
      ]);
      for (const path of [...trees, ...modules].slice(0, 100)) {
        await addCandidate(remotePath(candidate, path)).catch(() => null);
      }
    }
    return requested ?? activeRepository ?? primary ?? repositories.keys().next().value ?? null;
  }

  function response() {
    const refs = state?.refs ?? [];
    const graphRefs = refs.filter((ref) => ref.type === "branch" || (
      ref.type === "remote" ? picks.showRemotes && (picks.showRemoteHeads || !ref.symbolic) : picks.showTags
    )).map(publicRef);
    const working = picks.showWorking && state?.changes.length > 0;
    const filtered = picks.branches.length > 0 || Boolean(picks.branchPattern);
    const loaded = new Set(commits.map(({ id }) => id));
    const stashes = picks.showStashes
      ? (state?.stashes ?? []).filter((stash) => !filtered || loaded.has(stash.parents[0])) : [];
    const rows = layoutGraph(mergeGraphRows(
      picks.firstParent ? commits.map((commit) => ({ ...commit, graphParents: commit.parents.slice(0, 1) })) : commits,
      stashes, working, state?.head
    ));
    visibleCommits = new Map(rows.filter(({ id }) => id !== WORKTREE).map((commit) => [commit.id, commit]));
    return {
      root, repositories: Array.from(repositories.values()), prefs: picks,
      head: state?.head ?? null, branch: state?.branch ?? null, refs: graphRefs, rows, more,
      branches: refs.filter(({ type, symbolic }) => type !== "tag" && !symbolic).map(publicRef),
      remotes: state?.remotes ?? [], changed: state?.changes.length ?? 0,
      stashCount: stashes.length
    };
  }

  async function load(rootPath, overrides) {
    const request = ++generation;
    if (rootPath && !repositories.has(rootPath)) throw new Error("Choose a repository from the list.");
    if (busy) throw new Error("Wait for the current Git operation to finish.");
    const saved = await host.get(storageKey) ?? {};
    let shared;
    if (rootPath && !overrides && !saved[rootPath] && host.read) {
      const text = await host.read(gitPath(rootPath, settingsFile)).catch(() => "");
      if (text) {
        try { shared = JSON.parse(text); } catch { /* A malformed shared file leaves the default preferences in place. */ }
      }
    }
    const config = preferences(overrides ?? saved[rootPath] ?? shared);
    if (rootPath === null) {
      root = null;
      state = null;
      commits = [];
      tips = [];
      more = false;
      pending = null;
      picks = config;
      return response();
    }
    const nextState = await git.readState(rootPath, config);
    const nextTips = historyTips(nextState, config);
    const page = await git.history(rootPath, nextTips, { ...config, limit: config.pageSize,
      reflog: config.reflog && !config.branches.length && !config.branchPattern });
    if (request !== generation) throw new Error("Repository selection changed. Refresh the graph.");
    if (overrides) await host.set(storageKey, { ...saved, [rootPath]: config });
    root = rootPath;
    picks = config;
    state = nextState;
    tips = nextTips;
    commits = page.commits;
    more = page.more;
    pending = null;
    return response();
  }

  function assertRoot(expected = root) {
    if (!root || !state) throw new Error("Open a Git repository first.");
    if (expected !== root) throw new Error("The active repository changed.");
    return root;
  }

  function targetOf(kind, key) {
    if (kind === "repository") return { type: kind };
    if (kind === WORKTREE) return { type: WORKTREE };
    if (kind === "commit" || kind === "stash") {
      const item = visibleCommits.get(key);
      if (item && (kind === "stash") === Boolean(item.stash)) return { ...item, type: kind };
    } else if (kind === "remote-config") {
      const remote = state.remotes.find(({ name }) => name === key);
      if (remote) return { ...remote, type: kind };
    } else {
      const ref = state.refs.find(({ fullName, type, symbolic }) => fullName === key && type === kind && !symbolic);
      if (ref) return ref;
    }
    throw new Error("The selected Git target is no longer available. Refresh the graph.");
  }

  function revisions(from, to) {
    if (from !== null && !visibleCommits.has(from)) throw new Error("Choose a loaded base revision.");
    if (to !== WORKTREE && !visibleCommits.has(to)) throw new Error("Choose a loaded comparison revision.");
    return { from, to, head: state.head, workingChanges: state.changes };
  }

  async function comparison(request) {
    const current = assertRoot(request.root);
    const options = revisions(request.from, request.to);
    return git.changes(current, options);
  }

  async function patch(request) {
    const current = assertRoot(request.root);
    const options = revisions(request.from, request.to);
    const change = (await git.changes(current, options)).find((entry) => entry.path === request.path);
    if (!change) throw new Error("This file is no longer part of the comparison.");
    return git.patch(current, { ...options, path: change.path, before: change.before,
      untracked: change.status === "??", stagedOnly: request.stagedOnly === true });
  }

  function reviewKey(rootPath, from, to) {
    return JSON.stringify([rootPath, from, to]);
  }

  async function review(request, update) {
    const current = assertRoot(request.root);
    revisions(request.from, request.to);
    if (request.to === WORKTREE) throw new Error("Select a committed revision to review.");
    const key = reviewKey(current, request.from, request.to);
    const saved = await host.get("git-graph-reviews") ?? {};
    const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const all = Object.fromEntries(Object.entries(saved).filter(([, item]) => item.updated >= cutoff));
    if (update) {
      if (request.action === "end") {
        delete all[key];
      } else {
        const entry = all[key] ?? { files: [] };
        if (request.action === "mark") {
          if (!(await comparison(request)).some(({ path }) => path === request.path)) throw new Error("Invalid reviewed file.");
          entry.files = request.checked ? [...new Set([...entry.files, request.path])] : entry.files.filter((path) => path !== request.path);
        }
        if (request.action !== "mark" && request.action !== "start") throw new Error("Unknown review action.");
        all[key] = { ...entry, updated: Date.now() };
      }
      await host.set("git-graph-reviews", all);
    }
    return all[key] ?? null;
  }

  async function prepare(request) {
    const current = assertRoot(request.root);
    if (busy) throw new Error("Wait for the current Git operation to finish.");
    const target = targetOf(request.kind, request.key);
    const plan = planAction(request.action, target, request.values, { state });
    const live = await git.readState(current);
    const currentState = state.changes.some(({ status }) => status === "??") || picks.showUntracked
      ? live : { ...live, changes: live.changes.filter(({ status }) => status !== "??") };
    if (relevantState(state, plan) !== relevantState(currentState, plan)) {
      throw new Error("The repository changed. Refresh the graph before running this action.");
    }
    if (plan.id === "drop-commit") {
      const firstParent = await git.output(current, ["rev-list", "--first-parent", "HEAD"]);
      if (!firstParent.split(/\r?\n/).includes(target.id)) {
        throw new Error("Select a commit on the current branch’s first-parent history to drop it.");
      }
    }
    const preview = plan.id === "clean"
      ? await git.output(current, [...plan.args, "--dry-run"]) : "";
    const token = String(++sequence);
    pending = { token, root: current, plan, digest: relevantState(live, plan), preview };
    return { token, label: plan.label, args: plan.args, impact: plan.impact, preview };
  }

  async function execute(request) {
    const current = assertRoot(request.root);
    const operation = pending;
    if (busy || !operation || request.token !== operation.token || operation.root !== current) {
      throw new Error("Prepare this operation again.");
    }
    if (operation.plan.impact && request.confirm !== true) throw new Error("Confirm the operation first.");
    pending = null;
    busy = true;
    let output = "";
    let error = "";
    try {
      const live = await git.readState(current);
      if (relevantState(live, operation.plan) !== operation.digest) {
        throw new Error("The repository changed after the action preview.");
      }
      if (operation.plan.id === "clean" && operation.preview !== await git.output(current, [...operation.plan.args, "--dry-run"])) {
        throw new Error("The list of untracked files changed after the preview.");
      }
      const result = await git.invoke(current, ["-c", "core.editor=true", ...operation.plan.args], { timeout: 120_000 });
      output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n").slice(0, 40_000);
    } catch (err) {
      error = err.message;
    } finally {
      busy = false;
    }
    let graph = null;
    try {
      graph = await load(current);
    } catch (err) {
      error += (error ? "\n" : "") + err.message;
    }
    return { graph, output, error };
  }

  return {
    async dispatch(method, request = {}) {
      switch (method) {
        case "initialize":
          return load(await discover(request.preferred));
        case "addRepository": {
          const path = await host.prompt({ title: "Path to a Git working tree", value: root ?? await host.root() ?? "" });
          if (!path) return response();
          const added = await addCandidate(path);
          if (!added) throw new Error("That folder is outside a Git working tree.");
          const remembered = await host.get("git-graph-repositories") ?? [];
          await host.set("git-graph-repositories", [...new Set([...remembered, added])]);
          return load(added);
        }
        case "selectRepository":
          return load(request.root);
        case "refresh":
          return load(assertRoot(request.root));
        case "preferences":
          return load(assertRoot(request.root), request.values);
        case "exportSettings": {
          const current = assertRoot(request.root);
          const path = gitPath(current, settingsFile);
          const exists = Boolean(await host.stat(path));
          if (request.write === true) {
            if (exists && request.replace !== true) throw new Error("Confirm replacement of the existing settings file.");
            await host.write(path, JSON.stringify(picks, null, 2) + "\n");
          }
          return { path, exists };
        }
        case "more": {
          const current = assertRoot(request.root);
          const requestGeneration = generation;
          if (!more) return response();
          const offset = commits.length;
          const page = await git.history(current, tips, { ...picks, offset, limit: picks.pageSize,
            reflog: picks.reflog && !picks.branches.length && !picks.branchPattern });
          if (requestGeneration !== generation || offset !== commits.length) return response();
          const known = new Set(commits.map(({ id }) => id));
          commits.push(...page.commits.filter(({ id }) => !known.has(id)));
          more = page.more;
          return response();
        }
        case "details": {
          const current = assertRoot(request.root);
          const changes = await comparison(request);
          const commit = request.from === null && request.to !== WORKTREE ? await git.describe(current, request.to, picks) : null;
          const activeReview = request.to === WORKTREE ? null : await review(request, false);
          return { changes, commit, review: activeReview };
        }
        case "patch":
          return patch(request);
        case "editorDiff": {
          const result = await patch(request);
          await host.openText(result.text, { title: request.path + " · Git diff", language: "diff" });
          return null;
        }
        case "openFile": {
          const current = assertRoot(request.root);
          const change = (await comparison(request)).find(({ path }) => path === request.path);
          if (!change) throw new Error("Invalid changed file.");
          const path = filePath(change.path);
          if (request.historical && isOid(request.to)) {
            const text = await git.output(current, ["cat-file", "blob", `${request.to}:${path}`]);
            if (text.includes("\0") || text.length > 1_000_000) throw new Error("This historical file is binary or too large for a text tab.");
            await host.openText(text, { title: `${path} · ${request.to.slice(0, 8)}` });
          } else {
            await host.open(gitPath(current, path));
          }
          return null;
        }
        case "review":
          return review(request, true);
        case "savedReviews": {
          const current = assertRoot(request.root);
          const all = await host.get("git-graph-reviews") ?? {};
          const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
          const entries = Object.entries(all).flatMap(([key, item]) => {
            const [repository, from, to] = JSON.parse(key);
            return repository === current && item.updated >= cutoff
              ? [{ key, from, to, files: item.files.length }] : [];
          });
          if (request.end === "*" || entries.some(({ key }) => key === request.end)) {
            for (const { key } of entries) if (request.end === "*" || request.end === key) delete all[key];
            await host.set("git-graph-reviews", all);
            return entries.filter(({ key }) => request.end !== "*" && request.end !== key);
          }
          return entries;
        }
        case "membership": {
          const current = assertRoot(request.root);
          if (!visibleCommits.has(request.key)) throw new Error("Choose a loaded commit.");
          return git.membership(current, request.key, state);
        }
        case "actions":
          assertRoot(request.root);
          return listActions(targetOf(request.kind, request.key), { state });
        case "prepare":
          return prepare(request);
        case "execute":
          return execute(request);
        case "tag": {
          const current = assertRoot(request.root);
          return git.tag(current, targetOf("tag", request.key));
        }
        case "pullRequest": {
          assertRoot(request.root);
          const ref = targetOf("branch", request.key);
          const remote = state.remotes.find(({ name }) => name === request.remote);
          const target = request.target;
          if (typeof target !== "string" || !target || target.length > 256) throw new Error("Enter a destination branch.");
          const url = pullRequestUrl(remote, ref.name, target, picks.prUrl);
          if (!url) throw new Error("Configure a pull request URL template or select a supported remote.");
          return url;
        }
        default:
          throw new Error("Unknown Git Graph request.");
      }
    }
  };
}
