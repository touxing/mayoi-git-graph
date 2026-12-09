const logFormat = "%H%x00%P%x00%an%x00%ae%x00%aI%x00%cI%x00%s";
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maxPatch = 180_000;

export const WORKTREE = "worktree";
export const isOid = (value) => typeof value === "string" && oidPattern.test(value);

export function gitPath(root, path) {
  const separator = root.endsWith("/") || root.endsWith("\\") ? "" : "/";
  return root + separator + path;
}

export function filePath(path) {
  if (typeof path !== "string" || !path || /[\0]/.test(path) ||
      /^(?:[A-Za-z]:|[/\\])/.test(path) || path.split(/[/\\]/).some((part) => part === ".." || part.toLowerCase() === ".git")) {
    throw new Error("Invalid repository file path.");
  }
  return path;
}

function records(output, width) {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % width) throw new Error("Git returned an incomplete record.");
  const result = [];
  for (let offset = 0; offset < fields.length; offset += width) {
    result.push(fields.slice(offset, offset + width));
  }
  return result;
}

const lines = (output) => output.split(/\r?\n/).filter(Boolean);

function commitFromRecord([id, parents, author, email, date, committedAt, subject]) {
  return { id, parents: parents.split(" ").filter(isOid), author, email, date, committedAt, subject };
}

export function parseCommits(output) {
  return records(output, 7).map(commitFromRecord);
}

export function parseChanges(output) {
  const fields = output.split("\0");
  const changes = [];
  for (let index = 0; index < fields.length && fields[index];) {
    const status = fields[index++];
    const before = fields[index++];
    const renamed = /^[RC]/.test(status);
    const path = renamed ? fields[index++] : before;
    if (!path || !before) throw new Error("Git returned an incomplete file change.");
    changes.push({ status, path, ...(renamed ? { before } : {}) });
  }
  return changes;
}

export function parseStatus(output) {
  const fields = output.split("\0");
  const changes = [];
  for (let index = 0; index < fields.length && fields[index];) {
    const field = fields[index++];
    const status = field.slice(0, 2);
    const path = field.slice(3);
    const before = /[RC]/.test(status) ? fields[index++] : undefined;
    changes.push({ status, path, ...(before ? { before } : {}) });
  }
  return changes;
}

