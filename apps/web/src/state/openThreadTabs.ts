import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createOpenThreadTabs } from "@t3tools/client-runtime/state/open-thread-tabs";

const storageKey = "t3:open-thread-tabs:v1";
function restoreTabs() {
  try {
    const keys: unknown = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(keys))
      return [...new Set(keys)].flatMap((key) => {
        const ref = typeof key === "string" && parseScopedThreadKey(key);
        return ref ? [{ ...ref, title: "" }] : [];
      });
  } catch {
    // Storage can be disabled. Tabs still work for the life of this window.
  }
  return [];
}
export const openThreadTabs = createOpenThreadTabs(restoreTabs());
openThreadTabs.subscribe(() => {
  try {
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify(openThreadTabs.getSnapshot().map(scopedThreadKey)),
    );
  } catch {
    // Keep using the in-memory tabs when storage is unavailable.
  }
});
