(() => {
"use strict";

const byId = (id) => document.getElementById(id);
const rowHeight = 44;
const history = byId("history");
const graph = byId("graph");
const dialog = byId("dialog");
const form = byId("form");
const worktree = "worktree";
const waiting = new Map();
const client = String(Date.now()) + "-" + String(Math.floor(Math.random() * 1e12));
let nextId = 0;
let queue = Promise.resolve();
let model;
let selected = null;
let base = null;
let detailRevision = 0;
let detailData;
let activeFile;
let loading = false;
let running = false;
let rowFrame;
let refsByCommit = new Map();
let updatedVisible = new Map();
let matches = [];
let matchIndex = -1;
let maxLanes = 1;
let dialogSubmit;
let dialogTrigger;
let groupFiles = true;
let refreshQueued = false;

const palettes = {
  default: ["#267ba2", "#b95777", "#529265", "#b88134", "#8566b8", "#2a958e", "#b15b42", "#647dba"],
  vivid: ["#228ace", "#e64d79", "#2d9e52", "#cc7c00", "#9a55e5", "#008b88", "#e06035", "#6678d4"],
  pastel: ["#679bb7", "#c9869c", "#78a888", "#bba365", "#a58ac3", "#65a4a2", "#c48b77", "#8597c2"]
};

const emojiDefaults = {
  art: "🎨", zap: "⚡", fire: "🔥", bug: "🐛", ambulance: "🚑", sparkles: "✨", memo: "📝",
  rocket: "🚀", lipstick: "💄", tada: "🎉", white_check_mark: "✅", lock: "🔒", bookmark: "🔖",
  construction: "🚧", green_heart: "💚", arrow_down: "⬇️", arrow_up: "⬆️", recycle: "♻️",
  wrench: "🔧", hammer: "🔨", rewind: "⏪", twisted_rightwards_arrows: "🔀", package: "📦",
  truck: "🚚", boom: "💥", seedling: "🌱"
};
const avatarUrls = new Map();
let avatarVersion = 0;
let emojiMapping = emojiDefaults;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, onClick, className) {
  const node = element("button", label, className);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function info(message) {
  byId("status").textContent = message;
}

function showError(error) {
  const node = byId("error");
  node.textContent = error?.message || error || "";
  node.hidden = !node.textContent;
}

function rpc(method, params = {}, timeout = 180_000) {
  const send = () => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("Mayoi did not answer the Git Graph request."));
    }, timeout);
    waiting.set(id, { resolve, reject, timer });
    try {
      window.mayoi.post({ client, id, method, params });
    } catch (err) {
      clearTimeout(timer);
      waiting.delete(id);
      reject(err);
    }
  });
  const call = queue.then(send);
  queue = call.catch(() => {});
  return call;
}

function scoped(method, params) {
  return rpc(method, { root: model.root, ...params });
}

function receive(message) {
  if (message.event === "workspaceChanged" || message.event === "showRepository") {
    if (dialog.open) dialog.close();
    void load("initialize");
    return;
  }
  if (message.event === "worktreeChanged" && model?.root) {
    if (loading || running || dialog.open) refreshQueued = true;
    else void load("refresh");
    return;
  }
  if (message.client !== client) return;
  const pending = waiting.get(message.id);
  if (!pending) return;
  clearTimeout(pending.timer);
  waiting.delete(message.id);
  if (message.error) pending.reject(new Error(message.error));
  else pending.resolve(message.result);
}

function selectOptions(select, values, selectedValue) {
  select.replaceChildren(...values.map(({ value, label, title }) => {
    const opt = element("option", label);
    opt.value = value;
    if (title) opt.title = title;
    return opt;
  }));
  select.value = selectedValue;
}

async function load(method, params, message = "Reading Git history…") {
  if (loading || running) return;
  loading = true;
  byId("history").setAttribute("aria-busy", "true");
  showError("");
  info(message);
  try {
    const offset = history.scrollTop;
    const data = await rpc(method, { root: model?.root, ...params }, method === "initialize" ? 35_000 : 180_000);
    if (method === "initialize" || method === "selectRepository" || method === "addRepository") {
      closeDetails();
      history.scrollTop = 0;
    }
    renderModel(data);
    if (method === "more" || method === "refresh") history.scrollTop = offset;
    if (method === "initialize" && data.prefs.openAtHead) jumpTo(data.head);
    if (method === "refresh" && selected) void loadDetails();
    info("");
  } catch (error) {
    showError(error);
    info("");
  } finally {
    loading = false;
    byId("history").removeAttribute("aria-busy");
    if (model) renderControls();
  }
}

function renderControls() {
  const repository = byId("repository");
  const list = model.repositories.map(({ name, path }) => ({ label: name, value: path, title: path }));
  if (!model.root) list.unshift({ value: "", label: "Choose a Git repository" });
  list.push({ value: "+", label: "Add repository…" });
  selectOptions(repository, list, model.root ?? "");
  repository.title = model.root ?? "Choose a Git working tree";
  for (const id of ["branches", "head", "repository-actions", "settings", "find"]) {
    byId(id).disabled = !model.root || running;
  }
  byId("refresh").disabled = loading || running;
  byId("more").disabled = loading || running;
  byId("more").hidden = !model.more;
  byId("footer").textContent = model.root ? `${model.branch ?? (model.head ? "Detached HEAD" : "Unborn HEAD")} · ${model.rows.length} rows${model.more ? " loaded" : ""} · ${model.changed} changed` : "";
}

