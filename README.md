# Git Graph for Mayoi

Browse Git branches and commits, compare revisions, review file changes, and run Git actions from Mayoi. The graph shows local and remote refs, tags, stash entries, and working changes. The native view spaces lanes evenly and highlights a selected commit's first-parent history.

![Git Graph in Mayoi showing a highlighted first-parent path in a 15-branch history](docs/branch-flow.png)

## Install

Requires Mayoi 0.23.11 or later and Git on the workspace machine.

    mayoi plugin install touxing/mayoi-git-graph

Open a Git repository and run **Git Graph: Open** from the command palette or click **Git Graph** in the status bar. **Git Graph: Open Native View** opens the native sidebar directly. The native view is also used if the Webview cannot start.

## Use the graph

- Select a commit to inspect its changes. Click a changed file to open its patch in Mayoi.
- To compare commits in the native view, select the base and choose **Compare with selected revision** from the other commit's action menu. In the Webview, hold Ctrl or Cmd while selecting the second commit.
- Use **Branches** and the search field to narrow history. In the native view, **Prev** and **Next** show adjacent lanes in histories with many branches.
- Use **Git actions** for repository operations or a row's action menu for commit and ref operations. Operations that can discard changes or rewrite history require confirmation.

## Develop and verify

    python tools/build.py
    node --test

The repository root can be installed directly. The Webview sources live in `assets/`. The build generates the self-contained `panel.html` in `dist/git-graph/` and creates the versioned ZIP. Copy that generated panel into the repository root when updating the installable package.

Run the Mayoi smoke test with `python tools/smoke.py --mayoi <path-to-Mayoi> --git <path-to-git>`.
