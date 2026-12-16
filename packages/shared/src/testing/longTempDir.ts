// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as HostProcess from "../HostProcess.ts";

// Git and child processes resolve macOS /var to /private/var and Windows 8.3 names to long names.
if (HostProcess.Platform.defaultValue() === "darwin") {
  process.env.TMPDIR = NodeFS.realpathSync.native(NodeOS.tmpdir());
}
if (HostProcess.Platform.defaultValue() === "win32") {
  try {
    const longForm = NodeFS.realpathSync.native(NodeOS.tmpdir());
    process.env.TEMP = longForm;
    process.env.TMP = longForm;
  } catch {}
}
