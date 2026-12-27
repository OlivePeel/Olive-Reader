"""Generate crisp RGBA PNG and ICO icons for Olive Reader matching the in-app brand mark."""

import math
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "src-tauri", "icons")

# Exact CSS tokens from src/styles/tokens.css (.desk-brand-mark)
OLIVE = (79, 98, 60, 255)         # --accent (#4f623c)
OLIVE_BORDER = (63, 80, 47, 255)  # --accent-hover (#3f502f)
WHITE = (255, 255, 255, 255)      # --accent-ink (#ffffff)


def arc_points(cx: float, cy: float, r: float, start_deg: float, end_deg: float, steps: int = 24) -> list[tuple[float, float]]:
    pts = []
    for i in range(steps + 1):
        t = i / steps
        ang = math.radians(start_deg + (end_deg - start_deg) * t)
        pts.append((cx + r * math.cos(ang), cy + r * math.sin(ang)))
    return pts


def draw_thick_polyline(draw: ImageDraw.ImageDraw, pts: list[tuple[float, float]], width: float, color: tuple[int, int, int, int]) -> None:
    r = width / 2.0
    for i in range(len(pts) - 1):
        draw.line([pts[i], pts[i + 1]], fill=color, width=max(1, round(width)))
    for x, y in pts:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def render_brand_mark(size: int) -> Image.Image:
    """Render the exact .desk-brand-mark square with centered lucide BookOpen icon."""
    ss = 4 if size <= 256 else 2
    hi = size * ss
    img = Image.new("RGBA", (hi, hi), OLIVE)
    draw = ImageDraw.Draw(img)

    # Crisp 1px-equivalent outer border in --accent-hover (#3f502f)
    border_w = max(ss, round(hi * (1.0 / 28.0)))
    draw.rectangle([0, 0, hi - 1, hi - 1], outline=OLIVE_BORDER, width=border_w)

    # lucide BookOpen icon (24x24 viewBox) centered at 16/28 scale, strokeWidth=2
    icon_box = hi * (16.0 / 28.0)
    ox = (hi - icon_box) / 2.0
    oy = (hi - icon_box) / 2.0
    scale = icon_box / 24.0
    stroke = 2.0 * scale

    def tx(x: float, y: float) -> tuple[float, float]:
        return (ox + x * scale, oy + y * scale)

    # Center spine: M12 7v14
    draw_thick_polyline(draw, [tx(12, 7), tx(12, 21)], stroke, WHITE)

    # BookOpen outer outline in exact lucide-react coordinates:
    # M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z
    outline_path: list[tuple[float, float]] = []
    # bottom-left corner arc: (3,18) -> (2,17) around (3,17) r=1
    outline_path.extend(arc_points(3, 17, 1, 90, 180, 10))
    # top-left corner arc: (2,4) -> (3,3) around (3,4) r=1
    outline_path.extend(arc_points(3, 4, 1, 180, 270, 10))
    # top-left curve into spine: (8,3) -> (12,7) around (8,7) r=4
    outline_path.extend(arc_points(8, 7, 4, 270, 360, 24))
    # top-right curve from spine: (12,7) -> (16,3) around (16,7) r=4
    outline_path.extend(arc_points(16, 7, 4, 180, 270, 24))
    # top-right corner arc: (21,3) -> (22,4) around (21,4) r=1
    outline_path.extend(arc_points(21, 4, 1, 270, 360, 10))
    # bottom-right corner arc: (22,17) -> (21,18) around (21,17) r=1
    outline_path.extend(arc_points(21, 17, 1, 0, 90, 10))
    # bottom-right curve into spine: (15,18) -> (12,21) around (15,21) r=3
    outline_path.extend(arc_points(15, 21, 3, 270, 180, 20))
    # bottom-left curve from spine: (12,21) -> (9,18) around (9,21) r=3
    outline_path.extend(arc_points(9, 21, 3, 0, -90, 20))
    # close back to (3,18)
    outline_path.append((3, 18))

    draw_thick_polyline(draw, [tx(x, y) for x, y in outline_path], stroke, WHITE)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    png_map: dict[int, Image.Image] = {}
    for size in (16, 24, 32, 48, 64, 128, 256, 512):
        png_map[size] = render_brand_mark(size)

    png_map[32].save(os.path.join(OUT_DIR, "32x32.png"), format="PNG")
    png_map[128].save(os.path.join(OUT_DIR, "128x128.png"), format="PNG")
    png_map[256].save(os.path.join(OUT_DIR, "128x128@2x.png"), format="PNG")
    png_map[512].save(os.path.join(OUT_DIR, "icon.png"), format="PNG")

    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    png_map[256].save(
        os.path.join(OUT_DIR, "icon.ico"),
        format="ICO",
        sizes=[(s, s) for s in ico_sizes],
    )

    print("Generated Olive Reader icons in", OUT_DIR)


if __name__ == "__main__":
    main()
