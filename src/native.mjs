import { WORKTREE } from "./git.mjs";
import { commitRef, nativeGraph, nativeHistory, stashTitle } from "./native-history.mjs";

const viewId = "git-graph.native";
const text = (value, extra) => ({ type: "text", text: value, ...extra });
const button = (label, onClick, icon) => ({ type: "button", label, icon, onClick });
const row = (...children) => ({ type: "row", children, gap: 4 });
const list = (items) => ({ type: "list", items });
const stack = (children, gap = 4) => ({ type: "stack", children, gap });
const visibleFileCount = 5;

export function createNativeView(session, views, window, openLink) {
  let model;
  let history;
  let graph;
  let laneOffset = 0;
  let busy = false;
  let search = "";
  let query = "";
  let searchTimer;
  let showStashes = false;
  let showAllFiles = false;
  let selected = null;
  let base = null;
  let details;
  let detailError = "";
  let detailVersion = 0;
  let status = "Reading Git history…";

  function request(method, params) {
    return session.dispatch(method, { root: model?.root, ...params });
  }

  const revision = (extra) => ({ from: base, to: selected, ...extra });

  async function attempt(callback) {
    try {
      await callback();
    } catch (error) {
      status = error.message;
      await render();
    }
  }

  const onClick = (callback) => () => attempt(callback);

  async function refresh(method, params) {
    if (busy) return;
    busy = true;
    status = "Reading Git history…";
    await render();
    try {
      accept(await request(method, params));
      status = "";
      if (selected && (method === "refresh" || !details)) await readDetails();
    } catch (error) {
      status = error.message;
    } finally {
      busy = false;
      await render();
    }
  }

  function accept(result) {
    if (model?.root !== result.root) {
      clearTimeout(searchTimer);
      search = "";
      query = "";
      showStashes = false;
      laneOffset = 0;
      clearDetails();
    } else if (selected && !result.rows.some(({ id }) => id === selected)) {
      clearDetails();
    } else if (base && !result.rows.some(({ id }) => id === base)) {
      base = null;
      details = null;
      detailVersion++;
    }
    model = result;
    history = nativeHistory(result);
    updateGraph(true);
  }

  function updateGraph(revealSelected = false) {
    graph = nativeGraph(history.commits, model.head, { offset: laneOffset, selected, revealSelected });
    laneOffset = graph.start;
  }

  async function showLanes(direction) {
    laneOffset += direction * (graph.end - graph.start - 2);
    updateGraph();
    await render();
  }

  function clearDetails() {
    selected = null;
    base = null;
    details = null;
    detailError = "";
    showAllFiles = false;
    detailVersion++;
  }

  async function readDetails() {
    const version = ++detailVersion;
    detailError = "";
    try {
      const result = await request("details", revision());
      if (version === detailVersion) details = result;
    } catch (error) {
      if (version === detailVersion) detailError = error.message;
    }
  }

  async function choose(commit, compare) {
    if (compare && selected && selected !== commit.id) {
      base = selected === WORKTREE ? commit.id : selected;
      selected = selected === WORKTREE ? WORKTREE : commit.id;
    } else {
      base = null;
      selected = commit.id;
    }
    showAllFiles = false;
    details = null;
    detailError = "";
    updateGraph(true);
    await render();
    await readDetails();
    await render();
  }

  async function review(action, path, checked) {
    const current = details;
    const result = await request("review", revision({ action, path, checked }));
    if (current === details) {
      details.review = result;
      await render();
    }
  }

  async function seeDiff(change) {
    const current = details;
    await request("editorDiff", revision({ path: change.path }));
    if (current === details && details.review && !details.review.files.includes(change.path)) {
      await review("mark", change.path, true);
    }
  }

  async function selectRepository() {
    const choices = model.repositories.map(({ name, path }) => ({ label: name, description: path, path }));
    choices.push({ label: "Add repository…", path: null });
    const picked = await window.pick(choices);
    if (picked) await refresh(picked.path ? "selectRepository" : "addRepository", { root: picked.path });
  }

  async function branchFilter() {
    const branches = [...model.prefs.branches];
    const choices = model.branches.map(({ name, key }) => ({
      label: name, key, description: branches.includes(key) ? "Selected" : ""
    }));
    const picked = await window.pick([{ label: "Show all branches", key: "" },
      { label: "Branch pattern…", key: "*" }, ...choices]);
    if (!picked) return;
    if (picked.key === "*") {
      const pattern = await window.prompt({ title: "Branch pattern", value: model.prefs.branchPattern,
        placeholder: "refs/heads/feature/*" });
      if (pattern === undefined) return;
      await refresh("preferences", { values: { ...model.prefs, branchPattern: pattern } });
    } else {
      const next = !picked.key ? [] : branches.includes(picked.key) ? branches.filter((branch) => branch !== picked.key) : [...branches, picked.key];
      await refresh("preferences", { values: { ...model.prefs, branches: next, branchPattern: picked.key ? model.prefs.branchPattern : "" } });
    }
  }

  async function targetActions(target, extra = []) {
    const available = await request("actions", target);
    const choices = [...available.map((entry) => ({ ...entry, label: entry.label })), ...extra];
    const picked = await window.pick(choices);
    if (!picked) return;
    if (picked.run) return picked.run();
    const values = {};
    for (const field of picked.fields) {
      if (field.choices || field.checkbox) {
        const options = field.choices ?? [{ label: "Yes", value: true }, { label: "No", value: false }];
        const chosen = await window.pick(options.map((option) => ({
          ...option, description: option.value === field.value ? "Default" : ""
        })), { placeholder: field.label });
        if (!chosen) return;
        values[field.name] = chosen.value;
      } else {
        const value = await window.prompt({ title: field.label, value: field.value });
        if (value === undefined) return;
        values[field.name] = value;
      }
    }
    const operation = await request("prepare", { ...target, action: picked.id, values });
    const confirm = await window.pick([
      { label: operation.impact ? "Confirm and run" : "Run Git operation", run: true,
        description: operation.impact || model.root, detail: operation.preview || "git " + operation.args.join(" ") },
      { label: "Cancel", run: false }
    ], { placeholder: operation.label + " · " + model.root });
    if (!confirm?.run) return;
    status = operation.label + "…";
    await render();
    const result = await request("execute", { token: operation.token, confirm: Boolean(operation.impact) });
    if (result.graph) accept(result.graph);
    status = result.error || result.output || operation.label + " completed.";
    if (selected) await readDetails();
    await render();
  }

  async function repositoryActions() {
    await targetActions({ kind: "repository" }, [
      ...model.remotes.map(({ name }) => ({
        label: "Manage " + name, run: () => targetActions({ kind: "remote-config", key: name })
      })),
      { label: "Git Graph settings", run: settings }
    ]);
  }

  async function settings() {
    const fields = [
      ["showRemotes", "Show remote branches"], ["showTags", "Show tags"], ["showStashes", "Show stashes"],
      ["showWorking", "Show uncommitted changes"], ["showUntracked", "Show untracked files"],
      ["firstParent", "Use first-parent history"], ["reflog", "Include reflogs"],
      ["issueUrl", "Issue URL template"], ["prUrl", "Pull request URL template"]
    ];
    const pick = await window.pick([
      ...fields.map(([key, label]) => ({ key, label, description: String(model.prefs[key]) })),
      { key: "export", label: "Export repository preferences" }
    ]);
    if (!pick) return;
    if (pick.key === "export") {
      const { path, exists } = await request("exportSettings");
      const choice = await window.pick(["Cancel", exists ? "Replace " + path : "Write " + path]);
      if (choice && choice !== "Cancel") {
        await request("exportSettings", { write: true, replace: exists });
        status = "Repository preferences exported.";
        await render();
      }
      return;
    }
    const current = model.prefs[pick.key];
    const value = typeof current === "boolean" ? !current : await window.prompt({ title: pick.label, value: current });
    if (value !== undefined) await refresh("preferences", { values: { ...model.prefs, [pick.key]: value } });
  }

  async function pullRequest(ref) {
    const remote = await window.pick(model.remotes.map(({ name }) => name));
    if (!remote && !model.prefs.prUrl) return;
    const target = await window.prompt({ title: "Destination branch", value: "main" });
    if (!target) return;
    const url = await request("pullRequest", { key: ref.key, remote, target });
    await openLink(url);
  }

  async function fileActions(change) {
    const options = [
      { label: "Open diff", run: () => seeDiff(change) },
      { label: "Show path", run: () => window.prompt({ title: "File path", value: change.path }) }
    ];
    if (!change.status.includes("D")) {
      options.push({ label: "Open working file", run: () => request("openFile", revision({ path: change.path })) });
      if (selected !== WORKTREE) {
        options.push({ label: "Open historical file", run: () => request("openFile", revision({ path: change.path, historical: true })) });
      }
    }
    if (details.review) {
      const checked = details.review.files.includes(change.path);
      options.push({ label: checked ? "Mark unreviewed" : "Mark reviewed", run: () => review("mark", change.path, !checked) });
    }
    const picked = await window.pick(options);
    if (picked) await picked.run();
  }

  async function commitActions(commit) {
    const kind = commit.id === WORKTREE ? WORKTREE : commit.stash ? "stash" : "commit";
    const extras = [];
    if (selected && selected !== commit.id) extras.push({ label: "Compare with selected revision", run: () => choose(commit, true) });
    if (kind !== WORKTREE) {
      extras.push({ label: "Show commit hash", run: () => window.prompt({ title: "Commit hash", value: commit.id }) });
      const message = details?.commit;
      if (message?.id === commit.id && message.body) {
        extras.push({ label: "Open full commit message", run: () =>
          window.openText(message.body, { title: commit.id.slice(0, 8) + " · Commit" }) });
      }
      extras.push({ label: "Show containing refs", run: async () => {
        const data = await request("membership", { key: commit.id });
        const names = [...(data.head ? ["HEAD"] : []), ...data.refs, ...data.stashes];
        await window.openText(names.join("\n"), { title: "Containing references" });
      } });
    }
    for (const ref of (model.refs ?? []).filter(({ id, symbolic }) => id === commit.id && !symbolic)) {
      extras.push({ label: "Actions for " + ref.name, run: () => targetActions({ kind: ref.type, key: ref.key }, [
        ...(ref.type === "tag" ? [{ label: "Show tag details", run: async () =>
          window.openText(await request("tag", { key: ref.key }), { title: ref.name }) }] : []),
        ...(ref.type === "branch" && (model.remotes.length || model.prefs.prUrl) ?
          [{ label: "Open pull request form", run: () => pullRequest(ref) }] : [])
      ]) });
    }
    return targetActions({ kind, key: commit.id }, extras);
  }

  function detailNodes() {
    if (!selected) return [];
    const selection = model.rows.find(({ id }) => id === selected);
    if (!selection) return [];
    const title = base ? base.slice(0, 8) + " → " + (selected === WORKTREE ? "Working tree" : selected.slice(0, 8))
      : selection.stash ? stashTitle(selection.subject).title : selection.subject;
    const close = button("Close", onClick(async () => {
      clearDetails();
      updateGraph();
      await render();
    }));
    const nodes = [text(title, { bold: true, size: 13 })];
    if (!details) return [{ type: "divider" },
      stack([...nodes, text(detailError || "Loading changes…", { muted: true }), row(close)])];
    const commit = details.commit;
    const date = commit?.date ? commit.date.slice(0, 10) + " " + commit.date.slice(11, 16) : "";
    const files = details.changes.length;
    const meta = [selection.stash ?? (commit && commit.id.slice(0, 8)), commit?.author, date, `${files} changed`,
      details.review && `${details.review.files.length} reviewed`].filter(Boolean);
    const actions = [button("Actions", onClick(() => commitActions(selection)))];
    if (files && selected !== WORKTREE) {
      actions.push(button(details.review ? "End review" : "Review", onClick(() => review(details.review ? "end" : "start"))));
    }
    actions.push(close);
    nodes.push(text(meta.join(" · "), { muted: true, size: 11.5 }), row(...actions));
    const displayed = showAllFiles ? details.changes : details.changes.slice(0, visibleFileCount);
    if (displayed.length) nodes.push(list(displayed.map((change) => ({
      key: change.path, label: change.path, description: change.status + (change.before ? " · " + change.before : ""),
      icon: details.review?.files.includes(change.path) ? "check" : "file",
      onClick: onClick(() => seeDiff(change)),
      actions: [{ icon: "list", tooltip: "File actions", onClick: onClick(() => fileActions(change)) }]
    }))));
    if (files > visibleFileCount) {
      nodes.push(row(button(showAllFiles ? "Show fewer files" : `Show all ${files} files`,
        onClick(async () => { showAllFiles = !showAllFiles; await render(); }))));
    }
    return [{ type: "divider" }, stack(nodes)];
  }

  function historyItem(commit, icon) {
    const stash = commit.stash ? stashTitle(commit.subject) : null;
    const working = commit.id === WORKTREE;
    return {
      key: commit.id,
      label: working ? "Working tree" : stash?.title ?? commit.subject,
      description: stash ? [commit.stash, stash.branch].filter(Boolean).join(" · ")
        : working ? `${model.changed} file${model.changed === 1 ? "" : "s"}`
          : commitRef(history.labels.get(commit.id) ?? [], model.head === commit.id),
      icon,
      onClick: onClick(() => choose(commit, false)),
      actions: [{ icon: "list", tooltip: "Git actions", onClick: onClick(() => commitActions(commit)) }]
    };
  }

  function matchQuery(commit) {
    return [commit.subject, commit.id, commit.stash, commit.author, commit.email, commit.date,
      ...(history.labels.get(commit.id) ?? []).map(({ name }) => name)]
      .some((value) => value?.toLowerCase().includes(query));
  }

  function historyNodes() {
    const commits = query ? history.commits.filter(matchQuery) : history.commits;
    const stashes = query ? history.stashes.filter(matchQuery) : history.stashes;
    const heading = query ? `Results · ${commits.length + stashes.length}` : "Commit history";
    const controls = [text(heading, { bold: true, size: 12 })];
    if (!query && stashes.length) {
      controls.push(button(`${showStashes ? "Hide stash" : "Stash"} · ${stashes.length}`,
        onClick(async () => { showStashes = !showStashes; await render(); })));
    }
    const nodes = [{ type: "divider" }, row(...controls)];
    if (stashes.length && (query || showStashes)) {
      nodes.push(list(stashes.map((entry) => historyItem(entry, "box"))));
    }
    if (query && commits.length) {
      nodes.push(list(commits.map((commit) => historyItem(commit, "commit"))));
    } else if (commits.length) {
      if (graph.end - graph.start < graph.total) {
        const laneControls = [text(`Lanes ${graph.start + 1}–${graph.end} / ${graph.total}`, { muted: true })];
        if (graph.start > 0) laneControls.push(button("Prev", onClick(() => showLanes(-1))));
        if (graph.end < graph.total) laneControls.push(button("Next", onClick(() => showLanes(1))));
        nodes.push(row(...laneControls));
      }
      if (graph.focused) nodes.push(text("First-parent path highlighted", { muted: true }));
      nodes.push(stack(graph.strips.map((strip) => row(
        { type: "svg", svg: strip.svg, height: strip.height },
        list(strip.rows.map((commit) => historyItem(commit)))
      )), 1));
    }
    if (!commits.length && !(query && stashes.length)) {
      nodes.push(text(query ? "No matches in the loaded history." : "No commits for the current branch filter.", { muted: true }));
    }
    if (model.more) nodes.push(row(button("Load more commits", onClick(() => refresh("more")))));
    return nodes;
  }

  function updateSearch(value, immediate = false) {
    search = value;
    clearTimeout(searchTimer);
    const update = () => attempt(async () => {
      query = search.trim().toLowerCase();
      await render();
    });
    if (immediate) return update();
    searchTimer = setTimeout(update, 160);
  }

  async function render() {
    const nodes = [];
    if (!model?.root) {
      nodes.push(text(status || "Open a Git repository to see its commit history.", { muted: true }),
        button("Add repository", onClick(() => refresh("addRepository")), "plus"));
    } else {
      const name = model.repositories.find(({ path }) => path === model.root)?.name ?? model.root;
      const filters = model.prefs.branches.length + (model.prefs.branchPattern ? 1 : 0);
      nodes.push(list([{
        key: "repository", icon: "folder", label: name,
        description: model.branch ?? (model.head ? "Detached HEAD" : "Unborn HEAD"),
        onClick: onClick(selectRepository),
        actions: [{ icon: "folder", tooltip: "Switch repository", onClick: onClick(selectRepository) }]
      }]), row(button(filters ? `Branches · ${filters}` : "Branches", onClick(branchFilter)),
        button("Refresh", onClick(() => refresh("refresh"))),
        button("Git actions", onClick(repositoryActions))),
      { type: "input", placeholder: "Find commits, refs or authors…", value: search,
        onChange: updateSearch, onSubmit: (value) => updateSearch(value, true) });
      if (status) nodes.push(text(status, { muted: true }));
      if (history.working) nodes.push(list([historyItem(history.working, "file")]));
      nodes.push(...detailNodes());
      nodes.push(...historyNodes());
    }
    await views.render(viewId, { ...stack(nodes, 5), padding: 8 });
  }

  views.onShow(viewId, () => model ? render() : refresh("initialize"));
  return {
    async open(preferred) {
      const load = refresh("initialize", { preferred });
      await views.reveal(viewId);
      await load;
    }
  };
}
