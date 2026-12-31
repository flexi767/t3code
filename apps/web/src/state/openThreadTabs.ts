import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createOpenThreadTabs,
  type OpenThreadTab,
} from "@t3tools/client-runtime/state/open-thread-tabs";
import { isElectron } from "../env";

const storageKey = "t3:open-thread-tabs:v2";
const legacyKey = "t3:open-thread-tabs:v1";

function readTabs(storage: "localStorage" | "sessionStorage", key = storageKey) {
  try {
    const saved = window[storage].getItem(key);
    if (!saved) return null;
    const value: unknown = JSON.parse(saved);
    if (!value || typeof value !== "object") return null;
    const keys = key === legacyKey ? value : "tabs" in value ? value.tabs : null;
    if (!Array.isArray(keys)) return null;
    const tabs = [...new Set(keys)].flatMap((key) => {
      const ref = typeof key === "string" && parseScopedThreadKey(key);
      return ref ? [{ ...ref, title: "" }] : [];
    });
    const active = "active" in value ? value.active : null;
    return { tabs, active: tabs.find((tab) => scopedThreadKey(tab) === active) };
  } catch {
    return null;
  }
}

export function createSavedThreadTabs() {
  // Browser windows keep their own list on reload. A fresh window inherits the last saved list.
  const session = readTabs("sessionStorage");
  const saved =
    (isElectron ? (readTabs("localStorage") ?? session) : (session ?? readTabs("localStorage"))) ??
    readTabs("sessionStorage", legacyKey);
  const tabs = createOpenThreadTabs(saved?.tabs);
  let active: OpenThreadTab | undefined = saved?.active;

  const save = () => {
    const keys = tabs.getSnapshot().map(scopedThreadKey);
    if (active && !keys.includes(scopedThreadKey(active))) active = tabs.getSnapshot().at(-1);
    const value = JSON.stringify({ tabs: keys, active: active && scopedThreadKey(active) });
    for (const storage of ["localStorage", "sessionStorage"] as const) {
      try {
        window[storage].setItem(storageKey, value);
      } catch {
        // Either store can be unavailable. The in-memory tabs still work.
      }
    }
  };
  tabs.subscribe(save);
  return {
    ...tabs,
    open(tab: OpenThreadTab) {
      const changed = !active || scopedThreadKey(active) !== scopedThreadKey(tab);
      active = tab;
      const previous = tabs.getSnapshot();
      tabs.open(tab);
      // Selecting an existing tab doesn't change its position or publish a new list.
      if (changed && previous === tabs.getSnapshot()) save();
    },
    startupHash(location: Pick<Location, "pathname" | "search" | "hash">) {
      if (!active || location.pathname !== "/" || location.search || location.hash) return null;
      return `#/${encodeURIComponent(active.environmentId)}/${encodeURIComponent(active.threadId)}`;
    },
  };
}

export const openThreadTabs = createSavedThreadTabs();
