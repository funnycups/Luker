#!/usr/bin/env python3
"""Generate Luker's cross-platform light/dark adaptive logo and app icon assets.

Reads the canonical 1024x1024 master mask (`scripts/assets/luker-logo-mask.png`)
and deterministically emits all Web, Desktop, iOS, Android, and HarmonyOS assets.

Usage:
    python3 scripts/generate-logos.py [--preview /path/to/preview.png]
"""

from __future__ import annotations

import argparse
import io
import shutil
import struct
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

REPO_ROOT = Path(__file__).resolve().parent.parent
MASK_PATH = REPO_ROOT / "scripts" / "assets" / "luker-logo-mask.png"

ICO_SIZES = (16, 32, 48, 64, 128, 256)
APPLE_ICON_SIZES = (57, 72, 114, 144, 192, 512)


def make_circle_mask(size: int, supersample: int = 4) -> np.ndarray:
    """Return a supersampled anti-aliased float32 circle mask in [0, 1]."""
    hi = size * supersample
    yy, xx = np.ogrid[:hi, :hi]
    center = (hi - 1) / 2.0
    radius = hi / 2.0
    dist2 = (xx - center) ** 2 + (yy - center) ** 2
    hi_mask = (dist2 <= radius * radius).astype(np.float32)
    return hi_mask.reshape(size, supersample, size, supersample).mean(axis=(1, 3))


