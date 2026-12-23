import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BRAND_COLOR_KEYS, THEME_PRESETS, contrastRatio, resolveTheme } from '../../web/src/themes.js';

const repoRoot = resolve(import.meta.dirname, '..', '..');

describe('Bear Built brand assets', () => {
  it('ships pure-vector icon and logo SVGs without text or raster embeds', () => {
    const iconSvg = readFileSync(resolve(repoRoot, 'assets/shopbear-icon.svg'), 'utf8');
    const logoSvg = readFileSync(resolve(repoRoot, 'assets/shopbear-logo.svg'), 'utf8');

    expect(iconSvg).toContain('viewBox="0 0 1024 1024"');
    expect(logoSvg).toContain('viewBox="0 0 2000 800"');
    expect(iconSvg).not.toMatch(/<(image|text)\b/i);
    expect(logoSvg).not.toMatch(/<(image|text)\b/i);

    expect(statSync(resolve(repoRoot, 'assets/shopbear-icon.svg')).size).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(statSync(resolve(repoRoot, 'assets/shopbear-logo.svg')).size).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('ships required raster derivatives and Vite public copies', () => {
    const requiredFiles = [
      'assets/shopbear-icon.png',
      'assets/shopbear-icon-1024.png',
      'assets/shopbear-logo.png',
      'assets/bear-built-logo-dark.png',
      'assets/bear-built-logo-light.png',
      'web/public/shopbear-icon.svg',
      'web/public/shopbear-logo.svg',
    ];
    for (const file of requiredFiles) {
      expect(statSync(resolve(repoRoot, file)).size, file).toBeGreaterThan(0);
    }
  });
});

describe('Bear Built theme presets', () => {
  it('defines four valid hex-color presets passing WCAG contrast checks', () => {
    expect(THEME_PRESETS.map((preset) => preset.id)).toEqual([
      'bear_dark',
      'midnight',
      'bear_light',
      'high_contrast',
    ]);

    for (const preset of THEME_PRESETS) {
      for (const key of BRAND_COLOR_KEYS) {
        expect(preset.colors[key], `${preset.id}.${key}`).toMatch(/^#[0-9a-f]{6}$/i);
      }

      expect(contrastRatio(preset.colors.text, preset.colors.background), `${preset.id} text/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(preset.colors.text, preset.colors.surface), `${preset.id} text/surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(preset.colors.primary_foreground, preset.colors.primary), `${preset.id} fg/primary`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(preset.colors.muted, preset.colors.background), `${preset.id} muted/bg`).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(preset.colors.muted, preset.colors.surface), `${preset.id} muted/surface`).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('preserves custom white-label colors in brand mode and adapts safely when switching themes', () => {
    const customBrand = {
      primary: '#0f766e',
      primary_foreground: '#ffffff',
      accent: '#14b8a6',
      background: '#f8fafc',
      surface: '#ffffff',
      text: '#0f172a',
    };

    const brandMode = resolveTheme('brand', customBrand, true);
    expect(brandMode.colorScheme).toBe('light');
    expect(brandMode.effectiveMode).toBe('bear_light');
    expect(brandMode.colors.primary).toBe('#0f766e');
    expect(brandMode.colors.accent).toBe('#14b8a6');
    expect(brandMode.colors.background).toBe('#f8fafc');

    const darkOverride = resolveTheme('bear_dark', customBrand, false);
    expect(darkOverride.colorScheme).toBe('dark');
    expect(darkOverride.effectiveMode).toBe('bear_dark');
    expect(darkOverride.colors.background).toBe('#16181d');
    expect(darkOverride.colors.primary).toBe('#0f766e');
    expect(darkOverride.colors.accent).toBe('#14b8a6');

    const lowContrastBrand = {
      primary: '#ffff00',
      primary_foreground: '#ffffff',
      accent: '#1e2129',
    };
    const safeDark = resolveTheme('bear_dark', lowContrastBrand, true);
    expect(safeDark.colors.primary).toBe('#f59e0b');
    expect(safeDark.colors.primary_foreground).toBe('#111318');
    expect(safeDark.colors.accent).toBe('#fbbf24');

    const systemLight = resolveTheme('system', null, false);
    expect(systemLight.effectiveMode).toBe('bear_light');
    const systemDark = resolveTheme('system', null, true);
    expect(systemDark.effectiveMode).toBe('bear_dark');
  });
});