function renderModel(data) {
  model = data;
  document.documentElement.dataset.theme = model.prefs.theme;
  graph.style.height = `${model.rows.length * rowHeight}px`;
  updatedVisible = new Map();
  refsByCommit = new Map();
  maxLanes = 1;
  for (const row of model.rows) {
    updatedVisible.set(row.id, row);
    maxLanes = Math.max(maxLanes, row.graph.width);
  }
  for (const ref of model.refs) {
    const refs = refsByCommit.get(ref.id) ?? [];
    refs.push(ref);
    refsByCommit.set(ref.id, refs);
  }
  const widths = model.prefs.columnWidths ?? {};
  const graphWidth = Math.max(52, Math.min(widths.graph ?? maxLanes * 13 + 18,
    Math.max(52, Math.floor(innerWidth * 0.39)), 320));
  const style = document.documentElement.style;
  emojiMapping = emojiDefaults;
  if (model.prefs.emojiMappings) {
    try {
      const custom = JSON.parse(model.prefs.emojiMappings);
      emojiMapping = { ...emojiDefaults, ...Object.fromEntries(Object.entries(custom)
        .filter(([name, value]) => /^[\w+-]+$/.test(name) && typeof value === "string" && value.length <= 12)) };
    } catch {
      emojiMapping = emojiDefaults;
    }
  }
  style.setProperty("--graph", `${graphWidth}px`);
  for (const key of ["author", "date", "hash"]) {
    if (widths[key]) style.setProperty("--" + key, `${Math.min(widths[key], innerWidth * 0.2)}px`);
    else style.removeProperty("--" + key);
  }
  if (widths.hash) style.setProperty("--narrow-hash", `${Math.min(widths.hash, innerWidth * 0.24)}px`);
  else style.removeProperty("--narrow-hash");
  const header = byId("column-heads");
  for (const column of ["Author", "Date", "Hash"]) {
    const selector = "." + column.toLowerCase();
    header.querySelector(selector).style.visibility = model.prefs["show" + column] ? "" : "hidden";
  }
  const empty = byId("empty");
  empty.hidden = Boolean(data.rows.length);
  empty.replaceChildren();
  if (!data.rows.length) {
    empty.append(element("p", data.root ? "No commits for the current view." : "Open a Git working tree to see its history."));
    if (!data.root) empty.append(button("Add repository", () => load("addRepository")));
  }
  if (selected && !updatedVisible.has(selected)) closeDetails();
  else if (base && !updatedVisible.has(base)) { base = null; void loadDetails(); }
  renderControls();
  findMatches(false);
  renderRows();
}

function graphLine(context, color, x0, y0, x1, y1) {
  context.strokeStyle = color;
  context.beginPath();
  context.moveTo(x0, y0);
  if (x0 === x1 || model.prefs.edgeStyle === "angular") context.lineTo(x1, y1);
  else context.bezierCurveTo(x0, (y0 + y1) / 2, x1, (y0 + y1) / 2, x1, y1);
  context.stroke();
}

function drawGraph(canvas, row) {
  const width = canvas.clientWidth;
  if (!width) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = width * dpr;
  canvas.height = rowHeight * dpr;
  const context = canvas.getContext("2d");
  context.scale(dpr, dpr);
  context.lineWidth = 1.7;
  const colors = palettes[model.prefs.palette];
  const laneX = (lane) => 9 + lane * Math.min(13, (width - 16) / Math.max(1, maxLanes - 1));
  const color = (index) => colors[index % colors.length];
  const center = rowHeight / 2;
  const at = laneX(row.graph.at);
  for (const lane of row.graph.passing) graphLine(context, color(lane.color), laneX(lane.lane), 0, laneX(lane.lane), rowHeight);
  if (row.graph.incoming) graphLine(context, color(row.graph.color), at, 0, at, center);
  for (const edge of row.graph.exits) graphLine(context, color(edge.color), at, center, laneX(edge.to), rowHeight);
  context.fillStyle = color(row.graph.color);
  context.beginPath();
  if (row.id === worktree || row.stash) {
    context.moveTo(at, center - 5); context.lineTo(at + 5, center);
    context.lineTo(at, center + 5); context.lineTo(at - 5, center); context.closePath();
  } else {
    context.arc(at, center, row.id === model.head ? 5.5 : 4, 0, Math.PI * 2);
  }
  context.fill();
  if (row.id === model.head) {
    context.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--ink").trim();
    context.lineWidth = 1;
    context.stroke();
  }
}

function dateLabel(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  if (model.prefs.badgeDate === "absolute") return date.toLocaleDateString();
  const elapsed = Date.now() - date.getTime();
  const day = 24 * 60 * 60 * 1000;
  if (Math.abs(elapsed) >= 30 * day) return date.toLocaleDateString();
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(elapsed) >= day) return format.format(-Math.trunc(elapsed / day), "day");
  if (Math.abs(elapsed) >= day / 24) return format.format(-Math.trunc(elapsed * 24 / day), "hour");
  return format.format(-Math.trunc(elapsed * 24 * 60 / day), "minute");
}

function target(row) {
  return { kind: row.id === worktree ? worktree : row.stash ? "stash" : "commit", key: row.id };
}

