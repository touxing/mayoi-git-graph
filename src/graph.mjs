export function historyTips(state, preferences) {
  const chosen = new Set(preferences.branches);
  const showAll = chosen.size === 0 && !preferences.branchPattern;
  const pattern = preferences.branchPattern ? globMatcher(preferences.branchPattern) : null;
  const tips = state.refs.filter((ref) => ref.navigable && !ref.symbolic && (
    ref.type === "tag" ? showAll && preferences.tagHistory :
      (ref.type === "branch" || preferences.showRemotes) &&
      (showAll || chosen.has(ref.fullName) || pattern?.test(ref.fullName))
  )).map((ref) => ref.id);
  if (showAll && state.head) tips.push(state.head);
  return [...new Set(tips)];
}

function globMatcher(pattern) {
  const escaped = pattern.split("*").map((segment) =>
    Array.from(segment).map((character) => "^$+?.()|{}[]\\".includes(character) ? "\\" + character : character)
      .join("")
  );
  return new RegExp("^" + escaped.join(".*") + "$");
}

export function mergeGraphRows(commits, stashes, working, head) {
  const byParent = new Map();
  const loaded = new Set(commits.map(({ id }) => id));
  const stashNames = new Map(stashes.map(({ id, stash }) => [id, stash]));
  const beginning = [];
  for (const stash of stashes) {
    if (loaded.has(stash.id)) continue;
    const parent = stash.parents[0];
    if (!loaded.has(parent)) {
      beginning.push(stash);
      continue;
    }
    const linked = byParent.get(parent) ?? [];
    linked.push(stash);
    byParent.set(parent, linked);
  }
  const rows = working ? [{ id: "worktree", parents: head ? [head] : [], subject: "Uncommitted changes" }] : [];
  rows.push(...beginning);
  for (const commit of commits) {
    const stash = stashNames.get(commit.id);
    rows.push(...(byParent.get(commit.id) ?? []), stash ? { ...commit, stash } : commit);
  }
  return rows;
}

export function layoutGraph(rows) {
  const lanes = [];
  const visited = new Set();
  let nextColor = 0;

  function allocate(id, preferred) {
    const existing = lanes.findIndex((lane) => lane?.id === id);
    if (existing >= 0) return existing;
    const slot = lanes[preferred] ? lanes.findIndex((lane) => !lane) : preferred;
    const index = slot < 0 ? lanes.length : slot;
    lanes[index] = { id, color: nextColor++ };
    return index;
  }

  return rows.map((row) => {
    const above = lanes.slice();
    const hole = lanes.findIndex((lane) => !lane);
    const at = allocate(row.id, hole < 0 ? lanes.length : hole);
    const node = lanes[at];
    lanes[at] = null;
    visited.add(row.id);
    const exits = [];
    const parents = (row.graphParents ?? row.parents).filter((parent) => !visited.has(parent));
    for (const [index, parent] of parents.entries()) {
      const known = lanes.findIndex((lane) => lane?.id === parent);
      if (index === 0 && known < 0) {
        lanes[at] = { id: parent, color: node.color };
        exits.push({ from: at, to: at, color: node.color, parent });
      } else {
        const nextHole = lanes.findIndex((lane) => !lane);
        const target = allocate(parent, nextHole < 0 ? lanes.length : nextHole);
        exits.push({ from: at, to: target, color: lanes[target].color, parent });
      }
    }
    const passing = above.flatMap((lane, index) => lane && index !== at
      ? [{ lane: index, color: lane.color, target: lane.id }] : []);
    const width = Math.max(above.length, lanes.length, at + 1);
    while (lanes.length && !lanes.at(-1)) lanes.pop();
    return { ...row, graph: { at, color: node.color, incoming: Boolean(above[at]), passing, exits, width } };
  });
}
