// oxlint-disable effecttsgo/node-builtin-import -- inject a short write into an actual temporary attachment file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import { publishMoveFile } from "./ThreadMoveService.ts";

it("keeps partial writes out of final attachment names and safely retries publication", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-move-files-"));
  const path = NodePath.join(directory, "attachment.bin");
  const bytes = Buffer.from("complete attachment bytes");
  try {
    const writeFileSync: typeof NodeFS.writeFileSync = (file) => {
      NodeFS.writeFileSync(file, Buffer.from("partial"));
      throw new Error("Simulated disk exhaustion");
    };
    assert.throws(
      () => publishMoveFile(path, bytes, { writeFileSync, unlinkSync: NodeFS.unlinkSync }),
      "Simulated disk exhaustion",
    );
    assert.isFalse(NodeFS.existsSync(path));
    assert.deepEqual(NodeFS.readdirSync(directory), []);
    publishMoveFile(path, bytes);
    publishMoveFile(path, bytes);
    assert.deepEqual(NodeFS.readFileSync(path), bytes);
    assert.throws(() => publishMoveFile(path, Buffer.from("different")), "does not match");
    assert.deepEqual(NodeFS.readFileSync(path), bytes);
    assert.deepEqual(NodeFS.readdirSync(directory), ["attachment.bin"]);
    const cleanupPath = NodePath.join(directory, "cleanup.bin");
    assert.throws(
      () =>
        publishMoveFile(cleanupPath, bytes, {
          writeFileSync,
          unlinkSync: () => {
            throw new Error("Secondary cleanup failure");
          },
        }),
      "Simulated disk exhaustion",
    );
    assert.isFalse(NodeFS.existsSync(cleanupPath));
    publishMoveFile(cleanupPath, bytes);
    assert.deepEqual(NodeFS.readFileSync(cleanupPath), bytes);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