function shortcodeText(value) {
  if (!model.prefs.emoji) return value;
  return value.replace(/:([\w+-]+):/g, (token, name) =>
    Object.hasOwn(emojiMapping, name) ? emojiMapping[name] : token);
}

function authorNode(row) {
  const author = element("span", undefined, "author");
  if (!model.prefs.showAuthor) return author;
  author.append(element("span", row.author ?? "", "author-name"));
  if (model.prefs.showAvatars && row.email && window.crypto?.subtle) {
    const email = row.email.trim().toLowerCase();
    if (!avatarUrls.has(email)) {
      const version = avatarVersion;
      avatarUrls.set(email, window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(email)).then((buffer) => {
        const hash = Array.from(new Uint8Array(buffer), (value) => value.toString(16).padStart(2, "0")).join("");
        return `https://gravatar.com/avatar/${hash}?s=32&d=404&v=${version}`;
      }).catch(() => ""));
    }
    avatarUrls.get(email).then((url) => {
      if (!url || !author.isConnected) return;
      const image = element("img", undefined, "author-avatar");
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      image.addEventListener("load", () => author.prepend(image), { once: true });
      image.src = url;
    });
  }
  return author;
}

function rowNode(row, index, matchesSet) {
  const node = element("div", undefined, "commit-row");
  node.style.top = `${rowHeight * index}px`;
  node.dataset.revision = row.id;
  node.setAttribute("role", "listitem");
  node.classList.toggle("selected", row.id === base || row.id === selected);
  node.classList.toggle("match", matchesSet.has(row.id));
  node.classList.toggle("muted", model.prefs.mutedMerges && row.parents.length > 1);
  const canvas = element("canvas", undefined, "graph-canvas");
  canvas.setAttribute("aria-hidden", "true");
  const title = shortcodeText(row.subject || "(No commit message)");
  const label = button("", (event) => choose(row.id, event.ctrlKey || event.metaKey || event.shiftKey), "commit");
  label.setAttribute("aria-label", `${title}${row.id === model.head ? ", HEAD" : ""}${row.author ? ", " + row.author : ""}`);
  label.title = [title, row.author, ...(refsByCommit.get(row.id) ?? []).map(({ name }) => name),
    ...(row.id === worktree ? [] : [row.id])].filter(Boolean).join("\n");
  label.append(element("span", title, "subject"));
  const refs = refsByCommit.get(row.id) ?? [];
  if (row.id === model.head || refs.length || row.stash) {
    const badges = element("span", undefined, "refs");
    if (row.id === model.head) badges.append(element("span", "HEAD", "ref branch"));
    if (row.stash) badges.append(element("span", row.stash, "ref stash"));
    const combined = model.prefs.combineLabels ? new Set(refs.filter(({ type }) => type === "branch").map(({ upstream }) => upstream)) : new Set();
    for (const ref of refs) {
      if (ref.type === "remote" && combined.has(ref.name)) continue;
      const suffix = ref.type === "branch" && combined.has(ref.upstream) && refs.some(({ name }) => name === ref.upstream)
        ? " + " + ref.upstream : "";
      const badge = element("span", ref.name + suffix, "ref " + ref.type);
      badge.title = ref.fullName + (ref.upstream ? " → " + ref.upstream : "");
      badge.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void actions({ kind: ref.type, key: ref.key }, ref.name);
      });
      badge.addEventListener("click", (event) => {
        event.stopPropagation();
        void actions({ kind: ref.type, key: ref.key }, ref.name);
      });
      badges.append(badge);
    }
    label.append(badges);
  }
  const author = authorNode(row);
  const date = model.prefs.dateType === "author" ? row.date : row.committedAt;
  const time = element("span", model.prefs.showDate ? dateLabel(date) : "", "date");
  time.title = date ?? "";
  const hash = element("span", model.prefs.showHash && row.id !== worktree ? row.id.slice(0, 8) : "", "hash");
  node.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    void actions(target(row), title);
  });
  node.append(canvas, label, author, time, hash);
  return { node, canvas, row };
}

function renderRows() {
  if (!model) return;
  const focus = document.activeElement?.closest?.(".commit-row")?.dataset.revision;
  const start = Math.max(0, Math.floor(history.scrollTop / rowHeight) - 5);
  const end = Math.min(model.rows.length, start + Math.ceil(history.clientHeight / rowHeight) + 12);
  const matchesSet = new Set(matches);
  const viewport = model.rows.slice(start, end).map((row, index) => rowNode(row, start + index, matchesSet));
  graph.replaceChildren(...viewport.map(({ node }) => node));
  for (const { node, canvas, row } of viewport) {
    drawGraph(canvas, row);
    if (focus === row.id) node.querySelector("button").focus({ preventScroll: true });
  }
}

function scheduleRows() {
  cancelAnimationFrame(rowFrame);
  rowFrame = requestAnimationFrame(renderRows);
}

function jumpTo(id) {
  if (!id || !model) return false;
  const index = model.rows.findIndex((row) => row.id === id);
  if (index < 0) return false;
  history.scrollTop = Math.max(0, index * rowHeight - Math.floor(history.clientHeight / 3));
  renderRows();
  return true;
}

function goHead() {
  if (!jumpTo(model.head)) info("HEAD is outside the loaded history or branch filter.");
}