function parseRefs(output) {
  return lines(output).flatMap((line) => {
    const [fullName, id, objectType, peeledId, peeledType, symbolic, upstream] = line.split("\0");
    const type = fullName.startsWith("refs/heads/") ? "branch" :
      fullName.startsWith("refs/remotes/") ? "remote" : "tag";
    const name = fullName.replace(/^refs\/(?:heads|remotes|tags)\//, "");
    if (!isOid(id)) return [];
    return [{
      fullName, name, type, id: objectType === "tag" && peeledType === "commit" ? peeledId : id,
      navigable: objectType === "commit" || peeledType === "commit",
      annotated: objectType === "tag", symbolic, upstream
    }];
  });
}

export function createGit(run) {
  async function invoke(root, args, { accept = [0], input, timeout = 25_000 } = {}) {
    const options = { cwd: root, timeout };
    if (input !== undefined) options.input = input;
    const result = await run("git", ["--no-pager", "-c", "color.ui=false", "-c", "core.quotepath=false", ...args], options);
    if (!accept.includes(result.code)) {
      const message = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
      throw new Error(message.slice(0, 40_000) || `Git exited with code ${result.code}.`);
    }
    return result;
  }

  async function output(root, args, options) {
    return (await invoke(root, args, options)).stdout;
  }

  async function repository(path) {
    if (!path) return null;
    const result = await invoke(path, ["rev-parse", "--show-toplevel"], { accept: [0, 128] });
    if (result.code === 0) return result.stdout.replace(/\r?\n$/, "");
    if (/not a git repository|must be run in a work tree/i.test(result.stderr)) return null;
    throw new Error(result.stderr.trim());
  }

  async function worktrees(root) {
    const text = await output(root, ["worktree", "list", "--porcelain", "-z"]);
    return text.split("\0").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
  }

  async function submodules(root) {
    const text = await output(root, ["ls-files", "--stage", "-z"]);
    return text.split("\0").filter((entry) => entry.startsWith("160000 ") && entry.includes("\t"))
      .map((entry) => gitPath(root, entry.slice(entry.indexOf("\t") + 1)));
  }

  async function readState(root, { showUntracked = true } = {}) {
    const refFormat = "%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)%00%(upstream:short)";
    const [headResult, branchResult, refsText, stashText, statusText, remoteText] = await Promise.all([
      invoke(root, ["rev-parse", "--verify", "HEAD"], { accept: [0, 128] }),
      invoke(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { accept: [0, 1] }),
      output(root, ["for-each-ref", `--format=${refFormat}`, "refs/heads", "refs/remotes", "refs/tags"]),
      output(root, ["stash", "list", "-z", `--format=${logFormat}%x00%gd`]),
      output(root, ["status", "--porcelain=v1", "-z", showUntracked ? "--untracked-files=all" : "--untracked-files=no"]),
      output(root, ["remote", "-v"])
    ]);
    const remotes = new Map();
    for (const line of lines(remoteText)) {
      const match = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line);
      if (!match) continue;
      const [, name, url, direction] = match;
      const remote = remotes.get(name) ?? { name };
      remote[direction] ??= url;
      remotes.set(name, remote);
    }
    return {
      head: headResult.code === 0 ? headResult.stdout.trim() : null,
      branch: branchResult.code === 0 ? branchResult.stdout.trim() : null,
      refs: parseRefs(refsText),
      stashes: records(stashText, 8).map((entry) => {
        const commit = commitFromRecord(entry);
        return { ...commit, parents: commit.parents.slice(0, 1), stash: entry[7] };
      }),
      changes: parseStatus(statusText),
      remotes: Array.from(remotes.values())
    };
  }

  async function history(root, tips, { offset = 0, limit = 150, order = "topo", firstParent = false,
    reflog = false, useMailmap = false } = {}) {
    if (!tips.length && !reflog) return { commits: [], more: false };
    if (!tips.every(isOid)) throw new Error("Invalid Git history tip.");
    const orderArgument = { topo: "--topo-order", date: "--date-order", author: "--author-date-order" }[order] ?? "--topo-order";
    const revisions = [...new Set(tips)].join("\n");
    const format = useMailmap ? logFormat.replace("%an", "%aN").replace("%ae", "%aE") : logFormat;
    const text = await output(root, [
      "log", "-z", "--encoding=UTF-8", "--no-decorate", orderArgument, `--format=${format}`,
      `--skip=${offset}`, `--max-count=${limit + 1}`, ...(firstParent ? ["--first-parent"] : []),
      ...(reflog ? ["--reflog"] : []), "--stdin"
    ], { input: revisions ? revisions + "\n" : "" });
    const commits = parseCommits(text);
    return { commits: commits.slice(0, limit), more: commits.length > limit };
  }

  async function describe(root, id, { useMailmap = false, showSignatures = false } = {}) {
    if (!isOid(id)) throw new Error("Invalid commit.");
    const format = useMailmap ? logFormat.replace("%an", "%aN").replace("%ae", "%aE") + "%x00%cN%x00%cE" :
      logFormat + "%x00%cn%x00%ce";
    const text = await output(root, ["show", "-s", "--encoding=UTF-8",
      `--format=${format}%x00%B`, id, "--"]);
    const entry = text.split("\0");
    const details = { ...commitFromRecord(entry), committer: entry[7], committerEmail: entry[8], body: entry[9]?.trimEnd() ?? "" };
    if (showSignatures) {
      const [status, signer] = (await output(root, ["show", "-s", "--format=%G?%x00%GS", id, "--"])).trimEnd().split("\0");
      details.signature = { status, signer };
    }
    return details;
  }

  async function membership(root, id, state) {
    if (!isOid(id)) throw new Error("Invalid commit.");
    const ancestor = (tip) => invoke(root, ["merge-base", "--is-ancestor", id, tip], { accept: [0, 1] });
    const [refs, head, stashes] = await Promise.all([
      output(root, ["for-each-ref", "--format=%(refname:short)", "--contains", id, "refs/heads", "refs/remotes", "refs/tags"]),
      state.head ? ancestor(state.head) : null,
      Promise.all(state.stashes.slice(0, 30).map(async (entry) => (await ancestor(entry.id)).code === 0 ? entry.stash : null))
    ]);
    return { head: head?.code === 0, refs: lines(refs), stashes: stashes.filter(Boolean) };
  }

  async function changes(root, { from, to, workingChanges = [] }) {
    if (to === WORKTREE && from === null) return workingChanges;
    if (to === WORKTREE && !isOid(from)) throw new Error("Select a commit to compare with the working tree.");
    if (to !== WORKTREE && !isOid(to)) throw new Error("Invalid comparison revision.");
    if (from !== null && !isOid(from)) throw new Error("Invalid base revision.");
    const single = from === null;
    const args = single
      ? ["show", "--format=", "--root", "--diff-merges=first-parent", "--name-status", "-z", "-M", to]
      : ["diff", "--no-ext-diff", "--name-status", "-z", "-M", from, ...(to === WORKTREE ? [] : [to])];
    const result = parseChanges(await output(root, [...args, "--"]));
    if (to === WORKTREE) {
      const changed = new Set(result.map((item) => item.path));
      result.push(...workingChanges.filter((item) => item.status === "??" && !changed.has(item.path)));
    }
    return result;
  }

  async function patch(root, { from, to, head, path, before, untracked, stagedOnly = false }) {
    const paths = [...new Set([before, path].filter(Boolean))].map(filePath);
    const options = ["--no-ext-diff", "--no-textconv", "--no-color", "-M"];
    let args;
    if (to === WORKTREE && untracked && !stagedOnly) {
      args = ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--", "/dev/null", filePath(path)];
    } else if (to === WORKTREE) {
      const base = from ?? head ?? (await output(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).trim();
      if (!isOid(base)) throw new Error("Invalid base revision.");
      args = ["--literal-pathspecs", "diff", ...options, ...(stagedOnly ? ["--cached"] : []), base, "--", ...paths];
    } else if (isOid(to) && !from) {
      args = ["--literal-pathspecs", "show", "--format=", "--root", "--diff-merges=first-parent", "-p",
        ...options, to, "--", ...paths];
    } else if (isOid(to) && isOid(from)) {
      args = ["--literal-pathspecs", "diff", ...options, from, to, "--", ...paths];
    } else {
      throw new Error("Invalid comparison revision.");
    }
    const text = await output(root, args, { accept: untracked ? [0, 1] : [0] });
    return { text: text.slice(0, maxPatch), truncated: text.length > maxPatch };
  }

  async function tag(root, ref) {
    if (ref.type !== "tag" || !ref.fullName.startsWith("refs/tags/")) throw new Error("Invalid tag.");
    return output(root, ["for-each-ref", "--count=1", "--format=%(taggername)%0a%(taggeremail)%0a%(taggerdate:iso-strict)%0a%(contents)",
      ref.fullName]);
  }

  return { invoke, output, repository, worktrees, submodules, readState, history, describe, changes, patch, tag, membership };
}
