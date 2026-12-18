// Factory retains its own activity, lock, cleanliness and quarantine checks.
// Restrict the pass to the additional closed-issue paths approved by maintenance.
import * as NodePath from "node:path";
const [repo, paths, mode] = process.argv.slice(2);
const allow = new Set(JSON.parse(paths));
const { isStopped } = await import(NodePath.resolve("packages/cai/src/stop.ts"));
const { pruneWorktrees } = await import(NodePath.resolve("packages/cai/src/worktree-prune.ts"));
const result = pruneWorktrees(repo, {
  apply: mode === "apply",
  includeT3: true,
  isStopped: (dir) => !allow.has(dir) || isStopped(dir),
  beforeRemove: (dir) => {
    if (!allow.has(dir)) throw Error("outside maintenance scope");
  },
});
console.log(
  JSON.stringify({
    pruned: result.pruned.map((w) => w.path),
    kept: result.skipped.filter((w) => allow.has(w.path)),
  }),
);