function findMatches(jump = true) {
  if (!model) return;
  const query = byId("query").value.trim().toLocaleLowerCase();
  matches = query ? model.rows.filter((row) => [
    row.subject, row.author, row.email, row.date, row.committedAt, row.id, row.stash,
    ...(refsByCommit.get(row.id) ?? []).map(({ name }) => name)
  ].some((value) => value?.toLocaleLowerCase().includes(query))).map(({ id }) => id) : [];
  matchIndex = matches.length ? 0 : -1;
  updateMatches();
  if (jump && matches.length) jumpTo(matches[0]);
  else scheduleRows();
}

function updateMatches() {
  byId("matches").textContent = byId("query").value ? (matches.length ? `${matchIndex + 1} of ${matches.length}` : "No loaded matches") : "";
  byId("next-match").disabled = !matches.length;
  byId("previous-match").disabled = !matches.length;
}

function stepMatch(direction) {
  if (!matches.length) return;
  matchIndex = (matchIndex + direction + matches.length) % matches.length;
  jumpTo(matches[matchIndex]);
  updateMatches();
}

function toggleSearch(show) {
  byId("search").hidden = !show;
  if (show) byId("query").focus();
  else {
    byId("query").value = "";
    findMatches(false);
    byId("find").focus();
  }
}

function choose(id, compare) {
  if (compare && selected && selected !== id) {
    base = selected === worktree ? id : selected;
    selected = selected === worktree ? worktree : id;
  } else {
    base = null;
    selected = id;
  }
  scheduleRows();
  void loadDetails();
}

function closeDetails() {
  selected = null;
  base = null;
  activeFile = null;
  detailData = null;
  detailRevision++;
  byId("details").hidden = true;
  scheduleRows();
}

function detailRequest(extra) {
  return { from: base, to: selected, ...extra };
}

async function loadDetails() {
  const call = ++detailRevision;
  const section = byId("details");
  section.hidden = false;
  section.setAttribute("aria-busy", "true");
  byId("diff").hidden = true;
  activeFile = null;
  byId("detail-title").textContent = base ? `${base.slice(0, 8)} → ${selected === worktree ? "Working tree" : selected.slice(0, 8)}`
    : updatedVisible.get(selected)?.subject || "Revision details";
  byId("detail-meta").textContent = "Reading changes…";
  byId("detail-body").replaceChildren();
  byId("detail-tools").replaceChildren();
  byId("file-list").replaceChildren();
  try {
    const data = await scoped("details", detailRequest());
    if (call !== detailRevision) return;
    detailData = data;
    renderDetails();
  } catch (error) {
    if (call === detailRevision) byId("detail-meta").textContent = error.message;
  } finally {
    if (call === detailRevision) section.removeAttribute("aria-busy");
  }
}

function externalUrl(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : "";
  } catch {
    return "";
  }
}

function link(label, url) {
  const anchor = element("a", label);
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noreferrer noopener";
  return anchor;
}

function messageText(container, body) {
  const pattern = model.prefs.markdown
    ? /https?:\/\/[^\s<>()]+|#\d+|\x60[^\x60\n]+\x60|\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|\*[^*\n]+\*/g
    : /https?:\/\/[^\s<>()]+|#\d+/g;
  let offset = 0;
  for (const match of body.matchAll(pattern)) {
    const token = match[0];
    const style = token.charCodeAt(0) === 96 ? ["code", 1] :
      token.startsWith("***") ? ["strong", 3] : token.startsWith("**") ? ["strong", 2] :
      token.startsWith("*") ? ["em", 1] : null;
    if (style) {
      const styled = element(style[0], token.slice(style[1], -style[1]));
      if (style[1] === 3) styled.style.fontStyle = "italic";
      container.append(document.createTextNode(shortcodeText(body.slice(offset, match.index))), styled);
      offset = match.index + token.length;
      continue;
    }
    const isIssue = token.startsWith("#");
    const template = model.prefs.issueUrl;
    const url = externalUrl(isIssue ? (template ? template.replaceAll("{issue}", token.slice(1)) : "") : token);
    if (!url) continue;
    container.append(document.createTextNode(shortcodeText(body.slice(offset, match.index))), link(token, url));
    offset = match.index + token.length;
  }
  container.append(document.createTextNode(shortcodeText(body.slice(offset))));
}

