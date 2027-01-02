import { describe, expect, it, vi } from "vite-plus/test";

import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "./timestampFormat";

// Node re-resolves the default zone when TZ is assigned, like a renderer after the OS zone changes.
function useTimeZone(timeZone: string): Disposable {
  const previous = process.env.TZ;
  process.env.TZ = timeZone;
  return {
    [Symbol.dispose]: () => {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    },
  };
}

it("writes full timestamps in the system locale", async () => {
  using _zone = useTimeZone("UTC");
  vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => "de-DE" } });
  vi.resetModules();
  try {
    const { formatFullTimestamp } = await import("./timestampFormat");
    expect(formatFullTimestamp("2026-11-19T18:05:00.000Z", "24-hour")).toBe("19.11.2026, 18:05:00");
  } finally {
    vi.unstubAllGlobals();
  }
});

// macOS "English, region Germany" reaches the renderer as en-DE and writes 04.05.26 like macOS.
it.each([
  ["en-DE", "04.05.26, 09:05"],
  ["en-DE-u-nu-arab", "٠٤.٠٥.٢٦, ٠٩:٠٥"],
  ["en-TH", "04/05/26 09:05"],
  ["en-TH-u-ca-gregory", "04/05/26 09:05"],
])(
  "preserves calendar and digits when formatting numeric dates for %s",
  async (locale, expected) => {
    using _zone = useTimeZone("UTC");
    vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => locale } });
    vi.resetModules();
    try {
      const { formatNumericDateTime } = await import("./timestampFormat");
      expect(formatNumericDateTime("2026-05-04T09:05:00.000Z", "locale")).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  ["en-DE", "05.04.25"],
  ["en-DE-u-nu-arab", "٠٥.٠٤.٢٥"],
  ["en-TH-u-ca-gregory", "5/4/25"],
  ["en-US", "4/5/2025"],
])(
  "uses the regional short date for older and upcoming messages in %s",
  async (locale, expected) => {
    using _zone = useTimeZone("Europe/Sofia");
    vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => locale } });
    vi.resetModules();
    try {
      const { formatDayAwareTimestamp, formatUpcomingTimestamp } =
        await import("./timestampFormat");
      const at = "2025-04-05T12:05:00.000Z";
      const past = formatDayAwareTimestamp(at, "24-hour", Date.parse("2026-01-02T12:00:00Z"));
      const future = formatUpcomingTimestamp(
        at,
        "24-hour",
        Date.parse("2024-12-01T12:00:00Z"),
        "Europe/Sofia",
      );
      expect(past.split(" ")[0]).toBe(expected);
      expect(future).toBe(past);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("localizes the day period while honoring the system clock and explicit 24-hour mode", async () => {
  using _zone = useTimeZone("UTC");
  vi.stubGlobal("window", { desktopBridge: { getSystemLocale: () => "en-US" } });
  vi.resetModules();
  try {
    const { formatShortTimestamp } = await import("./timestampFormat");
    const date = "2026-11-19T18:05:00.000Z";
    expect(formatShortTimestamp(date, "locale", "zh")).toBe("下午6:05");
    expect(formatShortTimestamp(date, "24-hour", "zh")).toBe("18:05");
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});
