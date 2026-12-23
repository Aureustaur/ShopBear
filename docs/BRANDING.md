# ShopBear Branding & Themes

ShopBear uses the Bear Built geometric low-poly faceted bear emblem and dark slate palette, adapted with **Shop Amber-Gold** and a barcode/scanner motif for retail and repair operations.

All UI colors remain 100% white-label configurable through the PostgreSQL `branding_config` table and CSS custom properties (`--brand-*`).

## Brand Assets

| File | Dimensions | Purpose |
| :--- | :--- | :--- |
| `assets/shopbear-logo.svg` | `2000 × 800` | README hero logo at `440px`; dark slate plaque (`#242D37`) with outlined wordmark paths |
| `assets/shopbear-logo.png` | `1200 × 480` | Raster preview of the horizontal logo |
| `assets/shopbear-icon.svg` | `1024 × 1024` | Canonical rounded-square app icon, favicon, and default seeded organization logo |
| `assets/shopbear-icon.png` | `256 × 256` | Raster icon preview / desktop thumbnail |
| `assets/shopbear-icon-1024.png` | `1024 × 1024` | High-resolution raster icon source |
| `assets/bear-built-logo-dark.png` | Suite asset | Dark-mode Bear Built footer logo |
| `assets/bear-built-logo-light.png` | Suite asset | Light-mode Bear Built footer logo |
| `web/public/shopbear-icon.svg` | `1024 × 1024` | Static default favicon and header mark served by Vite |
| `web/public/shopbear-logo.svg` | `2000 × 800` | Static logo copy served by Vite |

Both SVG files are pure vector artwork with zero `<image>` or `<text>` elements so they render identically across browsers, GitHub, and desktop viewers.

## Bear Built Sibling Palette Position

| Application | Signature Accent | Plaque / Badge Slate |
| :--- | :--- | :--- |
| **ShopBear** | **Shop Amber-Gold** (`#F59E0B` / `#D97706` / `#B45309`) | `#242D37` / `#212A33` |
| **BenchBear** | PCB Emerald (`#25C16B` / `#1CA25B` / `#0F7743`) | `#242D37` / `#212A33` |
| **SliceBear** | Electric Blue (`#2281E4` / `#1D86EA` / `#1369B8`) | `#242D37` / `#212A33` |
| **CutBear** | Burnt Rust-Orange (`#E8924A` / `#C46A22`) | `#242D37` |
| **ImageBear** | Orchid Purple (`#EA90F8`) | `#162033` |
| **InkBear** | Electric Cyan | `#242D37` |
| **Kodiak** | Deep Vermilion (`#FF6E40`) | `#16181D` / `#1E2129` |

ShopBear's horizontal scanner beam uses `#EF4444` across crisp white (`#FFFFFF`) barcode bars.

## Built-In Theme Presets

Defined in `web/src/themes.ts` and mirrored as selectable presets under **Settings → Branding**:

| Token | Bear Dark (Default) | Midnight Shop | Bear Light | High Contrast |
| :--- | :--- | :--- | :--- | :--- |
| `--brand-primary` | `#f59e0b` | `#f59e0b` | `#b45309` | `#fbbf24` |
| `--brand-primary-foreground` | `#111318` | `#0f141c` | `#ffffff` | `#090b0f` |
| `--brand-accent` | `#fbbf24` | `#38bdf8` | `#92400e` | `#ffd859` |
| `--brand-background` | `#16181d` | `#0f141c` | `#f8fafc` | `#090b0f` |
| `--brand-surface` | `#1e2129` | `#161d28` | `#ffffff` | `#12161f` |
| `--brand-text` | `#e2e8f0` | `#dce6f2` | `#0f172a` | `#ffffff` |
| `--brand-muted` | `#94a3b8` | `#8fa3ba` | `#475569` | `#d8e2f0` |
| `--brand-success` | `#22c55e` | `#22c55e` | `#16a34a` | `#4ade80` |
| `--brand-warning` | `#f59e0b` | `#fbbf24` | `#d97706` | `#ffd859` |
| `--brand-danger` | `#ef4444` | `#f87171` | `#dc2626` | `#ff7373` |

## Regenerating Derivatives

If `assets/shopbear-logo.svg` is updated from a text-based source, convert text to paths first using Inkscape, then re-render PNGs with `rsvg-convert`:

```fish
inkscape --export-text-to-path --export-plain-svg --export-filename=assets/shopbear-logo.svg shopbear-logo-src.svg
rsvg-convert -w 256 -h 256 assets/shopbear-icon.svg -o assets/shopbear-icon.png
rsvg-convert -w 1024 -h 1024 assets/shopbear-icon.svg -o assets/shopbear-icon-1024.png
rsvg-convert -w 1200 -h 480 assets/shopbear-logo.svg -o assets/shopbear-logo.png
cp assets/shopbear-icon.svg web/public/shopbear-icon.svg
cp assets/shopbear-logo.svg web/public/shopbear-logo.svg
```