function renderDetails() {
  const { changes, commit, review } = detailData;
  const verify = { G: "Good signature", B: "Bad signature", U: "Untrusted signature", X: "Expired signature",
    Y: "Expired key", R: "Revoked key", E: "Signature could not be checked" };
  const signature = commit?.signature && verify[commit.signature.status];
  byId("detail-meta").textContent = [
    commit ? `${commit.author} <${commit.email}> · ${new Date(commit.date).toLocaleString()}` : "",
    commit?.committer && commit.committer !== commit.author ? `Committed by ${commit.committer}` : "",
    signature ? signature + (commit.signature.signer ? " (" + commit.signature.signer + ")" : "") : "",
    `${changes.length} changed file${changes.length === 1 ? "" : "s"}`,
    review ? `${changes.filter(({ path }) => review.files.includes(path)).length} reviewed` : ""
  ].filter(Boolean).join(" · ");
  const body = byId("detail-body");
  body.replaceChildren();
  if (commit) {
    const message = commit.body.startsWith(commit.subject) ? commit.body.slice(commit.subject.length).trimStart() : commit.body;
    messageText(body, message);
  }
  const tools = byId("detail-tools");
  const row = updatedVisible.get(selected);
  tools.replaceChildren(button("Actions", () => actions(target(row), row.subject)),
    button(groupFiles ? "List files" : "Group files", () => { groupFiles = !groupFiles; renderDetails(); }));
  if (commit) tools.append(button("Copy hash", () => copy(commit.id)));
  if (selected !== worktree && updatedVisible.has(worktree)) {
    tools.append(button("Compare working tree", () => choose(worktree, true)));
  }
  if (selected !== worktree) {
    tools.append(button(review ? "End review" : "Start review", () => updateReview(review ? "end" : "start")));
  }
  const files = byId("file-list");
  files.replaceChildren();
  const groups = new Map();
  for (const change of changes) {
    const row = element("div", undefined, "file");
    const checked = Boolean(review?.files.includes(change.path));
    row.classList.toggle("needs-review", Boolean(review) && !checked);
    const type = change.status.trim();
    const status = element("span", type, "change-code " + (/^[A?]/.test(type) ? "add" : type === "D" ? "delete" : ""));
    const title = change.before ? `${change.before} → ${change.path}` : change.path;
    const diff = button(title, () => loadPatch(change), "file-path");
    row.append(status, diff);
    if (review) {
      const check = button(checked ? "✓" : "Review", () => updateReview("mark", change.path, !checked));
      check.setAttribute("aria-label", `${checked ? "Mark unreviewed" : "Mark reviewed"} ${change.path}`);
      row.append(check);
    }
    const folder = groupFiles && change.path.includes("/") ? change.path.slice(0, change.path.lastIndexOf("/")) : "";
    if (!folder) files.append(row);
    else {
      if (!groups.has(folder)) {
        const group = element("details", undefined, "file-group");
        group.open = true;
        group.append(element("summary", folder));
        groups.set(folder, group);
        files.append(group);
      }
      groups.get(folder).append(row);
    }
  }
}

async function updateReview(action, path, checked) {
  const current = detailRevision;
  try {
    const review = await scoped("review", detailRequest({ action, path, checked }));
    if (current !== detailRevision) return;
    detailData.review = review;
    renderDetails();
  } catch (error) { showError(error); }
}

async function loadPatch(change, stagedOnly = false) {
  const current = detailRevision;
  const query = detailRequest({ path: change.path, stagedOnly });
  const section = byId("diff");
  const view = byId("patch");
  activeFile = query;
  section.hidden = false;
  view.textContent = "Reading diff…";
  const tools = byId("diff-tools");
  tools.replaceChildren(
    button("Open diff in editor", () => attempt(() => scoped("editorDiff", query))),
    button("Copy path", () => copy(change.path))
  );
  if (!change.status.includes("D")) tools.append(button("Open file", () => attempt(() => scoped("openFile", query))));
  if (selected !== worktree && change.status !== "D") {
    tools.append(button("Open revision", () => attempt(() => scoped("openFile", { ...query, historical: true }))));
  } else if (selected === worktree && change.status !== "??" && change.status[0] !== " ") {
    tools.append(button(stagedOnly ? "All changes" : "Staged changes", () => loadPatch(change, !stagedOnly)));
  }
  try {
    const patch = await scoped("patch", query);
    if (activeFile !== query) return;
    const fragment = document.createDocumentFragment();
    for (const line of patch.text.split("\n")) {
      const style = line.startsWith("+") ? "patch-add" : line.startsWith("-") ? "patch-delete" : line.startsWith("@@") ? "patch-hunk" : "";
      fragment.append(element("span", line || " ", "patch-line " + style));
    }
    if (patch.truncated) fragment.append(element("span", "Diff truncated for display.", "patch-line patch-hunk"));
    if (current === detailRevision) view.replaceChildren(fragment);
    if (detailData?.review && !detailData.review.files.includes(change.path)) await updateReview("mark", change.path, true);
  } catch (error) {
    if (activeFile === query) view.textContent = error.message;
  }
}

async function attempt(callback) {
  try { return await callback(); } catch (error) { showError(error); }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const input = element("textarea");
    input.value = text;
    (dialog.open ? dialog : document.body).append(input);
    input.select();
    const copied = document.execCommand("copy");
    input.remove();
    if (!copied) { info("Clipboard is unavailable."); return; }
  }
  info("Copied to clipboard.");
}

function modal(title, nodes, primary, submit) {
  if (!dialog.open) dialogTrigger = document.activeElement;
  byId("dialog-title").textContent = title;
  byId("dialog-body").replaceChildren(...nodes);
  dialogSubmit = submit;
  const actions = [button("Cancel", () => dialog.close())];
  if (primary) {
    const run = element("button", primary.label, primary.destructive ? "destructive" : "primary");
    run.type = "submit";
    actions.push(run);
  }
  byId("dialog-actions").replaceChildren(...actions);
  if (!dialog.open) dialog.showModal();
  (byId("dialog-body").querySelector("input, select, button, a") ?? byId("dismiss")).focus();
}

function fieldNode(field) {
  const label = element("label", undefined, field.checkbox ? "check" : "");
  let input;
  if (field.choices) {
    input = element("select");
    selectOptions(input, field.choices, field.value);
  } else {
    input = element("input");
    input.type = field.checkbox ? "checkbox" : field.type ?? "text";
    if (field.checkbox) input.checked = field.value;
    else input.value = field.value ?? "";
    if (field.max) input.max = field.max;
    if (field.min) input.min = field.min;
  }
  input.name = field.name;
  input.required = Boolean(field.required);
  const caption = element("span", field.label);
  label.append(...(field.checkbox ? [input, caption] : [caption, input]));
  return label;
}

