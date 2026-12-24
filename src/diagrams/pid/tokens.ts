import { BASE_THEMES, resolveBaseTheme, resolveIndustrialTheme } from "../../core/theme";

export interface PidTokens {
  /** Canvas; also the halo behind text that sits next to a pipe. */
  bg: string;
  /** Interior of symbols and bubbles, opaque so pipes never show through. */
  paper: string;
  /** Pipes, symbol outlines and primary text. */
  ink: string;
  /** Internals of a symbol: trays, tubes, impellers. */
  detail: string;
  /** Software links and secondary annotations. */
  muted: string;
  error: string;
}

const light = resolveBaseTheme("default");

/** P&IDs are printed drawings: black ink on white, no category colours. */
export const PID_LIGHT_TOKENS: PidTokens = {
  bg: light.bg,
  paper: light.fill,
  ink: "#1d1d1d",
  detail: "#555",
  muted: "#6a6a6a",
  error: "#c0392b",
};

export function resolvePidTokens(theme = "default"): PidTokens {
  if (theme === "default" || !(theme in BASE_THEMES)) return PID_LIGHT_TOKENS;
  const t = resolveIndustrialTheme(theme);
  return { bg: t.bg, paper: t.fill, ink: t.stroke, detail: t.textMuted, muted: t.textMuted, error: t.error };
}
