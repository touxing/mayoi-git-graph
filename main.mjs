import { commands, editor, events, log, process, settings, statusItem, storage, views, webview, window, workspace } from "mayoi";
import { createGit, gitPath } from "./src/git.mjs";
import { findGitMarkers } from "./src/repositories.mjs";
import { createNativeView } from "./src/native.mjs";
import { createSession, parentPath } from "./src/session.mjs";

const git = createGit((command, args, options) => process.run(command, args, options));
const folderStorage = { folder: true };
const host = {
  root: () => workspace.root(),
  activePath: async () => (await editor.active())?.document?.path,
  findRepositories: async () => {
    const root = await workspace.root();
    const markers = await findGitMarkers((command, args, options) => process.run(command, args, options), root).catch(() => []);
    return markers.map((path) => parentPath(path.startsWith("./") ? gitPath(root, path.slice(2)) : path));
  },
  get: (key) => storage.get(key, folderStorage),
  set: (key, value) => storage.set(key, value, folderStorage),
  stat: (path) => workspace.stat(path),
  read: (path) => workspace.readFile(path),
  write: (path, text) => workspace.writeFile(path, text),
  prompt: (options) => window.prompt(options),
  open: (path) => workspace.open(path),
  openText: (text, options) => window.openText(text, options)
};

async function openLink(url) {
  const root = await workspace.root();
  if (root && !await workspace.isRemote()) {
    try {
      const options = { cwd: root, timeout: 5_000 };
      let command = "rundll32.exe";
      let args = ["url.dll,FileProtocolHandler", url];
      if (!/^(?:[a-z]:[/\\]|\\\\)/i.test(root)) {
        const platform = await process.run("uname", ["-s"], options);
        command = platform.stdout.trim() === "Darwin" ? "open" : "xdg-open";
        args = [url];
      }
      if ((await process.run(command, args, options)).code === 0) return;
    } catch (error) {
      log.debug("Git Graph link launcher", error.message);
    }
  }
  await window.prompt({ title: "Open this URL in your browser", value: url });
}

let currentPanel;
let panelSubscription;
let desiredPath;
let invalidateTimer;
const sessions = new Map();
const native = createNativeView(createSession(git, host), views, window, openLink);
let bridgeGeneration = 0;

async function open(preferred) {
  if (preferred) {
    const entry = await workspace.stat(preferred).catch(() => null);
    if (entry && !entry.isDir) preferred = parentPath(preferred);
  }
  desiredPath = preferred;
  const expected = ++bridgeGeneration;
  let panel;
  try {
    panel = await webview.open("git-graph.panel");
  } catch {
    await native.open(preferred);
    return;
  }
  setTimeout(async () => {
    if (expected !== bridgeGeneration) return;
    panelSubscription?.dispose();
    panelSubscription = undefined;
    currentPanel = undefined;
    sessions.clear();
    await native.open(preferred).catch((error) => log.error(error.message));
    await panel.close().catch(() => {});
  }, 2_200);
  if (currentPanel) {
    await panel.post({ event: "showRepository" });
    return;
  }
  currentPanel = panel;
  panelSubscription = panel.onMessage(async (message) => {
    if (!message || !Number.isSafeInteger(message.id) || typeof message.method !== "string" ||
        typeof message.client !== "string" || !/^\d{1,20}-\d{1,22}$/.test(message.client)) return;
    bridgeGeneration++;
    const { client, id } = message;
    if (!sessions.has(client)) {
      if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
      sessions.set(client, createSession(git, host));
    }
    const session = sessions.get(client);
    const params = message.method === "initialize" ? { preferred: desiredPath } : message.params;
    try {
      const result = await session.dispatch(message.method, params);
      await panel.post({ client, id, result });
    } catch (error) {
      if (currentPanel === panel) {
        try {
          await panel.post({ client, id, error: error.message || "Git Graph could not complete that request." });
        } catch (postError) {
          log.debug("Git Graph panel is unavailable", postError.message);
        }
      }
    }
  });
}

commands.register("git-graph.open", () => open());
commands.register("git-graph.openRepository", async (path) => {
  const chosen = typeof path === "string" && path ? path : await window.prompt({
    title: "Path to a Git working tree", value: await workspace.root() ?? ""
  });
  if (chosen) await open(chosen);
});
commands.register("git-graph.openNative", () => native.open());

export async function activate() {
  const entry = statusItem("git-graph.status");
  async function update() {
    if (settings.get("statusBar") === false) await entry.hide();
    else await entry.set({ text: "Git Graph", icon: "branch", tooltip: "Open Git Graph", command: "git-graph.open" });
  }
  settings.onChange(update);
  await update();
}

events.on("workspace.changed", () => {
  desiredPath = undefined;
  return currentPanel?.post({ event: "workspaceChanged" }).catch(() => {});
});
events.on("editor.didSave", () => {
  if (!currentPanel) return;
  clearTimeout(invalidateTimer);
  invalidateTimer = setTimeout(() => currentPanel?.post({ event: "worktreeChanged" }).catch(() => {}), 400);
});