function formValue(field) {
  const input = form.elements.namedItem(field.name);
  return field.checkbox ? input.checked : field.type === "number" ? input.valueAsNumber : input.value;
}

function formValues(fields) {
  return Object.fromEntries(fields.map((field) => [field.name, formValue(field)]));
}

function trailingRefresh() {
  if (refreshQueued && !dialog.open && !running && !loading) {
    refreshQueued = false;
    if (model?.root) void load("refresh");
  }
}

async function actions(context, title) {
  await attempt(async () => {
    const entries = await scoped("actions", context);
    const menu = element("div", undefined, "action-list");
    const row = updatedVisible.get(context.key);
    for (const item of entries) menu.append(button(item.label, () => operationForm(context, item)));
    if (row && row.id !== worktree) {
      menu.append(button("Copy commit hash", () => copy(row.id)));
      if (row.stash) menu.append(button("Copy stash name", () => copy(row.stash)));
      menu.append(button("Show containing refs", () => attempt(async () => {
        const data = await scoped("membership", { key: row.id });
        const names = [...(data.head ? ["HEAD"] : []), ...data.refs, ...data.stashes];
        modal("Containing references", [element("pre", names.join("\n") || "No current reference contains this commit.")]);
      })));
      for (const ref of (refsByCommit.get(row.id) ?? []).filter(({ symbolic }) => !symbolic)) {
        menu.append(button("Actions for " + ref.name, () => actions({ kind: ref.type, key: ref.key }, ref.name)));
      }
    }
    if (["branch", "tag", "remote"].includes(context.kind)) {
      menu.append(button("Copy name", () => copy(title)));
    }
    if (context.kind === "tag") {
      menu.append(button("View tag details", async () => {
        const data = await attempt(() => scoped("tag", context));
        if (data !== undefined) modal(title, [element("pre", data.trim() || "Lightweight tag")]);
      }));
    }
    if (context.kind === "branch" && (model.remotes.length || model.prefs.prUrl)) {
      menu.append(button("Open pull request form", () => pullRequest(context, title)));
    }
    if (context.kind === "repository") menu.append(button("Remotes and settings", settingsDialog));
    if (!menu.children.length) menu.append(element("p", "No actions for this target."));
    modal(title, [menu]);
  });
}

function operationForm(context, action) {
  async function prepare(values) {
    const result = await scoped("prepare", { ...context, action: action.id, values });
    const summary = [element("p", model.root, "action-note"),
      element("pre", "git " + result.args.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(" ")),
      ...(result.impact ? [element("p", result.impact)] : []),
      ...(result.preview ? [element("pre", result.preview.trim())] : [])];
    modal(result.label, summary, { label: result.impact ? "Confirm and run" : "Run", destructive: Boolean(result.impact) },
      () => execute(result));
  }
  if (!action.fields.length) void attempt(() => prepare({}));
  else modal(action.label, action.fields.map(fieldNode), { label: "Review operation" },
    () => prepare(formValues(action.fields)));
}

async function execute(operation) {
  running = true;
  dialog.close();
  renderControls();
  showError("");
  info(operation.label + "…");
  try {
    const result = await scoped("execute", { token: operation.token, confirm: Boolean(operation.impact) });
    if (result.graph) renderModel(result.graph);
    if (result.error) showError(result.error);
    info(result.output ? result.output.slice(0, 160) : result.error ? "" : operation.label + " completed.");
    if (selected) void loadDetails();
  } finally {
    running = false;
    renderControls();
    trailingRefresh();
  }
}

function pullRequest(context, title) {
  const remote = model.remotes.find(({ name }) => name === "origin")?.name ?? model.remotes[0]?.name ?? "";
  const defaultBranch = model.refs.find((ref) => ref.symbolic?.startsWith("refs/remotes/" + remote + "/"))?.symbolic
    .replace("refs/remotes/" + remote + "/", "") ?? (model.branches.some(({ name }) => name === "main") ? "main" : "master");
  const fields = [
    { name: "remote", label: "Remote", value: remote, choices: model.remotes.map(({ name }) => ({ value: name, label: name })) },
    { name: "target", label: "Destination branch", required: true, value: defaultBranch }
  ];
  modal("Pull request from " + title, fields.map(fieldNode), { label: "Generate link" }, async () => {
    const url = await scoped("pullRequest", { ...context, ...formValues(fields) });
    const anchor = link("Open pull request form", url);
    modal("Pull request from " + title, [anchor, button("Copy link", () => copy(url))]);
  });
}

function branchDialog() {
  const list = element("fieldset");
  list.append(element("legend", "Branches"));
  for (const branch of model.branches) {
    const label = fieldNode({ name: "branch", label: branch.name, checkbox: true,
      value: model.prefs.branches.includes(branch.key) });
    label.querySelector("input").value = branch.key;
    list.append(label);
  }
  const pattern = fieldNode({ name: "branchPattern", label: "Branch pattern (optional)", value: model.prefs.branchPattern });
  pattern.querySelector("input").placeholder = "refs/heads/feature/*";
  modal("Filter history", [element("p", "Clear the selection to see all branches.", "action-note"), pattern, list],
    { label: "Apply" }, async () => {
      const values = {
        ...model.prefs, branchPattern: form.elements.namedItem("branchPattern").value,
        branches: Array.from(form.querySelectorAll('input[name="branch"]:checked')).map(({ value }) => value)
      };
      dialog.close();
      await load("preferences", { values });
    });
}

