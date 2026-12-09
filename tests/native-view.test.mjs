import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeGraph, nativeHistory } from "../src/native-history.mjs";
import { createNativeView } from "../src/native.mjs";

function fixture() {
  return {
    root: "C:/test/scene",
    repositories: [{ name: "scene", path: "C:/test/scene" }],
    branch: "test/5.3.4",
    head: "merge",
    prefs: { branches: [], branchPattern: "" },
    changed: 1,
    refs: [{ id: "merge", type: "branch", name: "test/5.3.4" }],
    rows: [
      { id: "worktree", parents: ["merge"], subject: "Uncommitted changes" },
      ...Array.from({ length: 12 }, (_, index) => ({
        id: `stash-${index}`, parents: [`other-${index}`],
        subject: `On release/archive: Saved experiment ${index}`, stash: `stash@{${index}}`
      })).reverse(),
      { id: "merge", parents: ["left", "right"], subject: "Merge feature branch" },
      { id: "left", parents: ["root"], subject: "Update the map", author: "Git Author" },
      { id: "right", parents: ["root"], subject: "Add labels" },
      { id: "root", parents: [], subject: "Base" }
    ]
  };
}

function allNodes(node) {
  return [node, ...(node.children ?? node.items ?? []).flatMap(allNodes)];
}

function denseFixture() {
  const branches = Array.from({ length: 15 }, (_, index) => ({
    id: `branch-${index}`, parents: ["root"], subject: `Topic ${index}`
  }));
  return {
    ...fixture(),
    rows: [{ id: "merge", parents: branches.map(({ id }) => id), subject: "Merge topic branches" },
      ...branches, { id: "root", parents: [], subject: "Base" }]
  };
}

test("stash and working changes do not consume commit graph lanes", () => {
  const model = fixture();
  const { commits, stashes, working } = nativeHistory(model);
  assert.equal(working.id, "worktree");
  assert.equal(stashes.length, 12);
  assert.equal(stashes[0].stash, "stash@{0}");
  assert.equal(stashes.at(-1).stash, "stash@{11}");
  assert.equal(Math.max(...commits.map(({ graph }) => graph.width)), 2);
  const [strip] = nativeGraph(commits, model.head).strips;
  assert.match(strip.svg, /<path d="[^"]*C/);
  assert.equal(strip.rows.length, 4);
  assert.doesNotMatch(strip.svg, /stash|Uncommitted/);
});

test("dense histories preserve lane spacing and trace the selected first-parent path", () => {
  const model = denseFixture();
  const { commits } = nativeHistory(model);
  const initial = nativeGraph(commits, model.head);
  assert.equal(initial.total, 15);
  assert.equal(initial.end, 9);
  assert.match(initial.strips[0].svg, /width="112"/);
  assert.match(initial.strips[0].svg, /M8 \d+V\d+.*M20 \d+V\d+/);
  assert.match(initial.strips[0].svg, /stroke-dasharray="3 2"/);
  assert.doesNotMatch(initial.strips[0].svg, /stroke-width="2.8"/);

  const traced = nativeGraph(commits, model.head, { selected: "branch-14", revealSelected: true });
  assert.equal(traced.start, 6);
  assert.equal(traced.end, 15);
  assert.equal(traced.focused, true);
  assert.match(traced.strips[0].svg, /width="112"/);
  assert.match(traced.strips[0].svg, /stroke-width="2.8"/);
  assert.match(traced.strips[0].svg, /opacity="0.25"/);
  assert.deepEqual(traced.strips.flatMap(({ rows }) => rows), commits);
});

test("the native sidebar pages lanes and reveals an offscreen selected commit", async () => {
  let rendered;
  const model = denseFixture();
  const native = createNativeView({
    dispatch: async (method) => method === "details" ? { changes: [] } : model
  }, {
    render: async (_id, node) => { rendered = node; },
    onShow: () => {},
    reveal: async () => {}
  }, {});
  const find = (predicate) => allNodes(rendered).find(predicate);

  await native.open();
  assert.ok(find(({ text }) => text === "Lanes 1–9 / 15"));
  await find(({ label }) => label === "Next").onClick();
  assert.ok(find(({ text }) => text === "Lanes 7–15 / 15"));
  await find(({ label }) => label === "Prev").onClick();
  assert.ok(find(({ text }) => text === "Lanes 1–9 / 15"));
  await find(({ key }) => key === "branch-14").onClick();
  assert.ok(find(({ text }) => text === "Lanes 7–15 / 15"));
  assert.ok(find(({ text }) => text === "First-parent path highlighted"));
  await find(({ label }) => label === "Close").onClick();
  assert.equal(find(({ text }) => text === "First-parent path highlighted"), undefined);
});

test("native sidebar keeps stash collapsed, finds it in search and limits the selected file list", async () => {
  let rendered;
  const model = fixture();
  const details = {
    changes: Array.from({ length: 8 }, (_, index) => ({ path: `change-${index}.txt`, status: "M" })),
    commit: { id: "left", subject: "Update the map", author: "Git Author", date: "2026-12-08T12:10:00+08:00" }
  };
  const native = createNativeView({
    dispatch: async (method) => method === "details" ? details : model
  }, {
    render: async (_id, node) => { rendered = node; },
    onShow: () => {},
    reveal: async () => {}
  }, {});
  const find = (predicate) => allNodes(rendered).find(predicate);
  await native.open();
  assert.ok(find(({ type }) => type === "svg"));
  assert.ok(find(({ key, description }) => key === "merge" && description === "HEAD"));
  assert.equal(find(({ key }) => key === "stash-0"), undefined);
  await find(({ label }) => label === "Stash · 12").onClick();
  assert.equal(find(({ key }) => key === "stash-0").label, "Saved experiment 0");
  await find(({ label }) => label === "Hide stash · 12").onClick();
  await find(({ type }) => type === "input").onSubmit("archive");
  assert.ok(find(({ key }) => key === "stash-0"));
  assert.equal(find(({ key }) => key === "merge"), undefined);

  await find(({ type }) => type === "input").onSubmit("");
  await find(({ key }) => key === "left").onClick();
  assert.ok(find(({ text }) => text?.includes("2026-12-08 12:10")));
  assert.ok(find(({ key }) => key === "change-4.txt"));
  assert.equal(find(({ key }) => key === "change-5.txt"), undefined);
  await find(({ label }) => label === "Show all 8 files").onClick();
  assert.ok(find(({ key }) => key === "change-7.txt"));
  await find(({ label }) => label === "Close").onClick();
  assert.equal(find(({ key }) => key === "change-0.txt"), undefined);
  assert.ok(find(({ key }) => key === "left"));
});