def load_masks(mask_path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Load the 1024x1024 master mask and split into (circle_c, ring_b, sil_s)."""
    im = Image.open(mask_path).convert("RGBA")
    if im.size != (1024, 1024):
        raise ValueError(f"Expected 1024x1024 master mask, got {im.size}")

    alpha = np.asarray(im, dtype=np.float32)[:, :, 3] / 255.0
    circle_c = make_circle_mask(1024, supersample=4)
    # Clamp ring mask cleanly inside the geometric circle, then derive the
    # silhouette as the exact complement inside the circle so B + S == C
    # everywhere (zero transparent interior holes).
    ring_b = np.clip(alpha, 0.0, 1.0) * circle_c
    sil_s = np.clip(circle_c - ring_b, 0.0, 1.0)
    return circle_c, ring_b, sil_s


def render_emblem(
    ring_b: np.ndarray,
    sil_s: np.ndarray,
    circle_c: np.ndarray,
    ring_rgb: tuple[int, int, int],
    sil_rgb: tuple[int, int, int],
    border_width_frac: float = 0.0,
    border_rgb: tuple[int, int, int] = (26, 29, 36),
) -> Image.Image:
    """Render a 1024x1024 RGBA circular emblem with solid opaque interior."""
    size = circle_c.shape[0]
    safe_c = np.where(circle_c > 1e-6, circle_c, 1.0)
    w_ring = ring_b / safe_c
    w_sil = sil_s / safe_c

    rgb = np.zeros((size, size, 3), dtype=np.float32)
    for ch in range(3):
        rgb[:, :, ch] = w_ring * ring_rgb[ch] + w_sil * sil_rgb[ch]

    if border_width_frac > 0.0:
        inner_r = (size / 2.0) * (1.0 - border_width_frac)
        hi = size * 4
        yy, xx = np.ogrid[:hi, :hi]
        center = (hi - 1) / 2.0
        inner_hi = ((xx - center) ** 2 + (yy - center) ** 2 <= (inner_r * 4.0) ** 2).astype(
            np.float32
        )
        inner_mask = inner_hi.reshape(size, 4, size, 4).mean(axis=(1, 3))
        border_w = np.clip(1.0 - inner_mask, 0.0, 1.0)
        for ch in range(3):
            rgb[:, :, ch] = rgb[:, :, ch] * (1.0 - border_w) + border_rgb[ch] * border_w

    out = np.zeros((size, size, 4), dtype=np.uint8)
    out[:, :, :3] = np.clip(np.rint(rgb), 0, 255).astype(np.uint8)
    out[:, :, 3] = np.clip(np.rint(circle_c * 255.0), 0, 255).astype(np.uint8)
    return Image.fromarray(out, mode="RGBA")


def render_tile(
    emblem: Image.Image,
    size: int,
    emblem_scale: float,
    bg_top_rgb: tuple[int, int, int],
    bg_bottom_rgb: tuple[int, int, int],
) -> Image.Image:
    """Render a fully opaque RGB square tile with centered emblem."""
    t = np.linspace(0.0, 1.0, size, dtype=np.float32)[:, None, None]
    top = np.array(bg_top_rgb, dtype=np.float32)[None, None, :]
    bot = np.array(bg_bottom_rgb, dtype=np.float32)[None, None, :]
    grad = np.broadcast_to(top * (1.0 - t) + bot * t, (size, size, 3))
    base = Image.fromarray(np.clip(np.rint(grad), 0, 255).astype(np.uint8), mode="RGB").convert(
        "RGBA"
    )

    emblem_px = round(size * emblem_scale)
    resized = emblem.resize((emblem_px, emblem_px), Image.Resampling.LANCZOS)
    offset = (size - emblem_px) // 2
    base.alpha_composite(resized, (offset, offset))
    return base.convert("RGB")


def render_padded_rgba(emblem: Image.Image, size: int, emblem_scale: float) -> Image.Image:
    """Render an RGBA square canvas with transparent backdrop and centered emblem."""
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    emblem_px = round(size * emblem_scale)
    resized = emblem.resize((emblem_px, emblem_px), Image.Resampling.LANCZOS)
    offset = (size - emblem_px) // 2
    canvas.alpha_composite(resized, (offset, offset))
    return canvas


def render_monochrome_mask(ring_b: np.ndarray, size: int, emblem_scale: float) -> Image.Image:
    """Render an alpha-only monochrome mask for Android 13+ themed icons."""
    mask_1024 = np.zeros((1024, 1024, 4), dtype=np.uint8)
    mask_1024[:, :, 3] = np.clip(np.rint(ring_b * 255.0), 0, 255).astype(np.uint8)
    emblem = Image.fromarray(mask_1024, mode="RGBA")
    return render_padded_rgba(emblem, size, emblem_scale)


def _contours_to_path_d(binary_u8: np.ndarray, epsilon: float = 1.25) -> str:
    contours, _ = cv2.findContours(binary_u8, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
    subpaths: list[str] = []
    for contour in contours:
        if cv2.contourArea(contour) < 100.0:
            continue
        approx = cv2.approxPolyDP(contour, epsilon=epsilon, closed=True)
        pts = approx.reshape(-1, 2)
        if len(pts) < 3:
            continue
        cmds = [f"M{int(pts[0][0])} {int(pts[0][1])}"]
        for x, y in pts[1:]:
            cmds.append(f"L{int(x)} {int(y)}")
        cmds.append("Z")
        subpaths.append("".join(cmds))
    return "".join(subpaths)


def extract_adaptive_svg(ring_b: np.ndarray, sil_s: np.ndarray) -> str:
    """Trace the 1024x1024 masks into a compact prefers-color-scheme SVG without edge fringing."""
    # Draw the silhouette slightly dilated underneath the ring inside a shared circular clip
    # so there is no interior anti-aliasing seam and zero ring pixels behind the bottom shoulders.
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    sil_bin = cv2.dilate((sil_s >= 0.5).astype(np.uint8) * 255, kernel, iterations=1)
    ring_bin = (ring_b >= 0.5).astype(np.uint8) * 255

    sil_d = _contours_to_path_d(sil_bin, epsilon=1.25)
    ring_d = _contours_to_path_d(ring_bin, epsilon=1.25)
    if not sil_d or not ring_d:
        raise RuntimeError("Failed to extract SVG contours")

    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">\n'
        "  <style>\n"
        "    .ring { fill: #000000; }\n"
        "    .sil { fill: #ffffff; }\n"
        "    @media (prefers-color-scheme: dark) {\n"
        "      .ring { fill: #ffffff; }\n"
        "      .sil { fill: #000000; }\n"
        "    }\n"
        "  </style>\n"
        '  <defs><clipPath id="c"><circle cx="512" cy="512" r="512"/></clipPath></defs>\n'
        '  <g clip-path="url(#c)">\n'
        f'    <path class="sil" fill-rule="evenodd" d="{sil_d}"/>\n'
        f'    <path class="ring" fill-rule="evenodd" d="{ring_d}"/>\n'
        "  </g>\n"
        "</svg>\n"
    )


def write_png_ico(source: Image.Image, target_path: Path, sizes: tuple[int, ...] = ICO_SIZES) -> None:
    """Write a multi-resolution ICO file with lossless PNG frames for each size."""
    frames: list[tuple[int, bytes]] = []
    for s in sizes:
        resized = source.resize((s, s), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        resized.save(buf, format="PNG", optimize=True)
        frames.append((s, buf.getvalue()))

    header = struct.pack("<HHH", 0, 1, len(frames))
    dir_entries = bytearray()
    offset = 6 + 16 * len(frames)
    for s, payload in frames:
        dim = 0 if s >= 256 else s
        dir_entries.extend(
            struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(payload), offset)
        )
        offset += len(payload)

    target_path.parent.mkdir(parents=True, exist_ok=True)
    with target_path.open("wb") as f:
        f.write(header)
        f.write(dir_entries)
        for _, payload in frames:
            f.write(payload)


def save_png(im: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, format="PNG", optimize=True)


def build_preview_sheet(assets: dict[str, Image.Image], preview_path: Path) -> None:
    """Render a side-by-side contact sheet on dark and light backgrounds."""
    backgrounds = [
        ("Dark #07090F", (7, 9, 15)),
        ("Dark #15171A", (21, 23, 26)),
        ("Dark #242425", (36, 36, 37)),
        ("Light #E8ECF3", (232, 236, 243)),
        ("Light #EFECE5", (239, 236, 229)),
        ("Light #FFFFFF", (255, 255, 255)),
    ]
    rows = [
        ("logo-dark (web dark)", assets["logo_dark"], 72),
        ("logo-light (web light)", assets["logo_light"], 72),
        ("universal (desktop/ico)", assets["desktop_icon"], 72),
        ("tray-dark / tray-light", None, 40),
        ("iOS Light tile", assets["ios_light"], 72),
        ("iOS Dark fg", assets["ios_dark"], 72),
        ("iOS Tinted tile", assets["ios_tinted"], 72),
        ("PWA / Harmony dark tile", assets["harmony_app"], 72),
        ("Android Adaptive (bg+fg)", assets["android_composite"], 72),
        ("Android Monochrome", assets["android_mono"], 72),
        ("Harmony splash icon", assets["harmony_splash"], 72),
    ]

    label_w = 230
    col_w = 132
    row_h = 104
    header_h = 44
    width = label_w + col_w * len(backgrounds)
    height = header_h + row_h * len(rows)

    sheet = Image.new("RGBA", (width, height), (28, 30, 36, 255))
    draw = ImageDraw.Draw(sheet)
    font = ImageFont.load_default()

    # Column backgrounds
    for col_idx, (bg_name, rgb) in enumerate(backgrounds):
        x0 = label_w + col_idx * col_w
        draw.rectangle([x0, header_h, x0 + col_w - 1, height - 1], fill=(*rgb, 255))
        draw.text((x0 + 10, 15), bg_name, fill=(235, 238, 245, 255), font=font)

    for row_idx, (label, img, px) in enumerate(rows):
        y0 = header_h + row_idx * row_h
        draw.text((14, y0 + row_h // 2 - 6), label, fill=(225, 230, 238, 255), font=font)
        draw.line([(0, y0), (width, y0)], fill=(60, 64, 74, 255), width=1)
        for col_idx, (_, rgb) in enumerate(backgrounds):
            cx = label_w + col_idx * col_w + col_w // 2
            cy = y0 + row_h // 2
            if img is None:
                is_dark_bg = (rgb[0] + rgb[1] + rgb[2]) / 3 < 128
                tile = assets["tray_dark"] if is_dark_bg else assets["tray_light"]
                sample = tile.resize((px, px), Image.Resampling.LANCZOS)
            else:
                sample = img.convert("RGBA").resize((px, px), Image.Resampling.LANCZOS)
            sheet.alpha_composite(sample, (cx - px // 2, cy - px // 2))

    preview_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.convert("RGB").save(preview_path, format="PNG", optimize=True)


def generate_all(preview_path: Path | None = None) -> None:
    circle_c, ring_b, sil_s = load_masks(MASK_PATH)

    emblem_light = render_emblem(ring_b, sil_s, circle_c, (0, 0, 0), (255, 255, 255))
    emblem_dark = render_emblem(ring_b, sil_s, circle_c, (255, 255, 255), (0, 0, 0))
    emblem_universal = render_emblem(
        ring_b,
        sil_s,
        circle_c,
        (255, 255, 255),
        (0, 0, 0),
        border_width_frac=0.025,
        border_rgb=(26, 29, 36),
    )
    emblem_tinted = render_emblem(ring_b, sil_s, circle_c, (230, 230, 230), (26, 26, 26))

    # 1. Web logos
    logo_dark_512 = emblem_dark.resize((512, 512), Image.Resampling.LANCZOS)
    logo_light_512 = emblem_light.resize((512, 512), Image.Resampling.LANCZOS)
    save_png(logo_dark_512, REPO_ROOT / "public" / "img" / "logo-dark.png")
    save_png(logo_light_512, REPO_ROOT / "public" / "img" / "logo-light.png")
    shutil.copyfile(
        REPO_ROOT / "public" / "img" / "logo-dark.png",
        REPO_ROOT / "public" / "img" / "logo.png",
    )

    # 2. Adaptive SVG favicon + public/img/logo.svg
    svg_text = extract_adaptive_svg(ring_b, sil_s)
    (REPO_ROOT / "public" / "favicon.svg").write_text(svg_text, encoding="utf-8")
    (REPO_ROOT / "public" / "img" / "logo.svg").write_text(svg_text, encoding="utf-8")

    # 3. Fallback ICOs
    favicon_ico = REPO_ROOT / "public" / "favicon.ico"
    write_png_ico(emblem_universal, favicon_ico)
    shutil.copyfile(favicon_ico, REPO_ROOT / "public" / "st.ico")
    shutil.copyfile(favicon_ico, REPO_ROOT / "public" / "st-launcher.ico")

    # 4. PWA / Apple Touch Icons (opaque dark tile)
    for size in APPLE_ICON_SIZES:
        tile = render_tile(emblem_dark, size, 0.78, (28, 31, 38), (17, 19, 24))
        save_png(tile, REPO_ROOT / "public" / "img" / f"apple-icon-{size}x{size}.png")

    # 5. Desktop icons
    desktop_icon = emblem_universal.resize((512, 512), Image.Resampling.LANCZOS)
    tray_light = emblem_light.resize((64, 64), Image.Resampling.LANCZOS)
    tray_dark = emblem_dark.resize((64, 64), Image.Resampling.LANCZOS)
    save_png(desktop_icon, REPO_ROOT / "desktop-app" / "build" / "icon.png")
    save_png(tray_light, REPO_ROOT / "desktop-app" / "tray-icon.png")
    save_png(tray_dark, REPO_ROOT / "desktop-app" / "tray-icon-dark.png")

    # 6. iOS AppIcon set (1024x1024)
    ios_dir = REPO_ROOT / "ios-app" / "Luker" / "Assets.xcassets" / "AppIcon.appiconset"
    ios_light = render_tile(emblem_light, 1024, 0.80, (255, 255, 255), (255, 255, 255))
    ios_dark = render_padded_rgba(emblem_dark, 1024, 0.80)
    ios_tinted = render_tile(emblem_tinted, 1024, 0.80, (0, 0, 0), (0, 0, 0))
    save_png(ios_light, ios_dir / "AppIcon.png")
    save_png(ios_dark, ios_dir / "AppIcon-Dark.png")
    save_png(ios_tinted, ios_dir / "AppIcon-Tinted.png")

    # 7. Android Adaptive Icon layers (432x432 = 108dp @ xxxhdpi) + legacy fallback
    android_dir = REPO_ROOT / "android-app" / "app" / "src" / "main" / "res" / "drawable-nodpi"
    android_fg = render_padded_rgba(emblem_dark, 432, 0.52)
    android_mono = render_monochrome_mask(ring_b, 432, 0.46)
    android_fallback = emblem_universal.resize((512, 512), Image.Resampling.LANCZOS)
    save_png(android_fg, android_dir / "luker_logo_foreground.png")
    save_png(android_mono, android_dir / "luker_logo_monochrome.png")
    save_png(android_fallback, android_dir / "luker_logo.png")

    # 8. HarmonyOS launcher icon (opaque dark tile) + launch window splash icon
    harmony_dir = REPO_ROOT / "harmony-app" / "entry" / "src" / "main" / "resources" / "base" / "media"
    harmony_app = render_tile(emblem_dark, 512, 0.78, (28, 31, 38), (17, 19, 24))
    save_png(harmony_app, harmony_dir / "app_icon.png")
    save_png(logo_dark_512, harmony_dir / "start_window_icon.png")

    if preview_path is not None:
        # Simulate Android 72dp circular mask viewport over #15171A background
        android_comp = Image.new("RGBA", (432, 432), (21, 23, 26, 255))
        android_comp.alpha_composite(android_fg)
        crop_72 = android_comp.crop((72, 72, 360, 360))
        circ_mask = Image.fromarray(
            np.clip(np.rint(make_circle_mask(288) * 255.0), 0, 255).astype(np.uint8), mode="L"
        )
        crop_72.putalpha(circ_mask)

        # Render monochrome preview tinted light grey on dark/light backgrounds
        mono_vis = Image.new("RGBA", (432, 432), (168, 199, 250, 255))
        mono_vis.putalpha(android_mono.getchannel("A"))
        mono_crop = mono_vis.crop((72, 72, 360, 360))

        build_preview_sheet(
            {
                "logo_dark": logo_dark_512,
                "logo_light": logo_light_512,
                "desktop_icon": desktop_icon,
                "tray_dark": tray_dark,
                "tray_light": tray_light,
                "ios_light": ios_light,
                "ios_dark": ios_dark,
                "ios_tinted": ios_tinted,
                "harmony_app": harmony_app,
                "android_composite": crop_72,
                "android_mono": mono_crop,
                "harmony_splash": logo_dark_512,
            },
            preview_path,
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", type=Path, default=None, help="Optional contact sheet PNG path")
    args = parser.parse_args()
    generate_all(preview_path=args.preview)


if __name__ == "__main__":
    main()