const checkbox = (name, label) => ({ name, label, checkbox: true });
const choice = (name, label, values) => ({
  name, label, choices: values.map(([value, label]) => ({ value, label }))
});

function settingsDialog() {
  const groups = [
    ["History", [
      checkbox("showRemotes", "Show remote-tracking branches"), checkbox("showRemoteHeads", "Show remote HEAD labels"),
      checkbox("showTags", "Show tag labels"), checkbox("tagHistory", "Include commits reachable only from tags"),
      checkbox("showStashes", "Show stashes"), checkbox("showWorking", "Show uncommitted changes"),
      checkbox("showUntracked", "Include untracked files"), checkbox("firstParent", "First-parent history"),
      checkbox("reflog", "Include reflog history"), checkbox("autoPage", "Load more while scrolling"),
      checkbox("openAtHead", "Scroll to HEAD when opening"),
      checkbox("useMailmap", "Apply .mailmap to author and committer identities"),
      checkbox("showSignatures", "Verify signed commits when opening details"),
      checkbox("showAvatars", "Fetch author avatars from Gravatar"),
      choice("order", "Commit ordering", [["topo", "Topology"], ["date", "Commit date"], ["author", "Author date"]]),
      { name: "pageSize", label: "Commits per page", type: "number", min: 25, max: 500, required: true }
    ]],
    ["Appearance", [
      choice("theme", "Theme", [["system", "System"], ["light", "Light"], ["dark", "Dark"]]),
      choice("edgeStyle", "Line style", [["smooth", "Curved"], ["angular", "Straight"]]),
      choice("palette", "Branch colors", [["default", "Default"], ["vivid", "Vivid"], ["pastel", "Pastel"]]),
      checkbox("showAuthor", "Show author"), checkbox("showDate", "Show date"), checkbox("showHash", "Show hash"),
      checkbox("mutedMerges", "Mute merge commit messages"),
      checkbox("markdown", "Render inline Markdown in commit messages"),
      checkbox("emoji", "Render emoji shortcodes in commit messages"),
      { name: "emojiMappings", label: "Custom shortcode mapping (JSON)" },
      checkbox("combineLabels", "Combine local and upstream branch labels"),
      choice("dateType", "Date source", [["author", "Author date"], ["commit", "Commit date"]]),
      choice("badgeDate", "Date display", [["relative", "Relative"], ["absolute", "Calendar date"]])
    ]],
    ["Issue and pull request links", [
      { name: "issueUrl", label: "Issue URL template ({issue})" },
      { name: "prUrl", label: "Pull request URL template ({source}, {target})" }
    ]]
  ];
  const sections = groups.map(([title, fields]) => {
    const section = element("fieldset");
    section.append(element("legend", title), ...fields.map((field) => fieldNode({ ...field, value: model.prefs[field.name] })));
    return section;
  });
  const remotes = element("fieldset");
  remotes.append(element("legend", "Remotes"));
  for (const remote of model.remotes) {
    const item = button(remote.name, () => actions({ kind: "remote-config", key: remote.name }, remote.name));
    item.title = remote.fetch ?? "";
    remotes.append(item);
  }
  remotes.append(button("Manage remotes", () => actions({ kind: "repository" }, "Repository actions")));
  const reviewSettings = button("Manage saved reviews", () => attempt(savedReviews));
  const clearAvatars = button("Clear avatar cache", () => {
    avatarUrls.clear();
    avatarVersion = Date.now();
    scheduleRows();
    info("Avatar cache cleared.");
  });
  const sharing = button("Export repository preferences", () => attempt(async () => {
    const summary = await scoped("exportSettings");
    modal("Export repository preferences", [element("p", "Write the saved settings to " + summary.path + "?")],
      { label: summary.exists ? "Replace file" : "Write file", destructive: summary.exists }, async () => {
        await scoped("exportSettings", { write: true, replace: summary.exists });
        dialog.close();
        info("Repository preferences exported.");
      });
  }));
  const fields = groups.flatMap(([, fields]) => fields);
  modal("Git Graph settings", [remotes, ...sections, reviewSettings, clearAvatars, sharing], { label: "Save" }, async () => {
    const values = { ...model.prefs, ...formValues(fields) };
    dialog.close();
    await load("preferences", { values });
  });
}

async function savedReviews(end) {
  const saved = await scoped("savedReviews", { end });
  if (end && selected) void loadDetails();
  const items = saved.map(({ key, from, to, files }) => button(
    `End review ${from ? from.slice(0, 8) + " → " : ""}${to.slice(0, 8)} · ${files} reviewed`,
    () => attempt(() => savedReviews(key))
  ));
  if (items.length) {
    items.push(button("End all reviews in this repository", () => {
      modal("End all reviews", [element("p", "Clear all review progress for " + model.root + "?")],
        { label: "End reviews", destructive: true }, () => savedReviews("*"));
    }));
  }
  modal("Saved reviews", items.length ? items : [element("p", "No reviews are saved for this repository.")]);
}

