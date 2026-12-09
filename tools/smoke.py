"""Exercise the packaged plugin inside an isolated Mayoi process."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


SMOKE_COMMAND = """
commands.register("git-graph.smokeWait", () => {});
commands.register("git-graph.smoke", async () => {
  const fixture = await workspace.root();
  const session = createSession(git, host);
  try {
    const graph = await session.dispatch("initialize");
    const root = graph.root;
    if (!root || graph.rows.length < 3 || !graph.rows.some((row) => row.parents.length === 2)) {
      throw new Error("The merge graph was not loaded in Mayoi.");
    }
    const first = graph.rows.at(-1).id;
    const revisions = { root, from: first, to: graph.head };
    const comparison = await session.dispatch("details", revisions);
    if (!comparison.changes.some(({ path }) => path === "feature.txt")) {
      throw new Error("Mayoi did not return the added file in the comparison.");
    }
    await session.dispatch("editorDiff", { ...revisions, path: "feature.txt" });
    const pending = await session.dispatch("prepare", { root, kind: "commit", key: graph.head,
      action: "branch-create", values: { name: "mayoi-smoke" } });
    const update = await session.dispatch("execute", { root, token: pending.token });
    if (update.error || !update.graph.refs.some(({ name }) => name === "mayoi-smoke")) {
      throw new Error(update.error || "The branch was not visible after refreshing.");
    }
    const exported = await session.dispatch("exportSettings", { root, write: true });
    const settings = JSON.parse(await workspace.readFile(exported.path));
    if (settings.order !== "topo") throw new Error("The shared repository settings were not exported.");
    await workspace.writeFile(gitPath(fixture, "smoke-result.json"),
      JSON.stringify({ passed: true, rows: graph.rows.length, files: comparison.changes.length }));
    await native.open();
  } catch (error) {
    await workspace.writeFile(gitPath(fixture, "smoke-result.json"), JSON.stringify({ passed: false, error: error.message }));
  }
});
"""


def smoke(mayoi, git, snapshot):
    project = Path(__file__).resolve().parents[1]
    subprocess.run([sys.executable, str(project / "tools" / "build.py")], check=True)
    with TemporaryDirectory(prefix="mayoi-git-graph-smoke-", ignore_cleanup_errors=True) as temporary:
        directory = Path(temporary)
        repo = directory / "mayoi-graph-fixture"
        repo.mkdir()
        env = {**os.environ, "PATH": str(git.parent) + os.pathsep + os.environ["PATH"],
               "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": str(directory / "gitconfig"),
               "MAYOI_DATA_DIR": str(directory / "profile")}

        def git_run(*args):
            return subprocess.run([str(git), *args], cwd=repo, env=env, text=True, check=True,
                                  capture_output=True, timeout=20).stdout.strip()

        git_run("init", "-b", "main")
        git_run("config", "user.name", "Mayoi smoke")
        git_run("config", "user.email", "test@example.invalid")
        (repo / "README.md").write_text("Root revision\n", encoding="utf-8")
        git_run("add", "README.md")
        git_run("commit", "-m", "Initial revision")
        git_run("switch", "-c", "feature")
        (repo / "feature.txt").write_text("Feature change\n", encoding="utf-8")
        git_run("add", "feature.txt")
        git_run("commit", "-m", "Add feature")
        git_run("switch", "main")
        git_run("merge", "--no-ff", "--no-edit", "feature")

        package = directory / "profile" / "plugins" / "git-graph"
        shutil.copytree(project / "dist" / "git-graph", package)
        manifest_path = package / "plugin.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["contributes"]["commands"].extend([
            {"id": "git-graph.smoke", "title": "Git Graph smoke test"},
            {"id": "git-graph.smokeWait", "title": "Wait for Git Graph smoke test"},
        ])
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with (package / "main.mjs").open("a", encoding="utf-8") as entry:
            entry.write("\n" + SMOKE_COMMAND)

        cli = subprocess.run([str(mayoi), "plugin", "list"], env={**env, "MAYOI_CLI": "1"},
                             capture_output=True, text=True, check=True, timeout=30)
        if "git-graph" not in cli.stdout:
            raise RuntimeError("Mayoi did not list the packaged plugin")
        screenshot = snapshot or directory / "mayoi.png"
        screenshot.parent.mkdir(parents=True, exist_ok=True)
        commands = ["git-graph.openNative", "git-graph.smoke", *(["git-graph.smokeWait"] * 12)]
        capture = subprocess.run([str(mayoi), str(repo)], cwd=repo, env={**env,
            "MAYOI_SNAPSHOT": str(screenshot), "MAYOI_SNAPSHOT_RUN": " ".join(commands)},
            text=True, capture_output=True, timeout=45)
        result_path = repo / "smoke-result.json"
        if capture.returncode or not result_path.exists() or not screenshot.exists():
            raise RuntimeError("Mayoi smoke test did not report a result. " + capture.stderr)
        result = json.loads(result_path.read_text(encoding="utf-8"))
        if not result["passed"] or not git_run("branch", "--list", "mayoi-smoke") or not (repo / ".git-graph.json").is_file():
            raise RuntimeError(result.get("error", "The expected branch was not created"))
        print(json.dumps(result))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mayoi", required=True, type=Path)
    parser.add_argument("--git", required=True, type=Path)
    parser.add_argument("--snapshot", type=Path)
    arguments = parser.parse_args()
    smoke(arguments.mayoi.resolve(), arguments.git.resolve(),
          arguments.snapshot.resolve() if arguments.snapshot else None)
