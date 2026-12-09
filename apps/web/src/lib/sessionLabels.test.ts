import { describe, expect, it } from "vite-plus/test";
import { compactSessionModel, sessionMachineLabel } from "./sessionLabels";

describe("session labels", () => {
  it.each([
    ["6.1 Sol", "S6.1"],
    ["GPT-6 Astra", "A6"],
    ["Claude Opus 4.6", "O4.6"],
    ["claude-opus-4-6", "O4.6"],
    ["Fable 5.5", "F5.5"],
    ["Opus", "O"],
    ["Claude Sonnet 4.6", "S4.6"],
    ["GPT-6.1 Terra", "T6.1"],
    ["GPT-6-Luna", "L6"],
    ["claude-haiku-4-5", "H4.5"],
    ["Sonnet", "S"],
    ["Haiku", "H"],
    ["Gemini 3 Pro", "Gemini 3 Pro"],
    ["4 Neon", "N"],
    ["gemini-4-neon", "N"],
    ["Grok 4.7", "G4.7"],
    ["Grok 4.7 Fast", "G4.7F"],
    ["Grok 4.6", "G4.6"],
    ["grok-4.5", "G4.5"],
  ])("formats %s as %s", (label, expected) => {
    expect(compactSessionModel(label)).toBe(expected);
    expect(compactSessionModel(label, false)).toBe(expected.replace(/(?<=[OSFATLHG])\d.*$/, ""));
  });

  it.each([
    ["m3", "M3"],
    ["m5", "M5"],
    ["j", "J"],
    ["Other host", "Other host"],
  ])("formats host %s as %s", (label, expected) =>
    expect(sessionMachineLabel(label)).toBe(expected),
  );
});