function keyboard(event) {
  const key = event.key.toLowerCase();
  if (dialog.open || !model?.root) return;
  const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement;
  if (event.ctrlKey || event.metaKey) {
    if (key === "f") { event.preventDefault(); toggleSearch(true); }
    else if (key === "h") { event.preventDefault(); goHead(); }
    else if (key === "r") { event.preventDefault(); void load("refresh"); }
    else if (key === "s" && !typing) {
      event.preventDefault();
      const stashes = model.rows.filter(({ stash }) => stash);
      const from = stashes.findIndex(({ id }) => id === selected);
      const next = stashes[from === -1 ? (event.shiftKey ? stashes.length - 1 : 0) :
        (from + (event.shiftKey ? -1 : 1) + stashes.length) % stashes.length];
      if (next) { jumpTo(next.id); choose(next.id, false); }
    } else if (selected && !typing && ["arrowup", "arrowdown"].includes(key)) {
      event.preventDefault();
      const row = updatedVisible.get(selected);
      const related = key === "arrowdown" ? row.parents.map((id) => updatedVisible.get(id)).filter(Boolean)
        : model.rows.filter(({ parents }) => parents.includes(row.id));
      const next = event.shiftKey ? related.at(-1) : related[0];
      if (next) { jumpTo(next.id); choose(next.id, false); }
    }
  } else if (key === "escape") {
    if (!byId("search").hidden) toggleSearch(false);
    else if (selected) closeDetails();
  } else if (key === "enter" && event.target === byId("query")) {
    event.preventDefault();
    stepMatch(event.shiftKey ? -1 : 1);
  } else if (!typing && selected && ["arrowup", "arrowdown"].includes(key)) {
    event.preventDefault();
    const index = model.rows.findIndex(({ id }) => id === selected);
    const row = model.rows[index + (key === "arrowdown" ? 1 : -1)];
    if (row) { jumpTo(row.id); choose(row.id, false); }
  }
}

function enableColumnResize() {
  const headers = byId("column-heads").children;
  for (const [key, index] of [["graph", 0], ["author", 2], ["date", 3], ["hash", 4]]) {
    const header = headers[index];
    const handle = element("span", undefined, "resize-handle");
    handle.addEventListener("pointerdown", (event) => {
      if (!model?.root) return;
      event.preventDefault();
      const start = event.clientX;
      const width = header.getBoundingClientRect().width;
      const direction = key === "hash" ? -1 : 1;
      handle.setPointerCapture(event.pointerId);
      let next = width;
      function resize(move) {
        next = Math.round(Math.min(320, Math.max(44, width + (move.clientX - start) * direction)));
        document.documentElement.style.setProperty("--" + key, next + "px");
        if (key === "hash") document.documentElement.style.setProperty("--narrow-hash", next + "px");
        scheduleRows();
      }
      function finish() {
        handle.removeEventListener("pointermove", resize);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", cancel);
        const values = { ...model.prefs, columnWidths: { ...model.prefs.columnWidths, [key]: next } };
        void load("preferences", { values });
      }
      function cancel() {
        handle.removeEventListener("pointermove", resize);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", cancel);
        renderModel(model);
      }
      handle.addEventListener("pointermove", resize);
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", cancel);
    });
    header.append(handle);
  }
}

byId("repository").addEventListener("change", (event) => {
  const root = event.target.value;
  if (root === "+") void load("addRepository");
  else if (root) void load("selectRepository", { root });
});
byId("refresh").addEventListener("click", () => load(model?.root ? "refresh" : "initialize"));
byId("head").addEventListener("click", goHead);
byId("find").addEventListener("click", () => toggleSearch(true));
byId("close-search").addEventListener("click", () => toggleSearch(false));
byId("query").addEventListener("input", () => findMatches());
byId("next-match").addEventListener("click", () => stepMatch(1));
byId("previous-match").addEventListener("click", () => stepMatch(-1));
byId("more").addEventListener("click", () => load("more"));
byId("branches").addEventListener("click", branchDialog);
byId("settings").addEventListener("click", settingsDialog);
byId("repository-actions").addEventListener("click", () => actions({ kind: "repository" }, "Repository actions"));
byId("close-details").addEventListener("click", closeDetails);
byId("dismiss").addEventListener("click", () => dialog.close());
form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (dialogSubmit) void attempt(dialogSubmit);
});
dialog.addEventListener("close", () => {
  dialogSubmit = null;
  if (dialogTrigger?.isConnected) dialogTrigger.focus();
  trailingRefresh();
});
history.addEventListener("scroll", () => {
  scheduleRows();
  if (model?.more && model.prefs.autoPage && history.scrollHeight - history.scrollTop - history.clientHeight < 100) {
    void load("more");
  }
});
new ResizeObserver(scheduleRows).observe(history);
window.addEventListener("resize", () => { if (model) renderModel(model); });
document.addEventListener("keydown", keyboard);
enableColumnResize();

function connect() {
  if (!window.mayoi) return false;
  window.mayoi.onMessage(receive);
  void load("initialize");
  return true;
}

if (!connect()) {
  const start = Date.now();
  const timer = setInterval(() => {
    if (connect()) clearInterval(timer);
    else if (Date.now() - start > 5_000) {
      clearInterval(timer);
      showError("Git Graph opens inside the Mayoi editor.");
    }
  }, 50);
}
})();
