export const BRAND_COLOR_KEYS = [
  'primary',
  'primary_foreground',
  'accent',
  'background',
  'surface',
  'text',
  'muted',
  'success',
  'warning',
  'danger',
] as const;

export type BrandColorKey = (typeof BRAND_COLOR_KEYS)[number];
export type BrandColors = Record<BrandColorKey, string>;

export type ThemePresetId = 'bear_dark' | 'midnight' | 'bear_light' | 'high_contrast';
export type ThemePreference = 'brand' | 'system' | ThemePresetId;

export interface ThemePreset {
  id: ThemePresetId;
  label: string;
  description: string;
  colorScheme: 'dark' | 'light';
  colors: BrandColors;
}

const BEAR_DARK_PRESET: ThemePreset = {
  id: 'bear_dark',
  label: 'Bear Dark',
  description: 'Dark slate with Shop Amber-Gold accents',
  colorScheme: 'dark',
  colors: {
    primary: '#f59e0b',
    primary_foreground: '#111318',
    accent: '#fbbf24',
    background: '#16181d',
    surface: '#1e2129',
    text: '#e2e8f0',
    muted: '#94a3b8',
    success: '#22c55e',
    warning: '#f59e0b',
    danger: '#ef4444',
  },
};

const MIDNIGHT_PRESET: ThemePreset = {
  id: 'midnight',
  label: 'Midnight Shop',
  description: 'Cool deep navy for dim repair bays',
  colorScheme: 'dark',
  colors: {
    primary: '#f59e0b',
    primary_foreground: '#0f141c',
    accent: '#38bdf8',
    background: '#0f141c',
    surface: '#161d28',
    text: '#dce6f2',
    muted: '#8fa3ba',
    success: '#22c55e',
    warning: '#fbbf24',
    danger: '#f87171',
  },
};

const BEAR_LIGHT_PRESET: ThemePreset = {
  id: 'bear_light',
  label: 'Bear Light',
  description: 'Crisp bright surface for retail counters',
  colorScheme: 'light',
  colors: {
    primary: '#b45309',
    primary_foreground: '#ffffff',
    accent: '#92400e',
    background: '#f8fafc',
    surface: '#ffffff',
    text: '#0f172a',
    muted: '#475569',
    success: '#16a34a',
    warning: '#d97706',
    danger: '#dc2626',
  },
};

const HIGH_CONTRAST_PRESET: ThemePreset = {
  id: 'high_contrast',
  label: 'High Contrast',
  description: 'Maximum legibility for glare and accessibility',
  colorScheme: 'dark',
  colors: {
    primary: '#fbbf24',
    primary_foreground: '#090b0f',
    accent: '#ffd859',
    background: '#090b0f',
    surface: '#12161f',
    text: '#ffffff',
    muted: '#d8e2f0',
    success: '#4ade80',
    warning: '#ffd859',
    danger: '#ff7373',
  },
};

export const THEME_PRESETS: readonly ThemePreset[] = [
  BEAR_DARK_PRESET,
  MIDNIGHT_PRESET,
  BEAR_LIGHT_PRESET,
  HIGH_CONTRAST_PRESET,
] as const;

const PRESET_BY_ID: Record<ThemePresetId, ThemePreset> = {
  bear_dark: BEAR_DARK_PRESET,
  midnight: MIDNIGHT_PRESET,
  bear_light: BEAR_LIGHT_PRESET,
  high_contrast: HIGH_CONTRAST_PRESET,
};

const STORAGE_KEY = 'shopbear.theme';
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

function isHexColor(value: string | null | undefined): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value);
}

function relativeLuminance(hex: string): number {
  const parse = (offset: number): number => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return parse(1) * 0.2126 + parse(3) * 0.7152 + parse(5) * 0.0722;
}

export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

export function isDarkHex(hex: string): boolean {
  return relativeLuminance(hex) < 0.35;
}

export function getPreset(id: ThemePresetId): ThemePreset {
  return PRESET_BY_ID[id];
}

export function isThemePreference(value: string | null): value is ThemePreference {
  return (
    value === 'brand' ||
    value === 'system' ||
    value === 'bear_dark' ||
    value === 'midnight' ||
    value === 'bear_light' ||
    value === 'high_contrast'
  );
}

export function loadThemePreference(): ThemePreference {
  try {
    const storage = (globalThis as { localStorage?: { getItem(key: string): string | null } }).localStorage;
    const saved = storage?.getItem(STORAGE_KEY) ?? null;
    return isThemePreference(saved) ? saved : 'brand';
  } catch {
    return 'brand';
  }
}

export function saveThemePreference(pref: ThemePreference): void {
  try {
    const storage = (globalThis as { localStorage?: { setItem(key: string, value: string): void } }).localStorage;
    storage?.setItem(STORAGE_KEY, pref);
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

export function resolveTheme(
  preference: ThemePreference,
  branding: Partial<Record<BrandColorKey, string | null>> | null,
  systemPrefersDark: boolean,
): { colors: BrandColors; effectiveMode: ThemePresetId; colorScheme: 'dark' | 'light' } {
  if (preference === 'brand') {
    const colors: BrandColors = { ...BEAR_DARK_PRESET.colors };
    for (const key of BRAND_COLOR_KEYS) {
      const value = branding?.[key];
      if (isHexColor(value)) colors[key] = value;
    }
    const dark = isDarkHex(colors.background);
    return {
      colors,
      effectiveMode: dark ? 'bear_dark' : 'bear_light',
      colorScheme: dark ? 'dark' : 'light',
    };
  }

  const targetId: ThemePresetId =
    preference === 'system' ? (systemPrefersDark ? 'bear_dark' : 'bear_light') : preference;
  const preset = PRESET_BY_ID[targetId];
  const colors: BrandColors = { ...preset.colors };

  // Preserve tenant white-label primary/accent when they stay readable on the selected theme.
  const brandPrimary = branding?.primary;
  const brandPrimaryFg = branding?.primary_foreground;
  if (
    isHexColor(brandPrimary) &&
    isHexColor(brandPrimaryFg) &&
    contrastRatio(brandPrimaryFg, brandPrimary) >= 4.5
  ) {
    colors.primary = brandPrimary;
    colors.primary_foreground = brandPrimaryFg;
  }

  const brandAccent = branding?.accent;
  if (isHexColor(brandAccent) && contrastRatio(brandAccent, preset.colors.surface) >= 3.0) {
    colors.accent = brandAccent;
  }

  return {
    colors,
    effectiveMode: targetId,
    colorScheme: preset.colorScheme,
  };
}
