import { layoutGraph } from "./graph.mjs";
import { WORKTREE } from "./git.mjs";

const colors = ["#5772D8", "#20897B", "#B56731", "#9851A5", "#8A7022", "#367EAA", "#BB5170", "#53772E", "#664BB5"];
// Mayoi's native list uses 22-pixel rows with a one-pixel gap.
const rowStep = 23;
const rowsPerStrip = 40;
const laneSpacing = 12;
const visibleLaneLimit = 9;
const gutterPadding = 8;

export function nativeHistory({ rows, refs }) {
  const labels = new Map();
  for (const ref of refs) {
    const entries = labels.get(ref.id) ?? [];
    entries.push(ref);
    labels.set(ref.id, entries);
  }
  const stashes = rows.filter(({ stash }) => stash)
    .sort((a, b) => Number(a.stash.slice(7, -1)) - Number(b.stash.slice(7, -1)));
  return {
    labels,
    working: rows.find(({ id }) => id === WORKTREE),
    stashes,
    commits: layoutGraph(rows.filter(({ id, stash }) => id !== WORKTREE && !stash))
  };
}

export function stashTitle(subject) {
  const match = /^(?:WIP on|On) (.+?): (.+)$/.exec(subject);
  return match ? { title: match[2], branch: match[1] } : { title: subject };
}

export function commitRef(refs, isHead) {
  if (isHead) return "HEAD";
  const ref = refs.find(({ type }) => type === "branch") ??
    refs.find(({ type }) => type === "tag") ?? refs.find(({ symbolic }) => !symbolic);
  return ref?.name ?? "";
}

function firstParent(commit) {
  return (commit.graphParents ?? commit.parents)[0];
}

export function nativeGraph(commits, head, { offset = 0, selected, revealSelected = false } = {}) {
  const total = commits.reduce((max, commit) => Math.max(max, commit.graph.width), 1);
  const count = Math.min(total, visibleLaneLimit);
  const byId = new Map(commits.map((commit) => [commit.id, commit]));
  const selectedCommit = byId.get(selected);
  let start = Math.max(0, Math.min(offset, total - count));
  if (revealSelected && selectedCommit) {
    start = Math.max(selectedCommit.graph.at - count + 1, Math.min(start, selectedCommit.graph.at));
  }
  const end = start + count;
  const width = gutterPadding * 2 + (count - 1) * laneSpacing;
  const visible = (lane) => lane >= start && lane < end;
  const x = (lane) => visible(lane) ? gutterPadding + (lane - start) * laneSpacing : lane < start ? 0 : width;
  const color = (index) => colors[index % colors.length];
  const ancestry = new Set();
  let ancestor = selectedCommit?.id;
  while (ancestor && !ancestry.has(ancestor)) {
    ancestry.add(ancestor);
    const commit = byId.get(ancestor);
    ancestor = commit && firstParent(commit);
  }
  const focused = ancestry.size > 0;
  const strips = [];

  for (let offset = 0; offset < commits.length; offset += rowsPerStrip) {
    const rows = commits.slice(offset, offset + rowsPerStrip);
    const height = rows.length * rowStep - 1;
    const paths = [];
    const traced = [];
    const dots = [];
    function draw(path, index, highlighted, clipped = false) {
      const opacity = highlighted ? 1 : focused ? 0.25 : clipped ? 0.6 : 0.85;
      const dash = clipped ? ' stroke-dasharray="3 2"' : "";
      (highlighted ? traced : paths).push(
        `<path d="${path}" stroke="${color(index)}" opacity="${opacity}" fill="none" stroke-width="${highlighted ? 2.8 : 1.6}"${dash}/>`
      );
    }
    for (const [index, commit] of rows.entries()) {
      const graph = commit.graph;
      const top = index * rowStep;
      const center = top + 11;
      const bottom = top + rowStep;
      const sourceX = x(graph.at);
      const highlighted = ancestry.has(commit.id);
      for (const lane of graph.passing) {
        if (visible(lane.lane)) draw(`M${x(lane.lane)} ${top}V${bottom}`, lane.color, ancestry.has(lane.target));
      }
      if (graph.incoming && visible(graph.at)) {
        draw(`M${sourceX} ${top}V${center}`, graph.color, highlighted);
      }
      for (const edge of graph.exits) {
        const targetX = x(edge.to);
        if (sourceX === targetX && !visible(edge.to)) continue;
        const path = sourceX === targetX ? `M${sourceX} ${center}V${bottom}` :
          `M${sourceX} ${center}C${sourceX} ${center + 4} ${targetX} ${bottom - 4} ${targetX} ${bottom}`;
        const followsFirstParent = highlighted && edge.parent === firstParent(commit);
        draw(path, edge.color, followsFirstParent, !visible(graph.at) || !visible(edge.to));
      }
      if (!visible(graph.at)) continue;
      const ring = commit.id === selected || commit.id === head;
      const opacity = focused && !highlighted && !ring ? 0.48 : 1;
      const radius = ring ? 4.2 : highlighted ? 3.5 : 3.1;
      dots.push(`<circle cx="${sourceX}" cy="${center}" r="${radius}" fill="${color(graph.color)}" opacity="${opacity}"/>`);
      if (ring) {
        dots.push(`<circle cx="${sourceX}" cy="${center}" r="6.4" fill="none" stroke="${color(graph.color)}" opacity="0.6"/>`);
      }
    }
    strips.push({
      rows,
      height,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${paths.join("")}${traced.join("")}${dots.join("")}</svg>`
    });
  }
  return { strips, start, end, total, focused };
}
