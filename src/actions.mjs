import { isOid, WORKTREE } from "./git.mjs";

const kinds = {
  all: ["repository", "branch", "remote", "tag", "commit", "stash", "worktree"],
  revisions: ["branch", "remote", "tag", "commit", "stash"],
  branch: ["branch"],
  worktree: ["worktree"]
};

const option = (name, label, choices, value = "") => ({
  name, label, choices, value, required: true
});
const text = (name, label, value = "", required = true) => ({ name, label, value, required });
const check = (name, label, value = false) => ({ name, label, value, checkbox: true });

function action(id, label, targets, fields, plan, impact) {
  return { id, label, targets, fields, plan, impact };
}

const noFields = () => [];
const branchName = (value) => name(value, "branch");
const tagName = (value) => name(value, "tag");

function name(value, type) {
  if (!value || value.startsWith("-") || value.startsWith("/") || value.endsWith("/") ||
      /[\s~^:?*\[\\\u0000-\u001f\u007f]/.test(value) || value.includes("..") || value.includes("@{") ||
      value.endsWith(".") || value === "@" || value === "HEAD" ||
      value.split("/").some((segment) => !segment || segment.startsWith(".") || segment.endsWith(".lock"))) {
    throw new Error(`Invalid ${type} name.`);
  }
  return value;
}

const remoteNames = (context) => context.state.remotes.map(({ name }) => ({ value: name, label: name }));
const firstRemote = (context) => remoteNames(context)[0]?.value ?? "";
const remoteField = (context) => option("remote", "Remote", remoteNames(context), firstRemote(context));
const tip = (target) => {
  if (!isOid(target.id)) throw new Error("That target does not reference a commit.");
  return target.id;
};
const remoteBranch = (context, target) => {
  const remote = context.state.remotes.filter(({ name }) => target.name.startsWith(name + "/"))
    .sort((left, right) => right.name.length - left.name.length)[0]?.name;
  if (!remote) throw new Error("This remote-tracking branch has no configured remote.");
  return { remote, branch: target.name.slice(remote.length + 1) };
};

const definitions = [
  action("branch-create", "Create branch", kinds.revisions, () => [text("name", "Branch name"), check("switch", "Switch to the new branch")],
    (target, { name, switch: checkout }) => checkout ? ["switch", "-c", branchName(name), tip(target)] : ["branch", branchName(name), tip(target)]),
  action("branch-switch", "Switch branch", kinds.branch, noFields, (target) => ["switch", branchName(target.name)]),
  action("branch-track", "Create a tracking branch", ["remote"], (target, context) =>
    [text("name", "Local branch name", remoteBranch(context, target).branch)],
  (target, { name }) => ["switch", "-c", branchName(name), "--track", target.fullName]),
  action("branch-rename", "Rename branch", kinds.branch, (target) => [text("name", "New branch name", target.name)],
    (target, { name }) => ["branch", "-m", branchName(target.name), branchName(name)]),
  action("branch-delete", "Delete local branch", kinds.branch, () => [check("force", "Allow deletion of an unmerged branch")],
    (target, { force }) => ["branch", force ? "-D" : "-d", branchName(target.name)],
    "Deletes the local branch reference. Unmerged commits may become unreachable."),
  action("remote-branch-delete", "Delete branch on remote", ["remote"], noFields, (target, values, context) => {
    const { remote, branch } = remoteBranch(context, target);
    return ["push", name(remote, "remote"), "--delete", branchName(branch)];
  }, "Deletes the branch from the remote repository."),
  action("switch-detached", "Check out detached", ["commit", "tag", "remote"], noFields,
    (target) => ["switch", "--detach", tip(target)]),
  action("merge", "Merge into current branch", ["branch", "remote", "tag", "commit"], () => [check("noFf", "Create a merge commit")],
    (target, { noFf }) => ["merge", "--no-edit", ...(noFf ? ["--no-ff"] : []), tip(target)]),
  action("pull", "Pull into current branch", ["repository", "branch", "remote"], (target, context) => [
    remoteField(context), text("branch", "Source branch", target.type === "remote"
      ? remoteBranch(context, target).branch : target.name || context.state.branch || ""),
    check("rebase", "Rebase local commits")
  ], (target, values) => ["pull", values.rebase ? "--rebase" : "--no-rebase", "--no-edit", name(values.remote, "remote"), branchName(values.branch)],
  "Fetches changes and updates the checked-out branch. Rebasing rewrites local commits."),
  action("push", "Push branch", kinds.branch, (target, context) => [remoteField(context),
    text("branch", "Destination branch", target.name), check("tracking", "Set upstream")],
  (target, values) => ["push", ...(values.tracking ? ["--set-upstream"] : []), name(values.remote, "remote"),
    `refs/heads/${branchName(target.name)}:refs/heads/${branchName(values.branch)}`],
  "Publishes commits and updates a branch on the remote repository."),
  action("fetch", "Fetch remotes", ["repository"], (_target, context) => [
    option("remote", "Remote", [{ value: "*", label: "All remotes" }, ...remoteNames(context)], "*"),
    check("prune", "Prune deleted remote branches"), check("pruneTags", "Prune deleted remote tags")
  ], (_target, values) => ["fetch", ...(values.prune || values.pruneTags ? ["--prune"] : []),
    ...(values.pruneTags ? ["--prune-tags"] : []), values.remote === "*" ? "--all" : name(values.remote, "remote")],
  (values) => values.pruneTags ? "May delete local tags absent from the fetched remote." : ""),
  action("fetch-branch", "Fetch branch into local branch", ["remote"], (target, context) =>
    [text("branch", "Destination local branch", remoteBranch(context, target).branch)],
  (target, values, context) => {
    const { remote, branch } = remoteBranch(context, target);
    return ["fetch", name(remote, "remote"), `refs/heads/${branchName(branch)}:refs/heads/${branchName(values.branch)}`];
  }),
  action("rebase", "Rebase current branch onto", ["branch", "remote", "tag", "commit"], () => [check("merges", "Preserve merges")],
    (target, { merges }) => ["rebase", ...(merges ? ["--rebase-merges"] : []), tip(target)],
    "Rewrites commits on the checked-out branch."),
  action("reset", "Reset current branch here", ["branch", "remote", "tag", "commit"], () => [
    option("mode", "Reset mode", ["soft", "mixed", "hard"].map((value) => ({ value, label: value })), "mixed")
  ], (target, { mode }) => ["reset", `--${mode}`, tip(target)],
  ({ mode }) => mode === "hard" ? "Moves HEAD and discards changes to tracked files and the index." :
    `Moves HEAD${mode === "mixed" ? " and resets the index" : ""}.`),
  action("cherry-pick", "Cherry-pick commit", ["commit"], () => [text("parent", "Merge parent number (optional)", "", false)],
    (target, { parent }) => ["cherry-pick", ...mainline(parent), tip(target)]),
  action("revert", "Revert commit", ["commit"], () => [text("parent", "Merge parent number (optional)", "", false)],
    (target, { parent }) => ["revert", "--no-edit", ...mainline(parent), tip(target)]),
  action("drop-commit", "Drop commit from current branch", ["commit"], noFields,
    (target) => ["rebase", "--rebase-merges", "--no-fork-point", "--onto", `${tip(target)}^1`, tip(target)],
    "Removes this commit from the current branch history and rewrites its descendants."),
  action("tag-create", "Create tag", kinds.revisions, () => [text("name", "Tag name"), text("message", "Annotation (optional)", "", false),
    check("sign", "Sign tag")], (target, values) => ["tag", ...(values.sign ? ["-s"] : []),
    ...(values.message || values.sign ? ["-m", values.message || values.name] : []), tagName(values.name), tip(target)]),
  action("tag-delete", "Delete local tag", ["tag"], noFields, (target) => ["tag", "-d", tagName(target.name)],
    "Deletes the local tag reference."),
  action("tag-push", "Push tag", ["tag"], (_target, context) => [remoteField(context)],
    (target, { remote }) => ["push", name(remote, "remote"), target.fullName], "Publishes the tag on the remote repository."),
  action("tag-delete-remote", "Delete tag from remote", ["tag"], (_target, context) => [remoteField(context)],
    (target, { remote }) => ["push", name(remote, "remote"), "--delete", target.fullName], "Deletes the tag from the remote repository."),
  action("stash-save", "Stash changes", kinds.worktree, () => [text("message", "Message (optional)", "", false),
    check("untracked", "Include untracked files"), check("index", "Keep staged changes")],
  (_target, values) => ["stash", "push", ...(values.untracked ? ["-u"] : []), ...(values.index ? ["--keep-index"] : []),
    ...(values.message ? ["-m", values.message] : [])]),
  action("stash-apply", "Apply stash", ["stash"], () => [check("index", "Restore the staged changes")],
    (target, { index }) => ["stash", "apply", ...(index ? ["--index"] : []), stashName(target)]),
  action("stash-pop", "Pop stash", ["stash"], () => [check("index", "Restore the staged changes")],
    (target, { index }) => ["stash", "pop", ...(index ? ["--index"] : []), stashName(target)],
    "Applies the stash and removes it from the stash list if successful."),
  action("stash-branch", "Create branch from stash", ["stash"], () => [text("name", "Branch name")],
    (target, values) => ["stash", "branch", branchName(values.name), stashName(target)],
    "Checks out a new branch and may remove the stash after restoring its changes."),
  action("stash-drop", "Drop stash", ["stash"], noFields, (target) => ["stash", "drop", stashName(target)],
    "Deletes the selected stash entry and its saved changes."),
  action("clean", "Clean untracked files", kinds.worktree, () => [check("directories", "Include untracked directories")],
    (_target, { directories }) => ["clean", directories ? "-fd" : "-f"],
    "Permanently removes untracked files listed in the preview."),
  action("discard", "Discard tracked changes", kinds.worktree, noFields, () => ["reset", "--hard", "HEAD"],
    "Discards tracked working tree and staged changes."),
  action("remote-add", "Add remote", ["repository"], () => [text("name", "Remote name"), text("url", "Remote URL")],
    (_target, values) => ["remote", "add", "--", name(values.name, "remote"), values.url]),
  action("remote-edit", "Edit remote URL", ["remote-config"], (target) => [text("url", "New URL", target.fetch),
    check("push", "Change the push URL")],
  (target, values) => ["remote", "set-url", ...(values.push ? ["--push"] : []), "--", name(target.name, "remote"), values.url]),
  action("remote-remove", "Remove remote", ["remote-config"], noFields,
    (target) => ["remote", "remove", name(target.name, "remote")], "Removes the local remote configuration and its tracking references."),
  action("remote-fetch", "Fetch remote", ["remote-config"], () => [check("prune", "Prune deleted remote branches")],
    (target, values) => ["fetch", ...(values.prune ? ["--prune"] : []), name(target.name, "remote")]),
  action("remote-prune", "Prune stale remote branches", ["remote-config"], noFields,
    (target) => ["remote", "prune", name(target.name, "remote")], "Removes local tracking branches that no longer exist on this remote.")
];

function stashName(target) {
  if (!/^stash@\{\d+\}$/.test(target.stash)) throw new Error("Invalid stash reference.");
  return target.stash;
}

function mainline(value) {
  if (!value) return [];
  if (!/^[1-9]\d{0,4}$/.test(value)) throw new Error("Enter a positive merge parent number.");
  return ["-m", value];
}

export function listActions(target, context) {
  return definitions.filter((item) => item.targets.includes(target.type))
    .filter((item) => !(item.id === "discard" && !context.state.head))
    .filter((item) => !(item.id === "drop-commit" && (!context.state.branch || target.parents?.length !== 1)))
    .filter((item) => !(item.id === "fetch" && !context.state.remotes.length))
    .filter((item) => !((item.id === "push" || item.id === "pull" || item.id.startsWith("tag-") && item.id.endsWith("remote") ||
      item.id === "tag-push") && !context.state.remotes.length))
    .filter((item) => !((target.type === WORKTREE || target.type === "stash") && item.id === "branch-create" && !isOid(target.id)))
    .map((item) => ({ id: item.id, label: item.label, fields: item.fields(target, context), confirm: Boolean(item.impact) }));
}

export function planAction(id, target, submitted, context) {
  const action = definitions.find((item) => item.id === id);
  const allowed = listActions(target, context).find((item) => item.id === id);
  if (!action || !allowed) throw new Error("This Git action is unavailable for the selected target.");
  const values = {};
  for (const field of allowed.fields) {
    const value = submitted?.[field.name] ?? field.value;
    if (field.checkbox) {
      if (typeof value !== "boolean") throw new Error(`Invalid ${field.label}.`);
    } else if (typeof value !== "string" || value.length > 8192 || value.includes("\0") ||
        field.required && !value.trim() || field.choices && !field.choices.some((item) => item.value === value)) {
      throw new Error(`Invalid ${field.label}.`);
    }
    values[field.name] = value;
  }
  const args = action.plan(target, values, context);
  if (args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) throw new Error("Invalid Git argument.");
  return { id, label: action.label, args, impact: typeof action.impact === "function" ? action.impact(values) : action.impact ?? "" };
}
