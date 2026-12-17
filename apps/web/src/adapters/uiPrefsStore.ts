export type AccentThemeId = "gold" | "sage" | "coral" | "ice" | "mono";
export type UiDensity = "comfortable" | "compact";
export type OptionalToolId =
  | "dictionary"
  | "snippets"
  | "style"
  | "transform"
  | "scratchpad"
  | "dictations";

export interface UiCustomizationPrefs {
  accentTheme: AccentThemeId;
  density: UiDensity;
  pinnedTools: OptionalToolId[];
  showToolsExpanded: boolean;
}

export const ACCENT_THEMES: Record<
  AccentThemeId,
  { label: string; hex: string; soft: string }
> = {
  gold: { label: "Warm Gold", hex: "#D99B52", soft: "rgba(217, 155, 82, 0.14)" },
  sage: { label: "Sage", hex: "#79B487", soft: "rgba(121, 180, 135, 0.14)" },
  coral: { label: "Terracotta", hex: "#E06B52", soft: "rgba(224, 107, 82, 0.14)" },
  ice: { label: "Steel Blue", hex: "#7AA7E5", soft: "rgba(122, 167, 229, 0.14)" },
  mono: { label: "Chalk Mono", hex: "#EAE4DC", soft: "rgba(234, 228, 220, 0.12)" },
};

export const DEFAULT_UI_PREFS: UiCustomizationPrefs = {
  accentTheme: "gold",
  density: "comfortable",
  pinnedTools: [],
  showToolsExpanded: false,
};

const UI_PREFS_KEY = "fennec_ui_prefs_v1";

export function loadUiPrefs(): UiCustomizationPrefs {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    const parsed = JSON.parse(raw) as Partial<UiCustomizationPrefs>;
    return {
      accentTheme:
        parsed.accentTheme && parsed.accentTheme in ACCENT_THEMES
          ? parsed.accentTheme
          : DEFAULT_UI_PREFS.accentTheme,
      density: parsed.density === "compact" ? "compact" : "comfortable",
      pinnedTools: Array.isArray(parsed.pinnedTools) ? parsed.pinnedTools : [],
      showToolsExpanded: Boolean(parsed.showToolsExpanded),
    };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

export function saveUiPrefs(prefs: UiCustomizationPrefs): void {
  localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  applyUiPrefsToDocument(prefs);
}

export function resetUiPrefs(): UiCustomizationPrefs {
  localStorage.removeItem(UI_PREFS_KEY);
  applyUiPrefsToDocument(DEFAULT_UI_PREFS);
  return { ...DEFAULT_UI_PREFS };
}

export function applyUiPrefsToDocument(prefs: UiCustomizationPrefs): void {
  if (typeof document === "undefined") return;
  const theme = ACCENT_THEMES[prefs.accentTheme] ?? ACCENT_THEMES.gold;
  document.documentElement.style.setProperty("--accent-brass", theme.hex);
  document.documentElement.style.setProperty("--accent-brass-soft", theme.soft);
  document.documentElement.dataset.density = prefs.density;
}
