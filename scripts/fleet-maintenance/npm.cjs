// Use npm's own content-addressed cache implementation so shared objects
// survive while any retained index entry still needs them.
const { execFileSync } = require("node:child_process");
const { realpathSync, statSync } = require("node:fs");
const path = require("node:path");
const root = path.join(require("node:os").homedir(), ".npm", "_cacache");
async function main() {
  if (realpathSync(root) !== root) throw Error("unexpected npm cache path");
  const bin = realpathSync(process.execPath);
  const npm = bin.startsWith("/opt/homebrew/")
    ? "/opt/homebrew/lib/node_modules/npm"
    : path.resolve(path.dirname(bin), "../lib/node_modules/npm");
  const cache = require(path.join(npm, "node_modules/cacache"));
  const cutoff = Date.now() - 7 * 86400000;
  const stale = new Set();
  for (const e of Object.values(await cache.ls(root))) {
    if (e.time >= cutoff || !e.path || !e.path.startsWith(root + path.sep)) continue;
    const s = statSync(e.path, { throwIfNoEntry: false });
    if (s && s.atimeMs < cutoff && s.mtimeMs < cutoff) stale.add(e.key);
  }
  const busy = execFileSync("ps", ["-axo", "comm="], { encoding: "utf8" })
    .split("\n")
    .some((s) => /^(npm|npx)( |$)/.test(path.basename(s)));
  const result = { stale: stale.size, busy };
  if (process.argv[2] === "apply" && stale.size && !busy) {
    const stats = await cache.verify(root, {
      concurrency: 1,
      filter: (e) => !(e.time < cutoff && stale.has(e.key)),
    });
    result.reclaimedBytes = stats.reclaimedSize;
  }
  console.log(JSON.stringify(result));
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
