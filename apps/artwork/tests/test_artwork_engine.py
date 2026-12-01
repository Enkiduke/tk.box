"""Renderer parity, offline provider fixtures, and real HTTP/cache/CLI checks for tk.box's artwork engine.

Run from the repository root: py -3 -m unittest discover -s apps/artwork/tests"""

import ast
from contextlib import contextmanager, redirect_stdout, redirect_stderr
from dataclasses import asdict
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageChops

STANDALONE = Path(__file__).resolve().parents[1]
ROOT = STANDALONE.parent
needs_parent_app = unittest.skipUnless((ROOT / "backend").is_dir(), "compares against the parent app in ../backend")
sys.path.insert(0, str(STANDALONE))
import engine_common as common
import artwork_engine as sp


def example_config():
    """tk.box's example layouts (example-main, tk-movies, tk-tv...), which these tests pin down; tk.box seeds its own from defaults.json."""
    return sp.read_config(STANDALONE / "tests" / "example_layouts.json")


def rendered_path(base, rating_key):
    matches = [path.parent / "rendered.jpg" for path in (base / "assets").rglob(".artwork.json")
               if str(json.loads(path.read_text())["rating_key"]) == str(rating_key)]
    if len(matches) != 1:
        raise AssertionError(f"Expected one asset folder for Plex ID {rating_key}, got {matches}")
    return matches[0]


def main_style(**changes):
    config = example_config()
    return sp.make_style({**config["layouts"][config["default_layout"]], **changes})


def configured(**changes):
    return {"default_layout": "custom", "layouts": {"custom": {}}, **changes}


def with_templates(base=None, season=None, episode=None):
    """A config whose "custom" layout has season and/or episode templates of its own."""
    layouts = {"custom": base or {}}
    for role, options in (("season", season), ("episode", episode)):
        if options is not None:
            layouts[f"custom-{role}"] = {"extends": "custom", "role": role, **options}
    return configured(layouts=layouts)


def original_renderer():
    """Load the real app's image functions without its database/server startup."""
    namespace = {"Image": Image, "ImageDraw": ImageDraw, "ImageFilter": ImageFilter,
                 "np": np, "Dict": dict, "Any": object,
                 "resolve_canvas_size": lambda options: (2000, 3000),
                 "scale_options_for_canvas": lambda options: options,
                 "apply_overlay_config": lambda canvas, *args: canvas}
    class RemoveAppImports(ast.NodeTransformer):
        def visit_ImportFrom(self, node):
            return None if node.level else node
    for filename, names in (
        ("universal.py", {"_resize_cover", "_add_vignette", "_add_grain", "build_base_poster"}),
        ("uniformlogo.py", {"render_uniform_logo"}),
    ):
        tree = ast.parse((ROOT / "backend/templates" / filename).read_text(encoding="utf-8"))
        functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
        module = RemoveAppImports().visit(ast.Module(body=functions, type_ignores=[]))
        exec(compile(ast.fix_missing_locations(module), filename, "exec"), namespace)
    return namespace["render_uniform_logo"]


class RendererTests(unittest.TestCase):
    @needs_parent_app
    def test_main_layout_follows_actual_main_preset(self):
        tree = ast.parse((ROOT / "backend/api/presets.py").read_text(encoding="utf-8"))
        assignment = next(n for n in tree.body if isinstance(n, ast.AnnAssign) and n.target.id == "_DEFAULT_PRESETS_TEMPLATE")
        presets = ast.literal_eval(assignment.value)["uniformlogo"]["presets"]
        options = next(p["options"] for p in presets if p["name"] == "simposter-main")
        explicit = example_config()["layouts"]["example-main"]
        for name, value in asdict(main_style()).items():
            if name in options and name in explicit:
                self.assertEqual(value, options[name], name)

    @needs_parent_app
    def test_exact_pixels_without_grain_against_app(self):
        reference = original_renderer()
        logo = Image.new("RGBA", (403, 79), (255, 220, 65, 170))
        ImageDraw.Draw(logo).rectangle((3, 10, 70, 55), fill=(0, 80, 255, 255))
        background = Image.fromarray(np.random.default_rng(42).integers(0, 256, (383, 301, 4), dtype=np.uint8))
        style = main_style(grain_amount=0)
        actual = sp.Renderer(style).render(background, logo)
        expected = reference(background, logo, asdict(style)).convert("RGB")
        np.testing.assert_array_equal(np.asarray(actual), np.asarray(expected))

    def test_small_canvas_logo_proportions_and_stock(self):
        style = main_style(width=200, height=300, grain_amount=0, vignette_strength=0)
        renderer = sp.Renderer(style)
        logo = Image.new("RGBA", (1282, 352), "white")
        result = renderer.render(Image.new("RGBA", (200, 300), "black"), logo)
        self.assertEqual(result.getpixel((100, 249)), (255, 255, 255))
        self.assertEqual(result.getpixel((100, 230)), (0, 0, 0))
        stock = renderer.render(Image.new("RGBA", (200, 300), "red"), stock=True)
        self.assertEqual(stock.getpixel((100, 290)), (255, 0, 0))

    def test_generic_defaults_do_not_embed_main_look(self):
        style = sp.Style()
        self.assertEqual((style.poster_shift_y, style.matte_height_ratio, style.fade_height_ratio,
                          style.vignette_strength), (0, 0, 0, 0))
        self.assertEqual((style.poster_filter, style.logo_preference), ("all", "any"))

    def test_layouts_share_effect_masks(self):
        styles = sp.layout_styles(example_config())
        movies = sp.Renderer(styles["tk-movies", False])
        tv = sp.Renderer(styles["tk-tv", False])
        self.assertIs(movies.matte, tv.matte)
        self.assertIs(movies.vignette, tv.vignette)

    def test_logo_alignment(self):
        style = sp.Style(width=200, height=300, uniform_logo_max_w=400, uniform_logo_max_h=400,
                         uniform_logo_h_align="left", uniform_logo_v_align="bottom")
        image = sp.Renderer(style).render(Image.new("RGB", (200, 300), "black"),
                                          Image.new("RGBA", (400, 200), "white"))
        self.assertEqual(image.size, (200, 300))
        self.assertEqual(image.getpixel((80, 150)), (255, 255, 255))
        self.assertEqual(image.getpixel((80, 140)), (0, 0, 0))

    def test_boxes_say_where_each_layer_was_drawn(self):
        # The layout editor's preview selects layers by these boxes, so they must match the final image.
        style = sp.Style(width=200, height=300, uniform_logo_max_w=400, uniform_logo_max_h=400, matte_height_ratio=0.2, fade_height_ratio=0)
        renderer = sp.Renderer(style)
        image = renderer.render(Image.new("RGB", (200, 300), "black"), Image.new("RGBA", (400, 200), "white"))
        white = Image.eval(image.convert("L"), lambda value: 255 if value == 255 else 0).getbbox()
        self.assertEqual(renderer.boxes["logo"], list(white))
        self.assertEqual(renderer.boxes["artwork"], [0, 0, 200, 300])
        self.assertEqual(renderer.boxes["matte"], [0, 240, 200, 300])

    def test_season_text_placeholders_and_visible_position(self):
        style = sp.Style(width=200, height=300, logo_mode="none", text_overlay_enabled=True,
                         custom_text="{season}", font_size=150, position_y=0.95, text_transform="uppercase")
        background = Image.new("RGB", (200, 300), "black")
        image = sp.Renderer(style).render(background, item={"season": 1})
        box = ImageChops.difference(image, background).getbbox()
        self.assertIsNotNone(box)
        self.assertTrue(270 < box[1] < box[3] < 300)
        specials = sp.Renderer(style).render(background, item={"season": 0})
        self.assertNotEqual(image.tobytes(), specials.tobytes())


class LayoutTests(unittest.TestCase):
    def test_selection_precedence_and_season_override(self):
        config = example_config()
        styles = sp.layout_styles(config)
        self.assertEqual(sp.item_layout({"type": "movie"}, config, styles), ("example-main", False))
        config["layout_by_type"] = {"movie": "tk-movies", "tv": "tk-tv"}
        self.assertEqual(sp.item_layout({"type": "movie"}, config, styles), ("tk-movies", False))
        self.assertEqual(sp.item_layout({"type": "tv", "season": 1}, config, styles), ("tk-tv", True))
        self.assertEqual(sp.item_layout({"type": "movie", "layout": "tk-tv"}, config, styles), ("tk-tv", False))
        config["layout_by_library"] = {"Anime": "tk-tv"}
        self.assertEqual(sp.item_layout({"type": "movie", "library": "Anime"}, config, styles), ("tk-tv", False))
        self.assertEqual(sp.item_layout({"type": "movie", "library": "Other"}, config, styles), ("tk-movies", False))
        self.assertEqual(styles["tk-movies", False].uniform_logo_max_w, 1500)
        self.assertEqual((styles["tk-tv", False].uniform_logo_max_w, styles["tk-tv", False].uniform_logo_offset_y), (1700, 0.86))
        seasonal = styles["tk-tv", True]
        self.assertEqual((seasonal.uniform_logo_max_w, seasonal.uniform_logo_max_h, seasonal.uniform_logo_offset_y), (1500, 500, 0.83))
        self.assertEqual((seasonal.logo_preference, seasonal.custom_text, seasonal.position_y), ("any", "{season}", 0.95))

    def test_arbitrary_names_and_invalid_config(self):
        config = configured()
        self.assertIn(("custom", False), sp.layout_styles(config))
        for bad in ({"default_layout": "missing", "layouts": {"custom": {}}},
                    configured(layout_by_type={"tv": "missing"}),
                    with_templates(season={"unknown": 1}),
                    with_templates(season={"font_size": -1}),
                    configured(layouts={"custom": {"season_options": {}}})):
            with self.assertRaises(ValueError):
                sp.layout_styles(bad)
        styles = sp.layout_styles(config)
        with self.assertRaisesRegex(ValueError, "Undefined"):
            sp.item_layout({"type": "tv", "layout": "missing"}, config, styles)

    def test_episode_layout_needs_an_episode_template(self):
        episode = {"type": "tv", "season": 1, "episode": 2}
        config = configured()
        with self.assertRaisesRegex(ValueError, "episode template"):
            sp.item_layout(episode, config, sp.layout_styles(config))
        config = with_templates(base={"font_size": 90}, episode={"width": 320, "height": 180})
        styles = sp.layout_styles(config)
        self.assertEqual(sp.item_layout(episode, config, styles), ("custom", "episode"))
        self.assertEqual(sp.item_layout({"type": "tv", "season": 1}, config, styles), ("custom", True))
        self.assertEqual((styles["custom", "episode"].width, styles["custom", "episode"].font_size), (320, 90))
        self.assertIs(styles["custom", True], styles["custom", False])  # No season template: seasons look like the show
        with self.assertRaisesRegex(ValueError, "Undefined"):  # A template is only ever reached through its show layout
            sp.item_layout({"type": "tv", "layout": "custom-episode", **episode}, config, styles)

    def test_templates_extend_one_layout_of_their_own(self):
        two = with_templates(season={})
        two["layouts"]["other-season"] = {"extends": "custom", "role": "season"}
        for bad in (two,
                    configured(layouts={"custom": {}, "x": {"extends": "missing", "role": "season"}}),
                    configured(layouts={"custom": {}, "x": {"extends": "custom", "role": "poster"}}),
                    configured(layouts={"custom": {}, "x": {"role": "season"}}),
                    {**with_templates(season={}), "layouts": {**with_templates(season={})["layouts"], "y": {"extends": "custom-season", "role": "episode"}}},
                    {**with_templates(season={}), "layout_by_type": {"tv": "custom-season"}},
                    {**with_templates(season={}), "default_layout": "custom-season"}):
            with self.assertRaises(ValueError):
                sp.layout_styles(bad)
        styles = sp.layout_styles(with_templates(base={"font_size": 90, "position_y": 0.2}, season={"position_y": 0.9}))
        self.assertEqual((styles["custom", True].font_size, styles["custom", True].position_y), (90, 0.9))

    def test_retired_settings_still_load_draw_the_same_and_keep_their_signatures(self):
        # Layouts saved before these settings were retired hold them at their old "off" values (2026-11-18).
        saved = {"width": 200, "height": 300, "grain_amount": 0, "grain_seed": None, "border_enabled": False, "border_px": 0,
                 "border_color": "#FFFFFF", "poster_zoom": 1, "streaming_logo_max_w": 160, "badges": ["gradient_top", "streaming", "status"]}
        old, new = sp.make_style(saved), sp.make_style({"width": 200, "height": 300, "badges": ["gradient_top"]})
        self.assertEqual(old.badges, ("gradient_top",))
        self.assertEqual(old.old("grain_amount"), 0)
        self.assertEqual(new.old("grain_amount"), 0.0)
        background = Image.new("RGB", (200, 300), (90, 120, 200))
        self.assertEqual(sp.Renderer(old).render(background).tobytes(), sp.Renderer(new).render(background).tobytes())
        with tempfile.TemporaryDirectory() as directory:
            poster = Path(directory) / "poster.png"
            background.save(poster)
            item = {"type": "movie", "rating_key": "1", "poster": str(poster)}
            signature = lambda style: sp.render_signature(dict(item), style, {}, Path(directory), "server")
            # Recorded as saved (0, not 0.0), as every signature made before recorded them
            self.assertNotEqual(signature(old), signature(sp.make_style({**saved, "grain_amount": 0.0})))
            self.assertEqual(signature(old), signature(sp.make_style({**saved, "streaming_logo_max_w": 285})))
        self.assertEqual(sp.layout_styles({"layouts": {"custom": saved}})["custom", False], old)


class TitleCardTests(unittest.TestCase):
    def test_title_split_matches_titlecardmaker_bottom_style(self):
        self.assertEqual(sp.split_title("The One Where Rachel's Sister Babysits", 25, 2),
                         ["The One Where", "Rachel's Sister Babysits"])
        self.assertEqual(sp.split_title("Short", 25, 2), ["Short"])
        self.assertEqual(sp.split_title("One Two Three Four Five Six", 8, 1), ["One Two Three Four Five Six"])

    def test_logo_color_skips_transparent_white_and_black_and_picks_stroke(self):
        def logo(color):
            image = Image.new("RGBA", (40, 20), (0, 0, 0, 0))
            image.paste(Image.new("RGBA", (30, 10), color), (5, 5))
            return image
        self.assertEqual(sp.logo_colors(logo((255, 255, 255, 255))), (sp.CARD_DEFAULT_COLOR, "black"))
        self.assertEqual(sp.logo_colors(logo((200, 0, 0, 255)))[1], "black")
        color, stroke = sp.logo_colors(logo((0, 0, 200, 255)))
        self.assertEqual((color, stroke), ("#0000c8", "white"))

    def test_title_min_brightness_skips_dark_dominant_logo_colors(self):
        logo = Image.new("RGBA", (40, 20), (0, 0, 0, 0))
        logo.paste(Image.new("RGBA", (30, 8), (20, 30, 90, 255)), (5, 2))    # Large, dark navy
        logo.paste(Image.new("RGBA", (30, 4), (240, 160, 40, 255)), (5, 12))  # Smaller, bright orange
        self.assertEqual(sp.logo_colors(logo)[0], "#141e5a")
        self.assertEqual(sp.logo_colors(logo, 80), ("#f0a028", "black"))
        dark = Image.new("RGBA", (40, 20), (20, 30, 90, 255))
        self.assertEqual(sp.logo_colors(dark, 80), (sp.CARD_DEFAULT_COLOR, "black"))  # Nothing bright enough: the default
        self.assertEqual(sp.Style(title_min_brightness=80).title_min_brightness, 80)
        with self.assertRaises(ValueError):
            sp.Style(title_min_brightness=300)

    def test_text_shadow_darkens_around_the_text_only_and_is_off_by_default(self):
        still = Image.new("RGBA", (64, 36), (200, 200, 200, 255))
        item = {"season": 1, "episode": 3, "episode_title": "Welcome to the Playground"}
        def render(**changes):
            style = sp.Style(width=640, height=360, logo_mode="none", title_font_size=60, index_font_size=30, **changes)
            return np.asarray(sp.CardRenderer(style).render(still, None, False, item).convert("RGB")).astype(int)
        plain, soft = render(), render(shadow_strength=0.8, shadow_blur=10)
        self.assertEqual(plain.tobytes(), render(shadow_strength=0).tobytes())
        changed = np.argwhere((plain != soft).any(axis=2))
        self.assertGreater(len(changed), 1000)
        self.assertGreater(changed[:, 0].min(), 360 * 0.4)    # Only the lower-left, around the text
        self.assertLess(changed[:, 1].max(), 640 * 0.95)
        self.assertTrue((soft <= plain + 1).all())             # Only ever darkens (the text itself is drawn on top)
        self.assertLess(soft[330:350, 5:200].mean(), plain[330:350, 5:200].mean())
        self.assertGreater(len(np.unique(soft[300:360, 100:300, 0])), 20)  # Smooth falloff, not a hard box
        with self.assertRaises(ValueError):
            sp.Style(shadow_strength=2)

    def test_text_outline_width_and_opacity_are_settings(self):
        still = Image.new("RGBA", (64, 36), (200, 200, 200, 255))
        item = {"season": 1, "episode": 3, "episode_title": "Welcome to the Playground"}
        def render(**changes):
            style = sp.Style(width=640, height=360, logo_mode="none", title_font_size=60, index_font_size=30, **changes)
            return np.asarray(sp.CardRenderer(style).render(still, None, False, item).convert("RGB")).astype(int)
        default = render()
        self.assertEqual(default.tobytes(), render(stroke_opacity=1, title_stroke_width=3, index_stroke_width=6).tobytes())
        none, solid, ninety, wide = render(stroke_opacity=0), render(), render(stroke_opacity=0.9), render(stroke_opacity=0.9, title_stroke_width=14)
        self.assertGreaterEqual(none.min(), 190)                   # No outline: nothing darker than the picture
        self.assertLess(solid.min(), 10)                           # Solid black outline
        self.assertTrue(15 < ninety.min() < 40)                    # 90% black over 200 leaves ~20: the picture shows through
        self.assertGreater((wide < 100).sum(), (ninety < 100).sum() * 1.3)  # A wider outline covers more
        with self.assertRaises(ValueError):
            sp.Style(stroke_opacity=2)

    def test_card_renders_logo_title_and_index_text(self):
        style = sp.Style(width=320, height=180, uniform_logo_max_w=1155, uniform_logo_max_h=650,
                         text_transform="uppercase", title_font_size=60, index_font_size=30)
        still = Image.new("RGBA", (64, 36), "black")
        logo = Image.new("RGBA", (50, 20), (0, 0, 0, 0))
        logo.paste(Image.new("RGBA", (30, 10), (200, 0, 0, 255)), (10, 5))
        item = {"season": 1, "episode": 3, "episode_title": "Welcome to the Playground"}
        image = sp.CardRenderer(style).render(still, logo, False, item)
        self.assertEqual(image.size, (320, 180))
        # Logo is trimmed and anchored at the 50px (scaled) margin; text sits in the lower half.
        top = np.asarray(image.crop((0, 0, 320, 90)).convert("RGB")).sum(axis=2)
        bottom = np.asarray(image.crop((0, 90, 320, 180)).convert("RGB")).sum(axis=2)
        self.assertGreater(top.max(), 0)
        self.assertGreater(bottom.max(), 0)
        self.assertEqual(int(np.asarray(image.convert("RGB"))[4, 4].sum()), 0)
        plain = sp.CardRenderer(style).render(still, None, False, {**item, "episode_title": ""})
        self.assertNotEqual(image.tobytes(), plain.tobytes())

    def test_card_logo_position_shadow_and_text_placement_are_settings(self):
        still = Image.new("RGBA", (64, 36), (200, 200, 200, 255))
        logo = Image.new("RGBA", (100, 40), (255, 0, 0, 255))
        item = {"season": 1, "episode": 3, "episode_title": "Welcome to the Playground"}
        def render(logo=logo, **changes):
            style = sp.Style(width=640, height=360, uniform_logo_max_w=1000, uniform_logo_max_h=300, title_font_size=60, index_font_size=30,
                             title_color="#FFFFFF", index_color="#FFFFFF", stroke_opacity=0, **changes)
            return np.asarray(sp.CardRenderer(style).render(still, logo, False, item).convert("RGB")).astype(int)
        def box(pixels, wanted):
            found = np.argwhere(wanted(pixels))
            return found[:, 1].min(), found[:, 0].min(), found[:, 1].max(), found[:, 0].max()  # left, top, right, bottom
        red, white = (lambda p: (p[..., 0] > 200) & (p[..., 1] < 50)), (lambda p: (p > 240).all(axis=2))
        self.assertEqual(box(render(), red)[:2], (10, 10))                                  # Against the top left margin, as the card always had
        self.assertEqual(box(render(card_logo_offset_x=1, card_logo_offset_y=1, card_logo_h_align="right", card_logo_v_align="bottom"), red)[2:], (629, 349))
        centered = box(render(card_logo_offset_x=0.5, card_logo_h_align="center"), red)
        self.assertLess(abs((centered[0] + centered[2]) / 2 - 320), 2)
        padded = Image.new("RGBA", (200, 100), (0, 0, 0, 0))
        padded.paste(logo, (50, 30))
        self.assertEqual(box(render(padded), red)[:2], (10, 10))                            # Trimmed (the default)...
        self.assertGreater(box(render(padded, card_logo_trim=False), red)[0], 10)           # ...or kept with its padding
        middle = {"card_logo_offset_y": 0.5}                                                # The logo's rows are 150 to 209
        plain, shadowed = render(**middle), render(card_logo_shadow_enabled=True, card_logo_shadow_opacity=80, card_logo_shadow_angle=-90,
                                                   card_logo_shadow_distance=20, **middle)
        self.assertEqual(plain.tobytes(), render(card_logo_shadow_enabled=False, card_logo_shadow_size=99, **middle).tobytes())
        change = np.abs(shadowed - plain).sum(axis=2)
        self.assertGreater(change[130:150, 20:200].sum(), change[210:230, 20:200].sum() * 1.3)  # The light is below, so the shadow falls above
        self.assertEqual(shadowed[180, 30].tolist(), plain[180, 30].tolist())               # The logo itself is drawn on top
        self.assertGreaterEqual(box(render(logo=None, title_x=400, index_x=300), white)[0], 60)
        self.assertGreater(np.ptp(np.argwhere(white(render(logo=None, title_letter_spacing=20)))[:, 1]),
                           np.ptp(np.argwhere(white(render(logo=None)))[:, 1]))             # Letter spacing widens the title
        self.assertLess(box(render(logo=None, title_bottom=300), white)[1], box(render(logo=None), white)[1] - 20)  # Raised off the bottom
        tinted = render(logo=None, shadow_strength=1, shadow_blur=10, shadow_color="#FF0000")
        self.assertGreater((tinted[..., 0] - tinted[..., 1]).max(), 30)
        for bad in ({"card_logo_h_align": "middle"}, {"card_logo_offset_x": 2}, {"title_stroke_color": "red"}, {"shadow_color": "auto"}, {"card_logo_trim": 1}):
            with self.assertRaises(ValueError):
                sp.Style(**bad)

    def test_badge_gradients_are_generated_smooth_and_follow_settings(self):
        background = Image.new("RGBA", (40, 60), (200, 200, 200, 255))
        def render(**changes):
            style = sp.Style(width=400, height=600, logo_mode="none", badges=("gradient_top",), **changes)
            return np.asarray(sp.Renderer(style).render(background, item={}).convert("RGB")).astype(int)
        pixels = render()
        self.assertEqual(pixels.tobytes(), render().tobytes())
        self.assertLess(pixels[0].mean(), 200 * 0.45)          # strong at the top edge (default 0.67 strength)
        self.assertGreater(pixels[-1].mean(), 195)              # the bottom is left alone
        self.assertGreater(pixels[300].mean(), 195)             # untouched in the middle
        self.assertGreater(len(np.unique(pixels[:150, 200, 0])), 40)  # a smooth ramp, not a few steps
        weaker = render(badge_gradient_strength=0.2)
        self.assertGreater(weaker[0].mean(), pixels[0].mean() + 50)
        shorter = render(badge_gradient_height=0.1)
        self.assertGreater(shorter[100].mean(), pixels[100].mean())
        with self.assertRaises(ValueError):
            sp.Style(badge_gradient_strength=2)

    def test_radial_gradient_darkens_the_left_without_banding_and_is_repeatable(self):
        style = sp.Style(width=640, height=360, card_gradient="RADIAL", logo_mode="none")
        self.assertEqual(style.card_gradient, "radial")
        still = Image.new("RGBA", (64, 36), (200, 200, 200, 255))
        renderer = sp.CardRenderer(style)
        first, second = (renderer.render(still, None, False, {}) for _ in range(2))
        self.assertEqual(first.tobytes(), second.tobytes())
        pixels = np.asarray(first.convert("RGB")).astype(int)
        self.assertLess(pixels[180, :20].mean(), 10)           # solid black at the far left
        self.assertGreater(pixels[180, 300:500].mean(), 190)    # photo untouched near the centre
        self.assertGreater(len(np.unique(pixels[180, :, 0])), 40)  # a fade, with dither, not a few flat steps
        # The corner term touches the right-hand corners, but hardly the middle of the right edge.
        flat = np.asarray(sp.CardRenderer(sp.Style(width=640, height=360, card_gradient="radial", logo_mode="none",
                                                   gradient_corner_strength=0)).render(still, None, False, {}).convert("RGB")).astype(int)
        corner_loss = 1 - pixels[2, 637].mean() / flat[2, 637].mean()
        edge_loss = 1 - pixels[180, 637].mean() / flat[180, 637].mean()
        self.assertGreater(corner_loss, 0.2)
        self.assertLess(edge_loss, 0.08)
        with self.assertRaises(ValueError):
            sp.Style(card_gradient="x.png")
        with self.assertRaises(ValueError):
            sp.Style(gradient_strength=2)


class Response:
    def __init__(self, data):
        self.data = data
    def __enter__(self):
        return self
    def __exit__(self, *args):
        pass
    def json(self):
        return self.data


class FixtureHTTP(sp.HTTP):
    def __init__(self, directory):
        super().__init__(directory / "cache")
        self.calls = []
        self.replies = {}
        self.images = {}
        self.label_data = {}
    def json(self, url, **kwargs):
        self.calls.append(("GET", url, kwargs))
        reply = self.replies[url]
        if isinstance(reply, Exception):
            raise reply
        return reply
    def get(self, url, **kwargs):
        self.calls.append(("GET", url, kwargs))
        if url in self.label_data:
            entry = self.label_data[url]
            root = ET.Element("MediaContainer")
            element = ET.SubElement(root, "Video" if entry["type"] == "movie" else "Directory",
                                    {"ratingKey": entry["rating_key"], "type": entry["type"]})
            for label in entry["labels"]:
                ET.SubElement(element, "Label", {"tag": label})
            return ET.tostring(root)
        return self.replies[url]
    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        if method == "PUT" and url in self.label_data:
            self.label_data[url]["labels"] = [value for key, value in kwargs["params"].items() if key.startswith("label[")]
        return Response({"data": {"token": "fixture-token"}})
    def image(self, source, base, headers=None):
        if source in self.images:
            return self.images[source].copy()
        return super().image(source, base, headers)


class ArtworkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name)
        # Bundled resources/ resolve beside the engine; these tests supply their own (or none) in the temporary folder.
        engine = patch.object(common, "ENGINE_DIR", self.base)
        engine.start()
        self.addCleanup(engine.stop)
        self.http = FixtureHTTP(self.base)
        keys = patch.dict(os.environ, {"TMDB_API_KEY": "fixture-key", "TVDB_API_KEY": "fixture-tvdb", "FANART_API_KEY": "fixture-fanart"})
        keys.start()
        self.addCleanup(keys.stop)
        self.config = configured(plex={"url": "http://plex.invalid:32400", "token": "fixture-plex", "libraries": ["Movies"], "completion_label": ""})
        self.artwork = sp.Artwork(self.http, self.config, self.base)
        self.http.replies[self.artwork.plex.url + "/"] = b'<MediaContainer machineIdentifier="fixture-server"/>'
        self.poster_url = "https://art.invalid/textless.jpg"
        self.logo_url = "https://art.invalid/logo.png"
        self.http.images[self.poster_url] = Image.new("RGBA", (20, 30), "red")
        self.http.images[self.logo_url] = Image.new("RGBA", (20, 5), "white")

    def tearDown(self):
        self.temp.cleanup()

    def folder_job(self, upload=False, logo=False):
        self.config["plex"].update(libraries=[], upload=upload, upload_logo=logo)
        self.config["layouts"]["custom"] = {"width": 200, "height": 300}
        self.config["items"] = [{"type": "movie", "tmdb_id": 603, "rating_key": "9", "output": "render.png"}]
        self.http.replies[common.TMDB + "/movie/603"] = {"title": "The Matrix", "release_date": "1999-03-31", "images": {
            "posters": [{"file_path": "/poster.jpg", "iso_639_1": None}],
            "logos": [{"file_path": "/logo.png", "iso_639_1": "en"}]}}
        self.http.images[sp.IMAGE_BASE + "/poster.jpg"] = self.http.images[self.poster_url]
        self.http.images[sp.IMAGE_BASE + "/logo.png"] = self.http.images[self.logo_url]
        self.http.images["https://image.tmdb.org/t/p/w300/logo.png"] = self.http.images[self.logo_url]
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        return path

    def run_folder_job(self, path, **kwargs):
        output = io.StringIO()
        with patch.object(sp, "HTTP", return_value=self.http), redirect_stdout(output), redirect_stderr(output):
            result = sp.run(path, **kwargs)
        return result, output.getvalue()

    def test_outputs_carry_the_overlay_marker_imagemaid_looks_for_unless_disabled(self):
        def marked(path):
            # The check ImageMaid's --overlays-only applies to every candidate file.
            with Image.open(path) as image:
                tags = image.getexif()
                return tags.get(0x04BC) == "overlay" and tags.get(0x0131) == "tk.box"
        path = self.folder_job()
        config = json.loads(path.read_text(encoding="utf-8"))
        config["items"].append({**config["items"][0], "output": "render.jpg"})
        path.write_text(json.dumps(config), encoding="utf-8")
        self.assertEqual(self.run_folder_job(path)[0], 0)
        outputs = {item.suffix: item for item in (self.base / "assets").rglob("render.*")}
        self.assertEqual(set(outputs), {".png", ".jpg"})
        self.assertTrue(all(marked(output) for output in outputs.values()))
        # Turning it off changes the output, so --changed-only rebuilds instead of skipping.
        config["overlay_marker"] = False
        path.write_text(json.dumps(config), encoding="utf-8")
        result, text = self.run_folder_job(path, changed_only=True)
        self.assertEqual(result, 0, text)
        self.assertNotIn("UNCHANGED", text)
        self.assertFalse(any(marked(output) for output in outputs.values()))
        config["overlay_marker"] = "yes"
        path.write_text(json.dumps(config), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "overlay_marker"):
            self.run_folder_job(path)

    def test_folder_inputs_are_saved_reused_and_replaced_without_config_edits(self):
        path = self.folder_job()
        self.assertEqual(self.run_folder_job(path)[0], 0)
        folder = self.base / "assets/movies/The Matrix (1999) {tmdb-603}"
        self.assertTrue((folder / "poster.png").is_file())
        self.assertTrue((folder / "logo.png").is_file())
        poster_bytes = (folder / "poster.png").read_bytes()
        self.http.calls.clear()
        self.http.replies.clear()
        self.assertEqual(self.run_folder_job(path)[0], 0)
        self.assertEqual(self.http.calls, [])
        self.assertEqual((folder / "poster.png").read_bytes(), poster_bytes)
        Image.new("RGBA", (20, 30), "blue").save(folder / "poster.png")
        Image.new("RGBA", (20, 5), "lime").save(folder / "logo.png")
        replacement = (folder / "poster.png").read_bytes()
        self.assertEqual(self.run_folder_job(path)[0], 0)
        self.assertEqual(self.http.calls, [])
        self.assertEqual((folder / "poster.png").read_bytes(), replacement)
        with Image.open(folder / "render.png") as image:
            self.assertEqual(image.getpixel((10, 10)), (0, 0, 255))
            self.assertEqual(image.getpixel((100, 150)), (0, 255, 0))

    def test_changed_only_skips_upload_and_detects_artwork_and_layout_changes(self):
        path = self.folder_job(upload=True)
        self.assertEqual(self.run_folder_job(path)[0], 0)
        self.http.calls.clear()
        result, text = self.run_folder_job(path, changed_only=True)
        self.assertEqual(result, 0)
        self.assertIn("UNCHANGED", text)
        self.assertEqual(self.http.calls, [])
        folder = self.base / "assets/movies/The Matrix (1999) {tmdb-603}"
        Image.new("RGBA", (20, 30), "blue").save(folder / "poster.png")
        self.assertEqual(self.run_folder_job(path, changed_only=True)[0], 0)
        self.assertEqual([c[0] for c in self.http.calls], ["POST"])
        self.http.calls.clear()
        self.assertIn("UNCHANGED", self.run_folder_job(path, changed_only=True)[1])
        self.config["layouts"]["custom"]["poster_shift_y"] = 0.05
        path.write_text(json.dumps(self.config), encoding="utf-8")
        self.assertIn("LAYOUT", self.run_folder_job(path, changed_only=True)[1])
        self.assertEqual([c[0] for c in self.http.calls], ["POST"])

    def test_changed_only_retries_failed_upload(self):
        path = self.folder_job(upload=True)
        self.assertEqual(self.run_folder_job(path)[0], 0)
        folder = self.base / "assets/movies/The Matrix (1999) {tmdb-603}"
        Image.new("RGBA", (20, 30), "blue").save(folder / "poster.png")
        with patch.object(self.http, "request", side_effect=RuntimeError("upload unavailable")):
            self.assertEqual(self.run_folder_job(path, changed_only=True)[0], 1)
        self.http.calls.clear()
        result, text = self.run_folder_job(path, changed_only=True)
        self.assertEqual(result, 0)
        self.assertIn("LAYOUT", text)
        self.assertEqual([c[0] for c in self.http.calls], ["POST"])

    def test_missing_folder_logo_is_downloaded_without_replacing_poster(self):
        path = self.folder_job()
        self.assertEqual(self.run_folder_job(path)[0], 0)
        folder = self.base / "assets/movies/The Matrix (1999) {tmdb-603}"
        Image.new("RGBA", (20, 30), "blue").save(folder / "poster.png")
        poster_bytes = (folder / "poster.png").read_bytes()
        (folder / "logo.png").unlink()
        self.http.calls.clear()
        self.assertEqual(self.run_folder_job(path, changed_only=True)[0], 0)
        self.assertTrue(self.http.calls)
        self.assertEqual((folder / "poster.png").read_bytes(), poster_bytes)
        self.assertTrue((folder / "logo.png").is_file())

    def test_initially_missing_logo_recovers_with_existing_textless_poster(self):
        path = self.folder_job()
        data = self.http.replies[common.TMDB + "/movie/603"]
        logos = data["images"].pop("logos")
        self.http.replies[sp.FANART + "/movies/603"] = {}
        self.assertIn("STOCK", self.run_folder_job(path)[1])
        folder = self.base / "assets/movies/The Matrix (1999) {tmdb-603}"
        poster_bytes = (folder / "poster.png").read_bytes()
        self.assertNotIn("stock_poster", sp.ArtworkFiles.metadata(folder))
        self.assertIn("UNCHANGED", self.run_folder_job(path, changed_only=True)[1])  # Still no logo: not rebuilt every run
        data["images"]["logos"] = logos
        self.assertIn("LAYOUT", self.run_folder_job(path, changed_only=True)[1])
        self.assertEqual((folder / "poster.png").read_bytes(), poster_bytes)

    def test_backdrop_is_cropped_into_the_poster_when_no_poster_fits_the_filter(self):
        data = {"title": "Matrix", "images": {
            "posters": [{"file_path": "/original.jpg", "iso_639_1": "en"}],
            "backdrops": [{"file_path": "/small.jpg", "iso_639_1": None, "width": 800},
                          {"file_path": "/wide.jpg", "iso_639_1": None, "width": 1920},
                          {"file_path": "/titled.jpg", "iso_639_1": "en", "width": 3840}],
            "logos": [{"file_path": "/logo.png", "iso_639_1": "en"}]}}
        self.http.replies[common.TMDB + "/movie/603"] = data
        self.http.replies[sp.FANART + "/movies/603"] = {}
        self.http.images[sp.IMAGE_BASE + "/original.jpg"] = Image.new("RGBA", (20, 30), "blue")
        self.http.images[sp.IMAGE_BASE + "/wide.jpg"] = Image.new("RGBA", (60, 40), "green")
        self.http.images[sp.IMAGE_BASE + "/logo.png"] = self.http.images[self.logo_url]
        self.http.images["https://image.tmdb.org/t/p/w300/logo.png"] = self.http.images[self.logo_url]
        textless = sp.Style(poster_filter="textless")
        background, logo, stock = self.artwork.select({"type": "movie", "tmdb_id": 603}, textless)
        self.assertEqual((background.size, stock), ((60, 40), False))  # The widest textless backdrop, not the titled 3840px one
        self.assertIsNotNone(logo)
        # A layout that wants posters with text keeps its poster; so does a title with no logo, which is stock anyway.
        background, _, stock = self.artwork.select({"type": "movie", "tmdb_id": 603}, sp.Style(poster_filter="text"))
        self.assertEqual((background.size, stock), ((20, 30), False))
        del data["images"]["logos"]
        background, logo, stock = self.artwork.select({"type": "movie", "tmdb_id": 603}, textless)
        self.assertEqual((background.size, logo, stock), ((20, 30), None, True))

    def test_saved_stock_poster_is_replaced_once_a_poster_that_fits_turns_up(self):
        path = self.folder_job()
        self.config["layouts"]["custom"]["poster_filter"] = "textless"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        data = self.http.replies[common.TMDB + "/movie/603"]
        data["images"]["posters"] = [{"file_path": "/poster.jpg", "iso_639_1": "en"}]
        self.http.replies[sp.FANART + "/movies/603"] = {}
        self.http.images[sp.IMAGE_BASE + "/wide.jpg"] = Image.new("RGBA", (60, 40), "green")
        self.assertIn("STOCK", self.run_folder_job(path)[1])
        folder = self.base / "assets/movies/The Matrix (1999) {tmdb-603}"
        self.assertIn("stock_poster", sp.ArtworkFiles.metadata(folder))
        self.assertIn("UNCHANGED", self.run_folder_job(path, changed_only=True)[1])  # Still nothing better: not rebuilt every run
        data["images"]["backdrops"] = [{"file_path": "/wide.jpg", "iso_639_1": None, "width": 1920}]
        self.assertIn("LAYOUT", self.run_folder_job(path, changed_only=True)[1])
        self.assertNotIn("stock_poster", sp.ArtworkFiles.metadata(folder))
        with Image.open(folder / "poster.png") as poster:
            self.assertEqual(poster.size, (60, 40))
        self.assertIn("UNCHANGED", self.run_folder_job(path, changed_only=True)[1])

    def test_plex_pagination_and_guids(self):
        self.http.replies[self.artwork.plex.url + "/library/sections"] = b'<MediaContainer><Directory key="1" title="Movies" type="movie"/></MediaContainer>'
        pages = [b'<MediaContainer totalSize="2"><Video ratingKey="9" type="movie" title="A"><Guid id="tmdb://603"/></Video></MediaContainer>',
                 b'<MediaContainer totalSize="2"><Video ratingKey="10" type="movie" title="B" guid="com.plexapp.agents.imdb://tt1234?lang=en"/></MediaContainer>']
        original_get = self.http.get
        def get(url, **kwargs):
            if url.endswith("/all"):
                self.assertEqual(kwargs["params"]["X-Plex-Container-Start"], 2 - len(pages))
                return pages.pop(0)
            return original_get(url, **kwargs)
        with patch.object(self.http, "get", side_effect=get):
            items = self.artwork.plex.scan()
        self.assertEqual([item["rating_key"] for item in items], ["9", "10"])
        self.assertEqual(items[0]["tmdb_id"], 603)
        self.assertEqual(items[1]["imdb_id"], "tt1234")

    def test_typed_movie_title_lookup_ignores_missing_tv_library(self):
        self.config["plex"]["libraries"] = ["Movies", "TV Shows"]
        self.config["layouts"]["custom"] = {"width": 200, "height": 300}
        self.config["overrides"] = {"9": {"poster": self.poster_url, "logo": self.logo_url}}
        url = self.artwork.plex.url
        self.http.replies[url + "/library/sections"] = b'<MediaContainer><Directory key="1" title="Movies" type="movie"/><Directory key="2" title="Television" type="show"/></MediaContainer>'
        self.http.replies[url + "/library/sections/1/all"] = b'<MediaContainer totalSize="1"><Video type="movie" ratingKey="9" title="The Matrix" year="1999"/></MediaContainer>'
        self.assertEqual([item["rating_key"] for item in self.artwork.plex.scan(media_type="movie")], ["9"])
        self.assertFalse(any("/sections/2/all" in call[1] for call in self.http.calls))
        with self.assertRaisesRegex(ValueError, "TV Shows.*Available libraries.*Television"):
            self.artwork.plex.scan()

    def test_typed_scans_skip_existing_other_type_and_report_missing_matching_library(self):
        self.config["plex"]["libraries"] = ["Movies", "Television", "Obsolete"]
        url = self.artwork.plex.url
        self.http.replies[url + "/library/sections"] = b'<MediaContainer><Directory key="1" title="Movies" type="movie"/><Directory key="2" title="Television" type="show"/></MediaContainer>'
        self.http.replies[url + "/library/sections/2/all"] = b'<MediaContainer totalSize="1"><Directory type="show" ratingKey="10" title="Show"/></MediaContainer>'
        self.assertEqual([item["rating_key"] for item in self.artwork.plex.scan(media_type="show")], ["10"])
        self.assertFalse(any("/sections/1/all" in call[1] for call in self.http.calls))
        self.config["plex"]["libraries"] = ["Movies", "TV Shows"]
        with self.assertRaisesRegex(ValueError, "No configured show.*Television"):
            self.artwork.plex.scan(media_type="show")

    def test_tmdb_find_and_fanart_auto_selection(self):
        self.http.replies[common.TMDB + "/find/81189"] = {"tv_results": [{"id": 1396}]}
        self.http.replies[common.TMDB + "/tv/1396"] = {"name": "Breaking Bad", "external_ids": {"tvdb_id": 81189}, "images": {}}
        self.http.replies[sp.FANART + "/tv/81189"] = {"tvposter": [{"url": self.poster_url, "lang": "00"}],
                                                     "hdtvlogo": [{"url": self.logo_url, "lang": "en"}]}
        background, logo, stock = self.artwork.select({"type": "tv", "tvdb_id": 81189})
        self.assertFalse(stock)
        self.assertEqual(background.getpixel((0, 0)), (255, 0, 0, 255))
        self.assertEqual(logo.getpixel((0, 0)), (255, 255, 255, 255))
        self.assertFalse(any("thetvdb" in call[1] for call in self.http.calls))

    def test_tvdb_movie_types_and_explicit_text_flag(self):
        self.http.replies[common.TVDB + "/search/remoteid/tt0133093"] = {"data": [{"movie": {"id": 123}}]}
        self.http.replies[common.TVDB + "/movies/123/extended"] = {"data": {"name": "The Matrix", "artworks": [
            {"type": 14, "image": self.poster_url, "language": "eng", "includesText": False},
            {"type": 16, "image": self.logo_url, "language": "eng"}]}}
        self.http.replies[common.TVDB + "/artwork/types"] = {"data": [{"id": 14, "name": "Movie - Poster"}, {"id": 16, "name": "Movie - ClearLogo"}]}
        posters, logos = self.artwork.tvdb_art({"type": "movie", "imdb_id": "tt0133093"})
        self.assertFalse(posters[0]["has_text"])
        self.assertEqual(logos[0]["url"], self.logo_url)
        login = [c for c in self.http.calls if c[0] == "POST"]
        self.assertEqual(len(login), 1)
        self.assertEqual(login[0][2]["json"], {"apikey": "fixture-tvdb"})

    def test_both_manual_overrides_bypass_apis(self):
        background, logo, stock = self.artwork.select({"poster": self.poster_url, "logo": self.logo_url})
        self.assertFalse(stock)
        self.assertEqual(self.http.calls, [])

    def test_manual_poster_with_disabled_logo_bypasses_apis(self):
        _, logo, stock = self.artwork.select({"poster": self.poster_url}, sp.Style(logo_mode="none"))
        self.assertIsNone(logo)
        self.assertFalse(stock)
        self.assertEqual(self.http.calls, [])

    def test_single_override_keeps_automatic_other_asset(self):
        self.http.replies[common.TMDB + "/movie/603"] = {"title": "Matrix", "images": {}}
        self.http.replies[sp.FANART + "/movies/603"] = {"hdmovielogo": [{"url": self.logo_url, "lang": "en"}]}
        _, logo, stock = self.artwork.select({"type": "movie", "tmdb_id": 603, "poster": self.poster_url})
        self.assertFalse(stock)
        self.assertIsNotNone(logo)

    def test_missing_logo_stock_and_skip(self):
        self.http.replies[common.TMDB + "/movie/603"] = {"title": "Matrix", "images": {"posters": [
            {"file_path": "/original.jpg", "iso_639_1": "en"},
            {"file_path": "/textless.jpg", "iso_639_1": None}]}}
        self.http.replies[sp.FANART + "/movies/603"] = {}
        self.http.images[sp.IMAGE_BASE + "/original.jpg"] = Image.new("RGBA", (20, 30), "blue")
        background, logo, stock = self.artwork.select({"type": "movie", "tmdb_id": 603})
        self.assertTrue(stock)
        self.assertIsNone(logo)
        self.assertEqual(background.getpixel((0, 0)), (0, 0, 255, 255))
        self.config["missing_art"] = "skip"
        self.assertEqual(self.artwork.select({"type": "movie", "tmdb_id": 603}), (None, None, True))

    def test_tmdb_failure_still_allows_tvdb_art(self):
        item = {"type": "tv", "tvdb_id": 42}
        self.http.replies[common.TMDB + "/find/42"] = RuntimeError("fixture outage")
        self.http.replies[common.TVDB + "/series/42/extended"] = {"data": {"artworks": [
            {"type": 2, "image": self.poster_url, "includesText": False},
            {"type": 23, "image": self.logo_url, "language": "eng"}]}}
        self.http.replies[common.TVDB + "/artwork/types"] = {"data": [{"id": 2, "name": "Series - Poster"}, {"id": 23, "name": "Series - ClearLogo"}]}
        self.http.replies[sp.FANART + "/tv/42"] = {}
        with redirect_stderr(io.StringIO()):
            _, logo, stock = self.artwork.select(item)
        self.assertFalse(stock)
        self.assertIsNotNone(logo)

    def test_upload_uses_expected_path_headers_and_binary(self):
        self.artwork.plex.upload({"rating_key": 9}, b"jpeg-bytes", "image/jpeg")
        method, url, kwargs = self.http.calls[-1]
        self.assertEqual((method, url), ("POST", self.artwork.plex.url + "/library/metadata/9/posters"))
        self.assertEqual(kwargs["headers"]["Content-Type"], "image/jpeg")
        self.assertEqual(kwargs["data"], b"jpeg-bytes")

    def test_server_completion_labels_preserve_other_labels_and_switch_stock(self):
        self.artwork.plex.settings.pop("completion_label")  # Test the default name.
        item = {"type": "movie", "rating_key": "9"}
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.label_data[url] = {"type": "movie", "rating_key": "9", "labels": ["4K", "Kids & Family"]}
        self.assertEqual(self.artwork.plex.mark_uploaded(item), "tk.box")
        self.assertEqual(self.http.label_data[url]["labels"], ["4K", "Kids & Family", "tk.box"])
        put = next(call for call in self.http.calls if call[0] == "PUT")
        self.assertEqual(put[2]["params"], {"type": 1, "label.locked": 1, "label[0].tag.tag": "4K",
                                          "label[1].tag.tag": "Kids & Family", "label[2].tag.tag": "tk.box"})
        self.http.calls.clear()
        self.artwork.plex.mark_uploaded(item)
        self.assertEqual([call[0] for call in self.http.calls], ["GET"])
        self.assertEqual(self.artwork.plex.mark_uploaded(item, stock=True), "tk.box: Stock")
        self.assertEqual(self.http.label_data[url]["labels"], ["4K", "Kids & Family", "tk.box: Stock"])
        self.artwork.plex.mark_uploaded(item)
        self.assertEqual(self.http.label_data[url]["labels"], ["4K", "Kids & Family", "tk.box"])

    def test_shows_and_seasons_label_their_own_rating_keys(self):
        self.artwork.plex.settings["completion_label"] = "My Posters"
        for item, kind, type_id in (({"type": "tv", "rating_key": "10"}, "show", 2),
                                    ({"type": "tv", "rating_key": "11", "parent_rating_key": "10", "season": 1}, "season", 3)):
            url = self.artwork.plex.url + f"/library/metadata/{item['rating_key']}"
            self.http.label_data[url] = {"type": kind, "rating_key": item["rating_key"], "labels": []}
            self.http.calls.clear()
            self.assertEqual(self.artwork.plex.mark_uploaded(item), "My Posters")
            self.assertEqual({call[1] for call in self.http.calls}, {url})
            self.assertEqual(next(call for call in self.http.calls if call[0] == "PUT")[2]["params"]["type"], type_id)

    def test_label_read_failure_never_replaces_existing_labels(self):
        self.artwork.plex.settings["completion_label"] = "tk.box"
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.replies[url] = b'<MediaContainer><Video ratingKey="8" type="movie"/></MediaContainer>'
        with self.assertRaisesRegex(ValueError, "requested movie 9"):
            self.artwork.plex.mark_uploaded({"type": "movie", "rating_key": "9"})
        self.assertEqual([call[0] for call in self.http.calls], ["GET"])

    def test_label_added_only_after_successful_upload_and_verified_before_cache(self):
        path = self.folder_job(upload=True)
        self.config["plex"]["completion_label"] = "tk.box"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.label_data[url] = {"type": "movie", "rating_key": "9", "labels": ["Keep"]}
        self.assertEqual(self.run_folder_job(path)[0], 0)
        server_calls = [call[0] for call in self.http.calls if call[1].startswith(self.artwork.plex.url)]
        self.assertEqual(server_calls, ["GET", "POST", "GET", "PUT", "GET"])  # The server's ID (once, then remembered), then upload and label
        self.http.calls.clear()
        self.assertIn("UNCHANGED", self.run_folder_job(path, changed_only=True)[1])
        self.assertEqual(self.http.calls, [])
        # Even a forced resend with the same inputs must retry after a failed upload.
        with patch.object(self.http, "request", side_effect=RuntimeError("upload failed")):
            self.assertEqual(self.run_folder_job(path)[0], 1)
        self.assertFalse(any(call[0] == "GET" for call in self.http.calls))
        self.http.calls.clear()
        self.assertIn("LAYOUT", self.run_folder_job(path, changed_only=True)[1])
        self.assertEqual([call[0] for call in self.http.calls], ["POST", "GET"])

    def test_upload_also_sends_and_selects_the_logo(self):
        path = self.folder_job(upload=True, logo=True)
        listing, select = (self.artwork.plex.url + "/library/metadata/9/" + name for name in ("clearLogos", "clearLogo"))
        self.http.replies[listing] = b"<MediaContainer/>"
        self.assertEqual(self.run_folder_job(path)[0], 0)
        posts = [call for call in self.http.calls if call[:2] == ("POST", listing)]
        self.assertEqual(len(posts), 1)
        key = "upload://clearLogos/" + sp.hashlib.sha1(posts[0][2]["data"]).hexdigest()
        self.http.replies[listing] = f'<MediaContainer><Photo ratingKey="{key}"/></MediaContainer>'.encode()
        self.http.calls.clear()
        self.assertEqual(self.run_folder_job(path)[0], 0)  # Plex already has it: selected, not uploaded again
        self.assertFalse(any(call[:2] == ("POST", listing) for call in self.http.calls))
        self.assertEqual([call[2]["params"] for call in self.http.calls if call[:2] == ("PUT", select)], [{"url": key}])

    def test_unconfirmed_label_errors_and_retries_instead_of_marking_complete(self):
        path = self.folder_job(upload=True)
        self.config["plex"]["completion_label"] = "tk.box"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.label_data[url] = {"type": "movie", "rating_key": "9", "labels": ["Keep"]}
        original_request = self.http.request
        def silent_put(method, request_url, **kwargs):
            if method == "PUT":
                return Response({})  # Success response but the server ignored the edit.
            return original_request(method, request_url, **kwargs)
        with patch.object(self.http, "request", side_effect=silent_put):
            result, output = self.run_folder_job(path)
        self.assertEqual(result, 1)
        self.assertIn("did not confirm", output)
        self.assertFalse((self.http.cache / "renders").exists())
        result, output = self.run_folder_job(path, changed_only=True)
        self.assertEqual(result, 0)
        self.assertIn("Plex: tk.box", output)
        self.assertEqual(self.http.label_data[url]["labels"], ["Keep", "tk.box"])

    def test_local_only_run_does_not_add_server_labels(self):
        path = self.folder_job(upload=False)
        self.config["plex"]["completion_label"] = "tk.box"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        self.assertEqual(self.run_folder_job(path)[0], 0)
        self.assertFalse(any(call[1].startswith(self.artwork.plex.url) for call in self.http.calls))

    def test_added_sends_what_plex_lacks_and_skips_what_it_has(self):
        path = self.folder_job(upload=True)
        self.config["plex"]["completion_label"] = "tk.box"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.label_data[url] = {"type": "movie", "rating_key": "9", "labels": []}
        posts = lambda: [call[1] for call in self.http.calls if call[0] == "POST"]
        with patch.object(self.http, "request", side_effect=RuntimeError("upload failed")):
            self.assertEqual(self.run_folder_job(path, rating_key=9, added=True)[0], 1)  # Rendered, never sent
        self.http.calls.clear()
        result, output = self.run_folder_job(path, rating_key=9, added=True)
        self.assertEqual(result, 0)
        self.assertIn("LAYOUT", output)  # The file was there, but Plex had nothing: built again and sent
        self.assertEqual((posts(), self.http.label_data[url]["labels"]), ([url + "/posters"], ["tk.box"]))
        self.http.calls.clear()
        self.assertIn("EXISTS", self.run_folder_job(path, rating_key=9, added=True)[1])  # Plex has it: nothing to do
        self.assertEqual(posts(), [])
        self.http.label_data[url]["labels"] = []  # The same file for a title Plex knows afresh
        self.http.calls.clear()
        result, output = self.run_folder_job(path, rating_key=9, added=True)
        self.assertIn("RELOAD", output)  # Sent as it is, not rendered again
        self.assertEqual((posts(), self.http.label_data[url]["labels"]), ([url + "/posters"], ["tk.box"]))

    def test_added_key_of_a_season_or_episode_becomes_its_show_and_numbers(self):
        base = self.artwork.plex.url + "/library/metadata/"
        self.http.replies[base + "9"] = b'<MediaContainer><Video ratingKey="9" type="movie"/></MediaContainer>'
        self.http.replies[base + "21"] = b'<MediaContainer><Directory ratingKey="21" type="season" parentRatingKey="20" index="2"/></MediaContainer>'
        self.http.replies[base + "22"] = (b'<MediaContainer><Video ratingKey="22" type="episode" parentRatingKey="21" '
                                          b'grandparentRatingKey="20" parentIndex="2" index="5"/></MediaContainer>')
        plex = self.artwork.plex
        self.assertEqual([plex.added_target(key) for key in (9, 21, 22)], [(9, None, None), (20, 2, None), (20, 2, 5)])

    def test_force_one_plex_id_bypasses_changed_only_and_updates_only_target(self):
        self.config["plex"].update(upload=True, completion_label="tk.box")
        self.config["layouts"]["custom"] = {"width": 200, "height": 300}
        self.config["items"] = [{"rating_key": "10", "poster": "unrelated-missing.jpg", "logo": "unrelated-missing.png"}]
        self.config["overrides"] = {"9": {"poster": self.poster_url, "logo": self.logo_url}}
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.label_data[url] = {"type": "movie", "rating_key": "9", "labels": []}
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        self.assertEqual(self.run_folder_job(path, rating_key=9, force=True)[0], 0)
        other = self.base / "assets/movies/Other {plex-10}/rendered.jpg"
        other.parent.mkdir(parents=True)
        other.write_bytes(b"unrelated output stays untouched")
        self.http.calls.clear()
        result, output = self.run_folder_job(path, rating_key=9, force=True, changed_only=True)
        self.assertEqual(result, 0)
        self.assertIn("LAYOUT", output)
        self.assertNotIn("UNCHANGED", output)
        self.assertEqual(other.read_bytes(), b"unrelated output stays untouched")
        self.assertEqual([call[1] for call in self.http.calls if call[0] == "POST"], [url + "/posters"])
        self.assertFalse(any("/library/sections" in call[1] or "/metadata/10" in call[1] for call in self.http.calls))
        self.assertEqual(self.http.label_data[url]["labels"], ["tk.box"])

    def test_targeted_show_defaults_to_series_and_expands_only_its_seasons_on_request(self):
        self.config["plex"].update(include_seasons=True, upload=True)
        self.config["layouts"]["custom"] = {"width": 200, "height": 300}
        self.config["items"] = [{"type": "tv", "rating_key": "20", "title": "Other show", "poster": "missing.jpg"}]
        self.config["overrides"] = {"10": {"poster": self.poster_url, "logo": self.logo_url},
                                    "11": {"poster": self.poster_url}, "12": {"poster": self.poster_url}}
        url = self.artwork.plex.url + "/library/metadata/10"
        self.http.replies[url] = b'<MediaContainer><Directory type="show" ratingKey="10" title="Target"><Guid id="tmdb://1396"/></Directory></MediaContainer>'
        self.http.replies[url + "/children"] = b'<MediaContainer><Directory type="season" ratingKey="11" index="1"/><Directory type="season" ratingKey="12" index="0"/></MediaContainer>'
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        self.assertEqual(self.run_folder_job(path, rating_key=10, force=True)[0], 0)
        self.assertFalse(any(call[1].endswith("/children") for call in self.http.calls))
        self.assertEqual([call[1] for call in self.http.calls if call[0] == "POST"], [url + "/posters"])
        self.http.calls.clear()
        self.assertEqual(self.run_folder_job(path, rating_key=10, force=True, with_seasons=True)[0], 0)
        uploads = {call[1] for call in self.http.calls if call[0] == "POST"}
        self.assertEqual(uploads, {f"{self.artwork.plex.url}/library/metadata/{key}/posters" for key in (10, 11, 12)})
        self.assertFalse(any("/library/sections" in call[1] or "/metadata/20" in call[1] for call in self.http.calls))

    def test_invalid_direct_target_and_selector_combinations_fail_before_writes(self):
        path = self.folder_job()
        self.config["items"] = []
        path.write_text(json.dumps(self.config), encoding="utf-8")
        url = self.artwork.plex.url + "/library/metadata/9"
        self.http.replies[url] = b'<MediaContainer><Directory type="season" ratingKey="9"/></MediaContainer>'
        with self.assertRaisesRegex(ValueError, "not a movie, show or collection"):
            self.run_folder_job(path, rating_key=9, force=True)
        self.http.replies[url] = b'<MediaContainer><Video type="movie" ratingKey="8"/></MediaContainer>'
        with self.assertRaisesRegex(ValueError, "not found"):
            self.run_folder_job(path, rating_key=9, force=True)
        for options in ({"with_seasons": True}, {"rating_key": 0}, {"added": True}, {"refresh": True, "changed_only": True}):
            with self.assertRaises(ValueError):
                self.run_folder_job(path, **options)
        self.assertFalse((self.base / "output").exists())
        self.assertFalse(any(call[0] == "POST" for call in self.http.calls))

    def test_complete_scan_lookup_render_save_upload_pipeline(self):
        self.config["plex"]["upload"] = True
        self.config["layouts"]["custom"] = {"width": 200, "height": 300, "grain_seed": 42}
        self.http.replies[self.artwork.plex.url + "/library/sections"] = b'<MediaContainer><Directory key="1" title="Movies" type="movie"/></MediaContainer>'
        self.http.replies[self.artwork.plex.url + "/library/sections/1/all"] = b'<MediaContainer totalSize="1"><Video ratingKey="9" type="movie" title="Matrix"><Guid id="tmdb://603"/></Video></MediaContainer>'
        self.http.replies[common.TMDB + "/movie/603"] = {"images": {
            "posters": [{"file_path": "/poster.jpg", "iso_639_1": None}],
            "logos": [{"file_path": "/logo.png", "iso_639_1": "en"}]}}
        self.http.images[sp.IMAGE_BASE + "/poster.jpg"] = self.http.images[self.poster_url]
        self.http.images[sp.IMAGE_BASE + "/logo.png"] = self.http.images[self.logo_url]
        self.http.images["https://image.tmdb.org/t/p/w300/logo.png"] = self.http.images[self.logo_url]
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        with patch.object(sp, "HTTP", return_value=self.http), redirect_stdout(io.StringIO()):
            result = sp.run(path)
        self.assertEqual(result, 0)
        output = rendered_path(self.base, 9)
        self.assertTrue(output.is_file())
        uploads = [call for call in self.http.calls if call[0] == "POST"]
        self.assertEqual(len(uploads), 1)
        self.assertEqual(uploads[0][2]["data"], output.read_bytes())
        self.assertFalse(any("fanart" in call[1] or "thetvdb" in call[1] for call in self.http.calls))

    def test_transparent_logo_is_not_selected(self):
        self.http.images[self.logo_url] = Image.new("RGBA", (20, 5), (255, 255, 255, 0))
        self.assertEqual(self.artwork.pick_logo([{"url": self.logo_url, "language": "en"}]), (None, False))

    def test_logo_min_brightness_skips_black_and_dark_logos_but_keeps_colored_ones(self):
        urls = {"black": (10, 10, 10, 255), "navy": (20, 30, 90, 255), "red": (210, 40, 40, 255)}
        logos = []
        for index, (name, color) in enumerate(urls.items()):
            url = f"https://art.invalid/{name}.png"
            self.http.images[url] = Image.new("RGBA", (20, 5), color)
            logos.append({"url": url, "language": "en", "width": 1000 - index})  # Black ranks first, then navy, then red
        for preference in ("any", "white"):
            # Without a floor both pick black: "any" takes the first, "white" falls back to the first when none is white.
            self.assertEqual(self.artwork.pick_logo(logos, preference)[0]["url"].rsplit("/", 1)[1], "black.png")
            self.assertEqual(self.artwork.pick_logo(logos, preference, 60)[0]["url"].rsplit("/", 1)[1], "red.png")
            self.assertEqual(self.artwork.pick_logo(logos[:2], preference, 60), (None, False))
        self.assertEqual(sp.Style(logo_min_brightness=60).logo_min_brightness, 60)
        with self.assertRaises(ValueError):
            sp.Style(logo_min_brightness=300)

    def test_seasons_and_episodes_use_the_series_logo_chosen_with_the_series_layout(self):
        self.http.replies[common.TMDB + "/tv/1396"] = {"name": "Show", "images": {"posters": [], "logos": [
            {"file_path": "/black.png", "iso_639_1": "en", "width": 900},
            {"file_path": "/red.png", "iso_639_1": "en", "width": 800}]}}
        self.http.replies[common.TMDB + "/tv/1396/season/1"] = {"episodes": [{"episode_number": 1, "name": "Pilot", "still_path": "/still.jpg"}]}
        for name, color in (("black", (10, 10, 10, 255)), ("red", (210, 40, 40, 255))):
            for base in (sp.IMAGE_BASE, "https://image.tmdb.org/t/p/w300"):
                self.http.images[f"{base}/{name}.png"] = Image.new("RGBA", (20, 5), color)
        self.http.images[sp.IMAGE_BASE + "/still.jpg"] = Image.new("RGBA", (64, 36), "blue")
        # Season/episode styles that would pick black if they chose for themselves; the series layout wants color.
        series = sp.Style(logo_preference="color")
        child = sp.Style(logo_preference="any")
        show = {"type": "tv", "title": "Show", "tmdb_id": 1396, "poster": self.poster_url}
        _, logo, _ = self.artwork.select({**show, "season": 1}, child, False, series)
        self.assertEqual(logo.getpixel((0, 0)), (210, 40, 40, 255))
        _, logo, _ = self.artwork.select({**show, "season": 1, "episode": 1, "episode_title": "Pilot"}, child, False, series)
        self.assertEqual(logo.getpixel((0, 0)), (210, 40, 40, 255))
        # One choice per series per run, however many seasons and episodes ask.
        self.assertEqual(len([call for call in self.http.calls if call[1] == common.TMDB + "/tv/1396"]), 1)
        # A season with its own poster doesn't search any provider for artwork it won't use.
        calls = len(self.http.calls)
        self.artwork.select({**show, "season": 2}, child, False, series)
        self.assertEqual([call[1] for call in self.http.calls[calls:]], [])

    def test_season_and_episode_templates_cannot_override_logo_choice(self):
        for kind in ("season", "episode"):
            for setting in ({"logo_preference": "color"}, {"logo_min_brightness": 10}):
                with self.assertRaisesRegex(ValueError, "series' logo"):
                    sp.layout_styles(with_templates(**{kind: setting}))
        sp.layout_styles(with_templates(base={"logo_preference": "color"}, season={"logo_mode": "none"}))

    def test_color_preference_avoids_black_and_does_not_favor_white(self):
        colors = {"black": (10, 10, 10, 255), "white": (250, 250, 250, 255), "pale": (230, 180, 180, 255),
                  "vivid": (210, 40, 40, 255), "navy": (20, 30, 90, 255)}
        logos = {}
        for index, (name, color) in enumerate(colors.items()):
            url = f"https://art.invalid/{name}.png"
            self.http.images[url] = Image.new("RGBA", (20, 5), color)
            logos[name] = {"url": url, "language": "en", "width": 1000 - index}  # Ranked in the order above
        def pick(*names, minimum=0):
            art, ideal = self.artwork.pick_logo([logos[name] for name in names], "color", minimum)
            return (art["url"].rsplit("/", 1)[1][:-4] if art else None), ideal
        # Black is never chosen and white doesn't win over a colored logo, even when it ranks first.
        self.assertEqual(pick("black", "white", "pale", "vivid"), ("pale", True))    # the higher-ranked colored logo wins, however vivid the other        self.assertEqual(pick("white", "black", "navy", "pale"), ("pale", True))     # navy is too dark to count
        self.assertEqual(pick("black", "white"), ("white", False))                   # white only as a fallback
        self.assertEqual(pick("black", "navy"), (None, False))                       # nothing acceptable
        self.assertEqual(pick("black", "pale", minimum=200), (None, False))          # an explicit floor still applies
        self.assertEqual(sp.Style(logo_preference="COLOR").logo_preference, "color")

    def test_any_and_white_logo_preferences(self):
        red = "https://art.invalid/red.png"
        self.http.images[red] = Image.new("RGBA", (20, 5), "red")
        logos = [{"url": red, "language": "en"}, {"url": self.logo_url, "language": "en"}]
        self.assertEqual(self.artwork.pick_logo(logos, "any")[0]["url"], red)
        self.assertEqual(self.artwork.pick_logo(logos, "white")[0]["url"], self.logo_url)
        self.assertEqual(sp.Style(logo_preference="Any").logo_preference, "any")

    def test_poster_filter_text_and_disabled_logo(self):
        self.http.replies[common.TMDB + "/movie/603"] = {"images": {"posters": [
            {"file_path": "/neutral.jpg", "iso_639_1": None},
            {"file_path": "/title.jpg", "iso_639_1": "en"}]}}
        self.http.images[sp.IMAGE_BASE + "/title.jpg"] = Image.new("RGBA", (20, 30), "blue")
        background, logo, stock = self.artwork.select({"type": "movie", "tmdb_id": 603},
                                                      sp.Style(poster_filter="text", logo_mode="none"))
        self.assertEqual(background.getpixel((0, 0)), (0, 0, 255, 255))
        self.assertIsNone(logo)
        self.assertFalse(stock)

    def test_tmdb_season_artwork_precedes_series_and_keeps_series_logo(self):
        self.http.replies[common.TMDB + "/tv/1396"] = {"images": {"posters": [{"file_path": "/series.jpg"}],
                                                               "logos": [{"file_path": "/logo.png"}]}}
        self.http.replies[common.TMDB + "/tv/1396/season/1/images"] = {"posters": [{"file_path": "/season.jpg"}]}
        posters, logos = self.artwork.tmdb_art({"type": "tv", "tmdb_id": 1396, "season": 1})
        self.assertTrue(posters[0]["url"].endswith("/season.jpg"))
        self.assertTrue(logos[0]["url"].endswith("/logo.png"))
        self.http.replies[common.TMDB + "/tv/1396/season/1/images"] = RuntimeError("HTTP 404")
        with redirect_stderr(io.StringIO()):
            posters, _ = self.artwork.tmdb_art({"type": "tv", "tmdb_id": 1396, "season": 1})
        self.assertTrue(posters[0]["url"].endswith("/series.jpg"))

    def test_fanart_season_filter(self):
        self.http.replies[sp.FANART + "/tv/81189"] = {"seasonposter": [
            {"season": "2", "url": "https://art.invalid/wrong.jpg"},
            {"season": "1", "url": self.poster_url}], "tvposter": [{"url": "https://art.invalid/series.jpg"}]}
        posters, _ = self.artwork.fanart_art({"type": "tv", "tvdb_id": 81189, "season": 1})
        self.assertEqual(posters[0]["url"], self.poster_url)
        self.assertEqual(len(posters), 2)

    def test_tvdb_maps_season_number_to_internal_official_season_id(self):
        self.http.replies[common.TVDB + "/series/81189/extended"] = {"data": {"seasons": [
            {"id": 9876, "number": 1, "type": {"type": "official"}},
            {"id": 5555, "number": 1, "type": {"type": "dvd"}}], "artworks": [
            {"type": 23, "image": self.logo_url}]}}
        self.http.replies[common.TVDB + "/seasons/9876/extended"] = {"data": {"artwork": [
            {"type": 7, "image": self.poster_url, "includesText": False}]}}
        self.http.replies[common.TVDB + "/artwork/types"] = {"data": [
            {"id": 7, "name": "Season - Poster"}, {"id": 23, "name": "Series - ClearLogo"}]}
        posters, logos = self.artwork.tvdb_art({"type": "tv", "tvdb_id": 81189, "season": 1})
        self.assertEqual(posters[0]["url"], self.poster_url)
        self.assertEqual(logos[0]["url"], self.logo_url)
        self.assertFalse(any("/seasons/1/" in call[1] or "/seasons/5555/" in call[1] for call in self.http.calls))

    def test_season_pipeline_inherits_layout_and_uses_own_plex_upload_id(self):
        self.config["plex"].update(include_seasons=True, upload=True)
        self.config["layout_by_type"] = {"tv": "show-look"}
        self.config["layouts"]["show-look"] = {"width": 200, "height": 300, "grain_amount": 0, "uniform_logo_max_w": 1500, "uniform_logo_max_h": 500}
        self.config["layouts"]["show-look-season"] = {"extends": "show-look", "role": "season",
            "text_overlay_enabled": True, "custom_text": "{season}", "font_size": 150, "position_y": 0.95}
        self.http.replies[self.artwork.plex.url + "/library/sections"] = b'<MediaContainer><Directory key="1" title="Movies" type="show"/></MediaContainer>'
        self.http.replies[self.artwork.plex.url + "/library/sections/1/all"] = b'<MediaContainer totalSize="1"><Directory type="show" ratingKey="10" title="Show"><Guid id="tmdb://1396"/></Directory></MediaContainer>'
        self.http.replies[self.artwork.plex.url + "/library/metadata/10/children"] = b'<MediaContainer><Directory type="season" ratingKey="11" index="1" title="Season 1"/><Directory type="season" ratingKey="12" index="0" title="Specials"/></MediaContainer>'
        self.config["overrides"] = {"10": {"poster": self.poster_url, "logo": self.logo_url},
                                    "11": {"poster": self.poster_url}, "12": {"poster": self.poster_url}}
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        with patch.object(sp, "HTTP", return_value=self.http), redirect_stdout(io.StringIO()):
            self.assertEqual(sp.run(path), 0)
        uploads = {call[1] for call in self.http.calls if call[0] == "POST"}
        self.assertEqual(uploads, {f"{self.artwork.plex.url}/library/metadata/{key}/posters" for key in (10, 11, 12)})
        paths = [rendered_path(self.base, key) for key in (10, 11, 12)]
        self.assertEqual([path.parent.name for path in paths[1:]], ["Season 01", "Season 00"])
        self.assertTrue(all(path.parent.parent == paths[0].parent for path in paths[1:]))
        images = [Image.open(path) for path in paths]
        try:
            self.assertNotEqual(images[0].tobytes(), images[1].tobytes())
            self.assertNotEqual(images[1].tobytes(), images[2].tobytes())
        finally:
            for image in images:
                image.close()

    def test_remake_renders_everything_and_refresh_resends_current_files_to_plex(self):
        path = self.folder_job(upload=True)
        posts = lambda: len([call for call in self.http.calls if call[0] == "POST"])
        self.assertEqual(self.run_folder_job(path)[0], 0)
        output = next((self.base / "assets").rglob("render.png"))
        self.assertEqual(posts(), 1)
        # --changed-only alone skips the unchanged item; --remake (no selector needed) overrides that.
        result, text = self.run_folder_job(path, changed_only=True)
        self.assertIn("UNCHANGED", text)
        self.assertEqual(posts(), 1)
        before = output.stat().st_mtime_ns
        result, text = self.run_folder_job(path, changed_only=True, force=True)
        self.assertEqual(result, 0, text)
        self.assertIn("LAYOUT", text)
        self.assertGreater(output.stat().st_mtime_ns, before)
        self.assertEqual(posts(), 2)
        # --refresh uploads the existing file again without rendering it.
        before = output.stat().st_mtime_ns
        result, text = self.run_folder_job(path, refresh=True)
        self.assertEqual(result, 0, text)
        self.assertIn("RELOAD", text)
        self.assertEqual(output.stat().st_mtime_ns, before)
        self.assertEqual(posts(), 3)
        # A stale file is rendered (and uploaded) instead of resent as is.
        config = json.loads(path.read_text(encoding="utf-8"))
        config["quality"] = 80
        path.write_text(json.dumps(config), encoding="utf-8")
        result, text = self.run_folder_job(path, refresh=True)
        self.assertIn("LAYOUT", text)
        self.assertEqual(posts(), 4)
        with self.assertRaises(ValueError):
            self.run_folder_job(path, refresh=True, changed_only=True)
        config["plex"]["upload"] = False
        path.write_text(json.dumps(config), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "plex.upload"):
            self.run_folder_job(path, refresh=True)

    def test_episode_title_cards_use_tmdb_still_show_logo_and_own_plex_upload_id(self):
        self.config["plex"].update(include_episodes=True, upload=True)
        self.config["layouts"]["custom"] = {"width": 200, "height": 300}
        self.config["layouts"]["custom-episode"] = {"extends": "custom", "role": "episode",
            "width": 320, "height": 180, "uniform_logo_max_w": 1155, "uniform_logo_max_h": 650,
            "text_transform": "uppercase", "title_font_size": 40, "index_font_size": 20}
        plex = self.artwork.plex.url
        self.http.replies[plex + "/library/sections"] = b'<MediaContainer><Directory key="1" title="Movies" type="show"/></MediaContainer>'
        self.http.replies[plex + "/library/sections/1/all"] = b'<MediaContainer totalSize="1"><Directory type="show" ratingKey="10" title="Show"><Guid id="tmdb://1396"/></Directory></MediaContainer>'
        self.http.replies[plex + "/library/metadata/10/allLeaves"] = (
            b'<MediaContainer totalSize="2"><Video type="episode" ratingKey="21" parentIndex="1" index="1" title="Pilot"/>'
            b'<Video type="episode" ratingKey="22" parentIndex="1" index="2" title=""/></MediaContainer>')
        self.http.replies[common.TMDB + "/tv/1396/season/1"] = {"episodes": [
            {"episode_number": 1, "name": "Pilot", "still_path": "/still1.jpg"},
            {"episode_number": 2, "name": "Cat's in the Bag", "still_path": "/still2.jpg"}]}
        for name, color in (("still1", "blue"), ("still2", "green")):
            self.http.images[sp.IMAGE_BASE + f"/{name}.jpg"] = Image.new("RGBA", (64, 36), color)
        self.config["overrides"] = {"10": {"poster": self.poster_url, "logo": self.logo_url}}
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        with patch.object(sp, "HTTP", return_value=self.http), redirect_stdout(io.StringIO()):
            self.assertEqual(sp.run(path), 0)
        uploads = {call[1] for call in self.http.calls if call[0] == "POST"}
        self.assertEqual(uploads, {f"{plex}/library/metadata/{key}/posters" for key in (10, 21, 22)})
        cards = [rendered_path(self.base, key) for key in (21, 22)]
        self.assertEqual([card.parent.name for card in cards], ["Episode 01", "Episode 02"])
        self.assertTrue(all(card.parent.parent.name == "Season 01" for card in cards))
        with Image.open(cards[0]) as first, Image.open(cards[1]) as second:
            self.assertEqual(first.size, (320, 180))
            self.assertNotEqual(first.tobytes(), second.tobytes())
        self.assertEqual(json.loads((cards[1].parent / ".artwork.json").read_text())["episode_title"], "Cat's in the Bag")
        self.assertTrue(list(cards[0].parent.parent.parent.glob("logo.*")))

        # Plex put its own picture back on episode 2: the nightly run notices and sends the card again. Each new image
        # path is asked about once; a path already seen showing the card isn't asked again.
        self.http.replies[plex + "/library/metadata/10/allLeaves"] = (
            b'<MediaContainer totalSize="2"><Video type="episode" ratingKey="21" parentIndex="1" index="1" title="Pilot" thumb="/library/metadata/21/thumb/5"/>'
            b'<Video type="episode" ratingKey="22" parentIndex="1" index="2" title="Cat&apos;s in the Bag" thumb="/library/metadata/22/thumb/6"/></MediaContainer>')
        ours = lambda card: "upload://posters/" + sp.hashlib.sha1(card.read_bytes()).hexdigest()
        photos = lambda *keys: ("<MediaContainer>" + "".join(f'<Photo ratingKey="{key}" selected="{int(i == 0)}"/>' for i, key in enumerate(keys)) + "</MediaContainer>").encode()
        self.http.replies[plex + "/library/metadata/21/posters"] = photos(ours(cards[0]))
        self.http.replies[plex + "/library/metadata/22/posters"] = photos("metadata://thumbs/plex-own", ours(cards[1]))
        self.http.calls.clear()
        result, output = self.run_folder_job(path, changed_only=True)
        self.assertEqual(result, 0)
        self.assertIn("RELOAD (Plex had replaced the card)", output)
        self.assertEqual({call[1] for call in self.http.calls if call[0] == "POST"}, {plex + "/library/metadata/22/posters"})
        asked = lambda: sorted(call[1] for call in self.http.calls if call[1].endswith("/posters") and call[0] == "GET")
        self.http.replies[plex + "/library/metadata/22/posters"] = photos(ours(cards[1]))
        self.http.calls.clear()
        self.assertEqual(self.run_folder_job(path, changed_only=True)[0], 0)
        self.assertEqual(asked(), [plex + "/library/metadata/22/posters"])  # Sent again, so its path is looked at once more
        self.http.calls.clear()
        result, output = self.run_folder_job(path, changed_only=True)
        self.assertEqual((asked(), [call for call in self.http.calls if call[0] == "POST"]), ([], []))
        self.assertNotIn("RELOAD", output)

    def test_an_episode_key_with_episodes_remakes_only_that_card(self):
        self.config["plex"].update(upload=True, libraries=[])
        self.config["layouts"]["custom"] = {"width": 200, "height": 300}
        self.config["layouts"]["custom-episode"] = {"extends": "custom", "role": "episode", "width": 320, "height": 180}
        plex = self.artwork.plex.url
        self.http.replies[plex + "/library/metadata/22"] = (b'<MediaContainer><Video ratingKey="22" type="episode" parentRatingKey="11" '
                                                            b'grandparentRatingKey="10" parentIndex="1" index="2"/></MediaContainer>')
        self.http.replies[plex + "/library/metadata/10"] = b'<MediaContainer><Directory ratingKey="10" type="show" title="Show"><Guid id="tmdb://1396"/></Directory></MediaContainer>'
        self.http.replies[plex + "/library/metadata/10/children"] = b'<MediaContainer><Directory type="season" ratingKey="11" index="1" title="Season 1"/></MediaContainer>'
        self.http.replies[plex + "/library/metadata/10/allLeaves"] = (
            b'<MediaContainer totalSize="2"><Video type="episode" ratingKey="21" parentIndex="1" index="1" title="Pilot"/>'
            b'<Video type="episode" ratingKey="22" parentIndex="1" index="2" title="Two"/></MediaContainer>')
        self.http.replies[common.TMDB + "/tv/1396/season/1"] = {"episodes": [{"episode_number": n, "name": t, "still_path": f"/still{n}.jpg"} for n, t in ((1, "Pilot"), (2, "Two"))]}
        for n in (1, 2):
            self.http.images[sp.IMAGE_BASE + f"/still{n}.jpg"] = Image.new("RGBA", (64, 36), "blue")
        self.config["overrides"] = {"10": {"poster": self.poster_url, "logo": self.logo_url}}
        path = self.base / "config.json"
        path.write_text(json.dumps(self.config), encoding="utf-8")
        result, output = self.run_folder_job(path, rating_key=22, with_seasons=True, with_episodes=True, force=True)
        self.assertEqual(result, 0, output)
        self.assertEqual({call[1] for call in self.http.calls if call[0] == "POST"}, {plex + "/library/metadata/22/posters"})
        self.assertTrue(rendered_path(self.base, 22).is_file())


    def test_streaming_collection_posters_use_the_logo_over_a_color_gradient(self):
        plex = "http://plex.invalid:32400"
        self.config["plex"]["libraries"] = ["TV"]
        self.http.replies.update({
            plex + "/library/sections": b'<MediaContainer><Directory key="2" title="TV" type="show"/></MediaContainer>',
            plex + "/library/sections/2/collections": b'<MediaContainer totalSize="3">'
                b'<Directory ratingKey="1" title="Netflix Shows" type="collection" subtype="show" smart="1"/>'
                b'<Directory ratingKey="2" title="Tubi Shows" type="collection" subtype="show"/>'
                b'<Directory ratingKey="3" title="Favorites" type="collection" subtype="show"/></MediaContainer>'})
        found = self.artwork.plex.poster_collections()
        self.assertEqual([(item["title"], item["service"], item["smart"]) for item in found],
                         [("Netflix Shows", "Netflix", True), ("Tubi Shows", "Tubi", False)])  # "Favorites" isn't a service

        local_image = self.http.image
        def only_known(source, base, headers=None):
            if source.startswith("http") and source not in self.http.images:
                raise RuntimeError("raw.githubusercontent.com: HTTP 404")  # Never reach the network
            return local_image(source, base, headers)
        self.http.image = only_known
        self.http.images[sp.STREAMING_LOGOS + "Netflix.png"] = Image.new("RGBA", (20, 5), "white")
        self.http.images[sp.STREAMING_LOGOS + "tubi.png"] = Image.new("RGBA", (30, 6), "white")  # Filed in lowercase

        background, logo, stock = self.artwork.select(dict(found[0]), sp.Style())
        self.assertEqual((background.size, logo.size, stock), ((1000, 1500), (20, 5), False))
        pixels = np.asarray(background)[..., :3].astype(int)
        center, bottom_left, others = pixels[750, 500], pixels[-1, 0], [pixels[0, 0], pixels[0, -1], pixels[-1, -1]]
        self.assertLess(bottom_left[0], 10)                            # Bottom left is the darkest, nearly black
        for corner in others:                                          # The other corners are lighter, yet still darker than the glow
            self.assertGreater(corner[0], bottom_left[0] * 3)
            self.assertLess(corner[0], center[0] * 0.6)
        self.assertGreater(center[0], center[1] + 40)                  # Netflix's glow is red
        self.assertEqual(self.artwork.select(dict(found[1]), sp.Style())[1].size, (30, 6))  # Falls back to "tubi.png"

        (self.base / "resources" / "streaming").mkdir(parents=True)
        Image.new("RGBA", (12, 3), "white").save(self.base / "resources" / "streaming" / "Netflix.png")
        self.assertEqual(self.artwork.select(dict(found[0]), sp.Style())[1].size, (12, 3))  # The bundled logo beats the download

        own = self.base / "own.png"
        Image.new("RGBA", (8, 8), "blue").save(own)
        background, logo, _ = self.artwork.select({**found[0], "poster": str(own), "logo": str(own)}, sp.Style())
        self.assertEqual((background.size, logo.size), ((8, 8), (8, 8)))  # Files in the folder beat the generated ones
        with self.assertRaisesRegex(ValueError, "No logo found for Hulu"):
            self.artwork.select({"type": "collection", "service": "Hulu"}, sp.Style())

    def test_curated_collection_gets_a_title_poster_or_is_left_alone_when_missing_art_is_skipped(self):
        path = self.folder_job()
        self.config["items"] = [{"type": "collection", "rating_key": "77", "title": "What Should I Watch?"}]
        path.write_text(json.dumps(self.config), encoding="utf-8")
        for key in ("77", "78"):
            self.http.replies[self.artwork.plex.url + f"/library/metadata/{key}/children"] = b"<MediaContainer/>"
        self.http.replies[common.TMDB + "/search/collection"] = {"results": []}  # No franchise of that name
        result, text = self.run_folder_job(path)
        self.assertEqual(result, 0, text)
        self.assertNotIn("LEFT", text)
        folders = list((self.base / "assets" / "collections").glob("*{plex-77}"))
        self.assertEqual(len(folders), 1)
        self.assertIsNotNone(sp.ArtworkFiles.source(folders[0], "poster"))  # The drawn background, kept as its poster

        self.config["missing_art"] = "skip"
        self.config["items"] = [{"type": "collection", "rating_key": "78", "title": "Date Night"}]
        path.write_text(json.dumps(self.config), encoding="utf-8")
        result, text = self.run_folder_job(path)
        self.assertEqual(result, 0)  # Not missing artwork, so a scheduled run stays green
        self.assertIn("LEFT (no TMDb collection", text)
        self.assertFalse(any(call[0] in ("POST", "PUT") for call in self.http.calls))
        # Its folder is made anyway, so it is listed and a poster of your own can be chosen for it
        folders = list((self.base / "assets" / "collections").glob("*{plex-78}"))
        self.assertEqual(len(folders), 1)
        self.assertEqual(json.loads((folders[0] / ".artwork.json").read_text(encoding="utf-8"))["rating_key"], "78")


    def test_chart_collections_get_chart_posters(self):
        # Making them is the collections engine's (apps/server/src/services/collections); drawing them is ours.
        plex = "http://plex.invalid:32400"
        def container(*parts, **attributes):
            fields = "".join(f' {name}="{value}"' for name, value in attributes.items())
            return f"<MediaContainer{fields}>{''.join(parts)}</MediaContainer>".encode()
        self.config["plex"]["libraries"] = ["Movies", "TV"]
        self.http.replies.update({
            plex + "/library/sections": container('<Directory key="1" title="Movies" type="movie"/>', '<Directory key="2" title="TV" type="show"/>'),
            plex + "/library/sections/1/collections": container(
                '<Directory ratingKey="5" title="Newly Released" type="collection" subtype="movie" smart="1"/>', totalSize=1),
            # Plex lists a smart collection of episodes with subtype "episode", not "show"
            plex + "/library/sections/2/collections": container(
                '<Directory ratingKey="6" title="New Episodes" type="collection" subtype="episode" smart="1"/>', totalSize=1)})
        found = self.artwork.plex.poster_collections()
        self.assertEqual([(item["title"], item["chart"]) for item in found], [("Newly Released", "Newly Released"), ("New Episodes", "New Episodes")])
        (self.base / "resources" / "charts").mkdir(parents=True)
        Image.new("RGBA", (40, 20), "white").save(self.base / "resources" / "charts" / "Plex.png")
        background, logo, stock = self.artwork.select(dict(found[1]), sp.Style())
        self.assertEqual((background.size, logo.size, stock), ((1000, 1500), (40, 20), False))
        self.assertEqual(sp.item_layout({**found[1], "type": "collection"}, {"layout_by_type": {"chart": "c", "collection": "x"}, "default_layout": "d"},
                                        {("c", False): 1, ("x", False): 2, ("d", False): 3}), ("c", False))  # chart beats collection

    def test_title_lines_puts_each_word_on_its_own_line(self):
        style = sp.Style(width=400, height=600, text_overlay_enabled=True, custom_text="{title_lines}", font_size=60)
        lines = sp.Renderer(style).render(Image.new("RGB", (40, 60), "black"), None, False, {"title": "New Episodes"})
        one = sp.Renderer(sp.Style(width=400, height=600, text_overlay_enabled=True, custom_text="{title}", font_size=60)).render(
            Image.new("RGB", (40, 60), "black"), None, False, {"title": "New Episodes"})
        self.assertGreater(lines.getbbox()[3] - lines.getbbox()[1], one.getbbox()[3] - one.getbbox()[1])  # Two lines are taller


class ArtworkFileTests(unittest.TestCase):
    def test_a_collections_generated_background_is_one_file_however_often_it_is_recoloured(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            config = base / "config.json"
            config.write_text(json.dumps(configured()), encoding="utf-8")
            worker = sp.Worker(config)
            item, style = {"type": "collection", "title": "Halloween Picks", "custom": True}, sp.Style()
            worker.base_item = lambda title, season: (dict(item), style)
            title = base / "assets" / "collections" / "Halloween Picks {plex-5}"
            title.mkdir(parents=True)
            (title / ".artwork.json").write_text(json.dumps({"type": "collection", "title": "Halloween Picks", "rating_key": "5"}), encoding="utf-8")
            sp.ArtworkFiles.save_image(title, "poster", sp.generated_background(item, style))  # What a run drew
            rel = "collections/" + title.name
            names = lambda: sorted(path.name for path in title.iterdir() if path.suffix == ".png")
            before = {}  # The title's unpushed changes as tk.box notes them: the first file in use at each spot
            note = lambda result: [before.setdefault(spot, was) for spot, was in result["marks"]]

            generated = worker.generated_info(rel)
            self.assertEqual((generated["color"], generated["default"]), ("#9b430c", "#9b430c"))  # Halloween's
            self.assertEqual(generated["hash"], worker.short_hash(title / "poster.png"))  # Recognized as the poster in use
            note(worker.background_color(rel, "#123456"))
            note(worker.background_color(rel, "#654321"))
            self.assertEqual(names(), ["generated.png", "poster.png"])  # Recoloured twice, nothing set aside
            self.assertEqual(sp.ArtworkFiles.metadata(title)["background_color"], "#654321")
            self.assertEqual(sp.file_digest(title / "poster.png"), sp.file_digest(title / "generated.png"))

            Image.new("RGB", (20, 30), "red").save(title / "poster-0badc0de.png")
            worker.swap(title, "poster", title / "poster-0badc0de.png")  # What picking it does
            self.assertEqual(names(), ["generated.png", "poster.png"])  # The generated one isn't kept a second time
            note(worker.use_generated(rel))
            self.assertEqual(len(names()), 3)  # A real poster is kept, as poster-<hash>

            worker.discard(rel, {"title": "Halloween Picks", "before": before})  # Back to what was there before any change: the default colour, as the poster
            self.assertNotIn("background_color", sp.ArtworkFiles.metadata(title))
            self.assertEqual(sp.file_digest(title / "poster.png"), sp.file_digest(title / "generated.png"))
            with Image.open(title / "poster.png") as poster:
                for got, want in zip(poster.convert("RGB").getpixel((500, 750)), (0x9b, 0x43, 0x0c)):
                    self.assertLessEqual(abs(got - want), 2)  # The glow's center, give or take the dither

    def test_a_run_redraws_a_generated_poster_when_its_layouts_glow_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            files = sp.ArtworkFiles(Path(directory) / "assets")
            item = {"type": "collection", "title": "Netflix", "rating_key": "7", "service": "Netflix"}
            drawn, style = dict(item), sp.Style()
            background = sp.generated_background(drawn, style)  # What generated_poster draws, and notes
            drawn["_generated"] = sp.glow_key(drawn, style)
            folder = files.save(drawn, background, None, False)
            meta = sp.ArtworkFiles.metadata(folder)
            self.assertEqual((meta["kind"], meta["service"], meta["generated"]), ("streaming", "Netflix", sp.glow_key(item, style)))
            self.assertEqual(sp.file_digest(folder / "poster.png"), sp.file_digest(folder / "generated.png"))

            def run(style):
                again = dict(item)
                files.apply(again)
                files.refresh_generated(again, style)
                return again, sp.file_digest(folder / "poster.png")
            _, same = run(style)
            self.assertEqual(same, sp.file_digest(folder / "generated.png"))  # Nothing changed: left as it was
            darker = sp.Style(collection_gradient_strength=0.9)
            again, redrawn = run(darker)
            self.assertNotEqual(redrawn, same)
            self.assertEqual(redrawn, sp.file_digest(folder / "generated.png"))
            self.assertEqual(again["poster"], str(folder / "poster.png"))
            self.assertEqual(sp.ArtworkFiles.metadata(folder)["generated"], sp.glow_key(item, darker))

            (folder / "poster.png").unlink()
            Image.new("RGB", (20, 30), "red").save(folder / "poster.png")  # A poster of the collection's own
            own = sp.file_digest(folder / "poster.png")
            self.assertEqual(run(sp.Style(collection_gradient_strength=0.2))[1], own)

    def test_layout_media_names_each_kind_of_collection(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.json"
            config.write_text(json.dumps(configured()), encoding="utf-8")
            worker = sp.Worker(config)
            worker.library_kinds = lambda config: [("Movies", "movie"), ("TV", "show")]
            chosen = {"default_layout": "m", "layout_by_type": {"movie": "m", "tv": "t", "streaming": "s", "collection": "c"}}
            # Custom collections follow the collection layout; charts have none of their own, so they use their library's
            self.assertEqual(worker.template_media(chosen), {"m": ["collections:chart", "movies"], "t": ["collections:chart", "tv"],
                                                             "s": ["collections:streaming"], "c": ["collections:collection", "collections:custom"]})
            worker.library_kinds = lambda config: None  # Plex can't say: the kinds with layouts of their own are still known
            self.assertEqual(worker.template_media(chosen), {"s": ["collections:streaming"], "c": ["collections:collection", "collections:custom"]})

    def test_original_downloaded_bytes_are_saved_without_recompression(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            http = FixtureHTTP(base)
            buffer = io.BytesIO()
            Image.new("RGB", (20, 30), "red").save(buffer, format="JPEG", quality=81)
            original = buffer.getvalue()
            url = "https://art.invalid/original.jpg"
            http.replies[url] = original
            background = http.image(url, base)
            files = sp.ArtworkFiles(base / "assets")
            item = {"type": "movie", "title": 'A: / Movie?', "year": "2020", "tmdb_id": 1}
            folder = files.save(item, background, None, False)
            self.assertEqual((folder / "poster.jpg").read_bytes(), original)
            self.assertNotIn(":", folder.name)
            self.assertNotIn("/", folder.name)
            self.assertFalse(files.apply(item))
            self.assertEqual(http.image(item["poster"], base).size, (20, 30))

    def test_seasons_always_use_the_show_logo(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            files = sp.ArtworkFiles(base / "assets")
            show = {"type": "tv", "title": "Show", "tvdb_id": 42, "rating_key": "10"}
            root = files.save(show, Image.new("RGBA", (20, 30), "red"), Image.new("RGBA", (20, 5), "white"), False)
            season = {**show, "rating_key": "11", "parent_rating_key": "10", "season": 1}
            folder = files.save(season, Image.new("RGBA", (20, 30), "blue"), Image.new("RGBA", (20, 5), "white"), False)
            self.assertEqual(folder.name, "Season 01")
            self.assertFalse((folder / "logo.png").exists())
            files.apply(season)
            self.assertEqual(Path(season["logo"]), root / "logo.png")
            Image.new("RGBA", (20, 5), "lime").save(root / "logo.png")
            self.assertEqual(sp.HTTP(base / "cache").image(season["logo"], base).getpixel((0, 0)), (0, 255, 0, 255))
            Image.new("RGBA", (20, 5), "yellow").save(folder / "logo.png")  # A stray season logo is ignored
            files.apply(season)
            self.assertEqual(Path(season["logo"]), root / "logo.png")
            episode = {**season, "rating_key": "12", "episode": 1}
            files.apply(episode)
            self.assertEqual(Path(episode["logo"]), root / "logo.png")
            # A new process can find the show even if Plex omits provider IDs.
            files = sp.ArtworkFiles(base / "assets")
            lookup = {"type": "tv", "rating_key": "11", "parent_rating_key": "10", "season": 1}
            files.apply(lookup)
            self.assertEqual(Path(lookup["poster"]), folder / "poster.png")

    def test_renamed_title_folder_stays_associated_by_id(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            files = sp.ArtworkFiles(base / "assets")
            item = {"type": "movie", "title": "Old title", "tmdb_id": 603}
            folder = files.save(item, Image.new("RGBA", (20, 30), "red"), None, False)
            renamed = folder.with_name("My preferred title {tmdb-603}")
            folder.rename(renamed)
            files = sp.ArtworkFiles(base / "assets")
            item = {"type": "movie", "tmdb_id": 603}
            files.apply(item)
            self.assertEqual(Path(item["poster"]).parent, renamed)
            self.assertEqual(item["title"], "Old title")

    def test_ambiguous_files_and_duplicate_ids_fail_clearly(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            files = sp.ArtworkFiles(base / "assets")
            item = {"type": "movie", "tmdb_id": 1, "title": "A"}
            folder = files.save(item, Image.new("RGBA", (20, 30), "red"), None, False)
            Image.new("RGB", (20, 30), "blue").save(folder / "poster.jpg")
            with self.assertRaisesRegex(ValueError, "exactly one poster"):
                files.apply(item)
            duplicate = folder.with_name("Duplicate {tmdb-1}")
            duplicate.mkdir()
            with self.assertRaisesRegex(ValueError, "Duplicate artwork ID"):
                sp.ArtworkFiles(base / "assets")

    def test_saved_stock_remains_stock_until_user_replaces_poster(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            files = sp.ArtworkFiles(base / "assets")
            item = {"type": "movie", "tmdb_id": 1, "title": "Stock"}
            folder = files.save(item, Image.new("RGBA", (20, 30), "red"), None, True)
            saved_stock = files.apply(item)
            self.assertTrue(saved_stock)
            artwork = sp.Artwork(FixtureHTTP(base), {}, base)
            self.assertTrue(artwork.select(item, sp.Style(logo_mode="none"), saved_stock)[2])
            artwork.config["missing_art"] = "skip"
            self.assertEqual(artwork.select(item, sp.Style(logo_mode="none"), saved_stock), (None, None, True))
            Image.new("RGBA", (20, 30), "blue").save(folder / "poster.png")
            self.assertFalse(files.apply(item))


class CLIAndHTTPTests(unittest.TestCase):
    def test_batch_runs_jobs_in_one_process_each_with_its_output_status_and_timings(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            Image.new("RGB", (20, 30), "red").save(base / "poster.png")
            Image.new("RGBA", (20, 5), "white").save(base / "logo.png")
            config = configured(layouts={"custom": {"width": 200, "height": 300}}, items=[
                {"title": "Movie A", "year": 1999, "rating_key": "1", "poster": "poster.png", "logo": "logo.png", "output": "a.png"}])
            path = base / "config.json"
            path.write_text(json.dumps(config), encoding="utf-8")
            jobs = [["--item", "1", "--remake"], ["--item", "1", "--changed-only"], ["--item", "1", "--with-seasons"], ["--bogus"], ["--worker"]]
            result = subprocess.run([sys.executable, str(STANDALONE / "artwork_engine.py"), str(path), "--batch"], cwd=base,
                                    input="".join(json.dumps({"args": args}) + "\n" for args in jobs), capture_output=True, text=True, timeout=120)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, "")  # Warnings and errors come in order with each job's output
            outputs, current = [], []
            for line in result.stdout.split("\n"):  # Not splitlines(): it breaks lines at BATCH_DONE's \x1e too
                if line.startswith(sp.BATCH_DONE):
                    outputs.append((json.loads(line[len(sp.BATCH_DONE):])["code"], current))
                    current = []
                else:
                    current.append(line)
            self.assertEqual([code for code, _ in outputs], [0, 0, 1, 2, 2], result.stdout)
            made, unchanged, refused = (lines for _, lines in outputs[:3])
            self.assertTrue(any(line.startswith("LAYOUT custom") for line in made))
            self.assertTrue(any(line.startswith("TIME Movie A (1999): ") for line in made), made)
            self.assertRegex(next(line for line in made if line.startswith("TIMES:")), r"^TIMES: start \d+\.\d\ds, setup ")
            self.assertTrue(any(line.startswith("UNCHANGED") for line in unchanged))
            self.assertRegex(next(line for line in unchanged if line.startswith("TIMES:")), r"^TIMES: setup ")  # Python started once
            self.assertTrue(any("requires a show" in line for line in refused))

    def test_cli_force_selects_one_configured_job_by_title_or_id(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            Image.new("RGB", (20, 30), "red").save(base / "poster.png")
            Image.new("RGBA", (20, 5), "white").save(base / "logo.png")
            config = configured(layouts={"custom": {"width": 200, "height": 300}}, items=[
                {"title": "Movie A", "year": 1999, "rating_key": "1", "poster": "poster.png", "logo": "logo.png", "output": "a.png"},
                {"title": "Movie B", "rating_key": "2", "poster": "poster.png", "logo": "logo.png", "output": "b.png"}])
            path = base / "config.json"
            path.write_text(json.dumps(config), encoding="utf-8")
            command = [sys.executable, str(STANDALONE / "artwork_engine.py"), str(path)]
            result = subprocess.run(command + ["--item", "1", "--remake"], cwd=base.parent, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            a = base / "assets/movies/Movie A (1999) {plex-1}/a.png"
            b = base / "assets/movies/Movie B {plex-2}/b.png"
            self.assertTrue(a.exists())
            self.assertFalse(b.exists())
            b.parent.mkdir(parents=True)
            b.write_bytes(b"leave the other item alone")
            result = subprocess.run(command + ["--item", "1", "--remake", "--changed-only"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("LAYOUT", result.stdout)
            self.assertNotIn("UNCHANGED", result.stdout)
            self.assertEqual(b.read_bytes(), b"leave the other item alone")
            timestamp = a.stat().st_mtime_ns
            for arguments in (["--refresh"], ["--refresh", "--changed-only"], ["--title", "Missing", "--remake"], ["--item", "1", "--title", "Movie A"],
                              ["--item", "1", "--limit", "1"], ["--item", "1", "--with-seasons"]):
                result = subprocess.run(command + arguments, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(a.stat().st_mtime_ns, timestamp)

    def test_provider_keys_come_from_the_environment_and_the_config_takes_none(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "TMDB_API_KEY": "env-tmdb", "FANART_API_KEY": "env-fanart", "PLEX_TOKEN": "env-plex"}, clear=True):
            base = Path(directory)
            path = base / "config.json"
            path.write_text(json.dumps(configured()), encoding="utf-8")
            artwork = sp.Artwork(FixtureHTTP(base), sp.read_config(path), base)
            self.assertEqual(artwork.plex.headers["X-Plex-Token"], "env-plex")
            self.assertEqual((artwork.keys["tmdb_key"], artwork.keys["fanart_key"], artwork.keys["tvdb_key"]), ("env-tmdb", "env-fanart", ""))
            path.write_text(json.dumps(configured(api={"tmdb_key": "config-tmdb"})), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Unknown config keys: api"):
                sp.read_config(path)

    def test_missing_keys_stay_empty(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {}, clear=True):
            base = Path(directory)
            path = base / "config.json"
            path.write_text(json.dumps(configured()), encoding="utf-8")
            artwork = sp.Artwork(FixtureHTTP(base), sp.read_config(path), base)
            self.assertEqual(artwork.keys["tmdb_key"], "")

    def test_cli_local_only_from_other_directory_and_changed_only(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            Image.new("RGB", (200, 300), "red").save(base / "poster.jpg")
            Image.new("RGBA", (100, 20), "white").save(base / "logo.png")
            config = configured(layouts={"custom": {"width": 200, "height": 300, "grain_seed": 42}}, items=[
                {"poster": "poster.jpg", "logo": "logo.png", "output": "render.png"},
                {"poster": "poster.jpg", "logo": "logo.png", "output": "render.jpg"}])
            path = base / "config.json"
            path.write_text(json.dumps(config), encoding="utf-8")
            command = [sys.executable, str(STANDALONE / "artwork_engine.py"), str(path)]
            result = subprocess.run(command, cwd=base.parent, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            for suffix in ("png", "jpg"):
                alias = sp.ArtworkFiles.local_alias({"output_name": f"render.{suffix}"})
                with Image.open(base / f"assets/movies/render {{{alias}}}/render.{suffix}") as image:
                    self.assertEqual(image.size, (200, 300))
                    if suffix == "jpg":
                        self.assertEqual(image.layer[0][1:3], (1, 1))  # JPEG 4:4:4
            result = subprocess.run(command + ["--changed-only"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.count("UNCHANGED"), 2)
            files = sp.ArtworkFiles(base / "assets")
            folder = files.folder({"type": "movie", "output_name": "render.jpg"})
            files.source(folder, "poster").write_bytes(b"corrupt local image")
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn("LAYOUT custom", result.stdout)
            self.assertIn("1 failed", result.stdout)

    def test_each_engine_checks_its_own_part_of_the_shared_config(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            config = configured(layouts={"custom": {"width": 200, "height": 300}},
                                collections=[{"name": "Empty", "library": "Movies", "type": "movie"}],
                                airings={}, home_releases={"1538497": "2026-12-30"})
            path.write_text(json.dumps(config), encoding="utf-8")
            sp.read_config(path)  # Collection definitions aren't the artwork engine's to judge
            config["layouts"], config["collections"], config["workers"] = {}, [], 2
            path.write_text(json.dumps(config), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Define at least one named layout"):
                sp.read_config(path)

    def test_reject_bad_config_and_input_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            path = base / "config.json"
            for config in ({"workers": 0}, {"quality": "95"}, {"style": {"width": -1}},
                           {"style": {"grain_seed": -1}}, {"style": {"typo": 1}},
                           {"plex": {"upload": "false"}}, {"home_releases": []}):
                path.write_text(json.dumps(config), encoding="utf-8")
                with self.assertRaises(ValueError):
                    sp.read_config(path)
            config = configured(items=[{"poster": "poster.jpg", "logo": "logo.png", "output": "poster.jpg"}])
            artwork = sp.Artwork(FixtureHTTP(base), config, base)
            with self.assertRaisesRegex(ValueError, "overwrite"):
                sp.prepare_items(artwork, config)
            config = configured(items=[{"poster": "x.jpg", "output": "same.jpg"}, {"poster": "y.jpg", "output": "same.jpg"}])
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                sp.prepare_items(artwork, config)
            config = configured(items=[{"title": "Movie A", "poster": "x.jpg"}, {"title": "Movie B", "poster": "y.jpg"}])
            self.assertEqual([item["output_name"] for item in sp.prepare_items(artwork, config)], ["rendered.jpg", "rendered.jpg"])
            config["items"][0]["output"] = "../rendered.jpg"
            with self.assertRaisesRegex(ValueError, "without directories"):
                sp.prepare_items(artwork, config)

    def test_real_http_retry_cache_refresh_and_secret_redaction(self):
        counts = {}
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                path = self.path.split("?")[0]
                counts[path] = counts.get(path, 0) + 1
                if path == "/retry" and counts[path] == 1:
                    self.send_response(429)
                    self.send_header("Retry-After", "0")
                    self.end_headers()
                elif path == "/error":
                    self.send_response(401)
                    self.end_headers()
                else:
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"ok":true}')
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                http = sp.HTTP(Path(directory))
                url = f"http://127.0.0.1:{server.server_port}"
                self.assertEqual(http.json(url + "/retry"), {"ok": True})
                self.assertEqual(http.json(url + "/retry"), {"ok": True})
                self.assertEqual(counts["/retry"], 2)  # A retried failure, then the cached answer
                http.json(url + "/scope", headers={"Authorization": "Bearer first"}, cache_scope="same-account")
                http.json(url + "/scope", headers={"Authorization": "Bearer second"}, cache_scope="same-account")
                self.assertEqual(counts["/scope"], 1)
                with self.assertRaisesRegex(RuntimeError, "HTTP 401") as caught:
                    http.get(url + "/error", params={"api_key": "sensitive-value"})
                self.assertNotIn("sensitive-value", str(caught.exception))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


class FakePlexHTTP:
    """Answers Plex GETs from a {path: xml or callable(params)} map and records every call."""
    def __init__(self, answers):
        self.answers, self.calls = answers, []
    def get(self, url, params=None, headers=None, **kwargs):
        path = url.removeprefix("http://plex.invalid")
        self.calls.append(("GET", path, params))
        answer = self.answers.get(path, b"<MediaContainer/>")
        return answer(params) if callable(answer) else answer
    @contextmanager
    def request(self, method, url, **kwargs):
        self.calls.append((method, url.removeprefix("http://plex.invalid"), kwargs.get("params")))
        yield None


class SafeguardTests(unittest.TestCase):
    """Download link checks, Plex paging, cache upkeep, change-record migration, resets and the web login limit."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_web_download_refuses_private_addresses_and_follows_redirects_on_the_checked_address(self):
        seen = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, self.headers["Host"]))
                if self.path == "/start":
                    self.send_response(302)
                    self.send_header("Location", "/image.png")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", "4")
                self.end_headers()
                self.wfile.write(b"data")
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            host = f"127.0.0.1:{server.server_port}"
            with self.assertRaisesRegex(ValueError, "private address"):
                sp.web_download(f"http://{host}/start")
            self.assertEqual(seen, [])  # Refused before connecting
            public = type("Address", (), {"is_global": True})()
            with patch.object(common.ipaddress, "ip_address", return_value=public):
                self.assertEqual(sp.web_download(f"http://{host}/start"), b"data")
            self.assertEqual(seen, [("/start", host), ("/image.png", host)])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_tvdb_answers_from_cache_without_logging_in(self):
        http = sp.HTTP(self.base / "cache")
        with patch.dict(os.environ, {"TVDB_API_KEY": "key"}):
            artwork = sp.Artwork(http, {}, self.base)
        scope = {key: artwork.keys.get(key) for key in ("tvdb_key", "tvdb_pin")}
        (self.base / "cache").mkdir()
        (self.base / "cache" / http.digest(common.TVDB + "/artwork/types", None, None, scope)).write_text('{"data": [1]}')
        with patch.object(http, "request", side_effect=AssertionError("no network, and no login")):
            self.assertEqual(artwork.tvdb("/artwork/types"), {"data": [1]})
        self.assertIsNone(artwork.token)

    def test_plex_pages_move_past_entries_they_skip(self):
        pages = {0: b'<MediaContainer totalSize="4"><Video ratingKey="1"/><Photo/></MediaContainer>',
                 2: b'<MediaContainer totalSize="4"><Video ratingKey="3"/><Video ratingKey="4"/></MediaContainer>'}
        plex = sp.Plex(FakePlexHTTP({"/listing": lambda params: pages[params["X-Plex-Container-Start"]]}),
                       {"plex": {"url": "http://plex.invalid", "token": "t"}})
        found = [e.get("ratingKey") for _, entries in plex.pages("/listing", lambda e: e.tag == "Video", size=2) for e in entries]
        self.assertEqual(found, ["1", "3", "4"])  # Never "3" twice from an overlapping second page

    def test_change_records_made_with_plex_url_are_updated_without_a_rebuild(self):
        poster = self.base / "poster.png"
        Image.new("RGB", (20, 30), "red").save(poster)
        config = configured(plex={"url": "http://plex.invalid", "upload": True})
        artwork = sp.Artwork(sp.HTTP(self.base / "cache"), config, self.base)
        batch = sp.Batch(artwork, None, config, self.base, set(), force=False, changed_only=True,
                         refresh=False, upload=True)
        batch.server = "server-id"
        item, style = {"type": "movie", "rating_key": "9", "poster": str(poster)}, sp.Style(logo_mode="none")
        signature = sp.render_signature(item, style, config, self.base, "server-id")
        state = self.base / "record"
        state.write_text(sp.render_signature(item, style, config, self.base, legacy=True))
        self.assertEqual(batch.recorded(item, style, state, signature), signature)
        self.assertEqual(state.read_text(), signature)
        state.write_text("made from other inputs")
        self.assertEqual(batch.recorded(item, style, state, signature), "made from other inputs")  # A real change stays one
        other_address = configured(plex={"url": "http://localhost:32400", "upload": True})
        self.assertEqual(sp.render_signature(item, style, other_address, self.base, "server-id"), signature)

    def test_prune_cache_drops_expired_files_and_keeps_its_own_records(self):
        cache = self.base / "cache"
        (cache / "thumbs").mkdir(parents=True)
        (cache / "renders").mkdir()
        old, new = "a" * 64, "b" * 64
        stale = [cache / old, cache / "web_pending.json", cache / "renders" / old, cache / "thumbs" / (old + ".jpg")]
        for path in stale + [cache / new, cache / "thumbs" / (new + ".jpg")]:
            path.write_bytes(b"x")
        moment = time.time() - sp.THUMB_TTL - 60
        for path in stale:
            os.utime(path, (moment, moment))
        sp.prune_cache(cache)
        self.assertEqual(sorted(path.name for path in cache.iterdir()), sorted([new, "web_pending.json", "renders", "thumbs"]))
        self.assertTrue((cache / "renders" / old).exists())
        self.assertEqual([path.name for path in (cache / "thumbs").iterdir()], [new + ".jpg"])

    def test_one_title_runs_find_folders_by_name_and_read_saved_ids_only_when_needed(self):
        root = self.base / "assets"
        named = root / "movies" / "Heat (1995) {tmdb-949}"
        renamed = root / "movies" / "My Matrix"
        named.mkdir(parents=True)
        renamed.mkdir()
        (renamed / ".artwork.json").write_text(json.dumps({"type": "movie", "tmdb_id": 603}))
        files = sp.ArtworkFiles(root, full=False)
        self.assertEqual(files.folder({"type": "movie", "tmdb_id": 949}), named)
        self.assertFalse(files.scanned)  # Found by its name; no .artwork.json was read
        self.assertEqual(files.folder({"type": "movie", "tmdb_id": 603}), renamed)
        self.assertTrue(files.scanned)

    def test_collections_keep_their_own_folder_and_a_title_ending_in_its_year_gets_it_once(self):
        files = sp.ArtworkFiles(self.base / "assets")
        saga = files.folder({"type": "collection", "rating_key": "1", "tmdb_id": 10, "title": "Star Wars"}, create=True)
        other = files.folder({"type": "collection", "rating_key": "2", "tmdb_id": 10, "title": "Star Wars: Skywalker Saga"}, create=True)
        self.assertNotEqual(saga, other)  # Both resolve to TMDb collection 10, but each keeps its own folder
        show = files.folder({"type": "tv", "tvdb_id": 436588, "title": "Betrayal (2023)", "year": "2023"}, create=True)
        self.assertEqual(show.name, "Betrayal (2023) {tvdb-436588}")

    def test_file_hashes_are_remembered_between_runs_and_redone_when_a_file_changes(self):
        poster, other = self.base / "poster.jpg", self.base / "other.jpg"
        poster.write_bytes(b"first")
        other.write_bytes(b"other")
        store_file = self.base / "digests.json"
        first = sp.Digests()
        first.load(store_file)
        self.assertEqual(first.digest(poster), sp.hashlib.sha256(b"first").hexdigest())
        first.digest(other)
        first.save()
        later = sp.Digests()  # The next run
        later.load(store_file)
        with patch.object(sp.Path, "read_bytes", side_effect=AssertionError("an unchanged file is not read")):
            self.assertEqual(later.digest(poster), sp.hashlib.sha256(b"first").hexdigest())
        poster.write_bytes(b"replaced")
        self.assertEqual(later.digest(poster), sp.hashlib.sha256(b"replaced").hexdigest())
        later.save(prune=True)  # A whole-library run that no longer used other.jpg
        self.assertEqual(list(json.loads(store_file.read_text())), [str(poster)])


class BannerPickTests(unittest.TestCase):
    TODAY = date(2026, 11, 20)

    def cam_banner(self, path, homes, style=None):
        engine = sp.Artwork.__new__(sp.Artwork)
        engine.home_releases, engine.identify = homes, lambda item: None
        item = {"type": "movie", "tmdb_id": 1538497, "media": {"files": [path]}}
        return sp.Artwork.movie_banner(engine, item, style or sp.Style(badges=("status_banner",)))

    def test_cam_movie_banner(self):
        cam = "/movies/Hexed (2026) {tmdb-1538497}/Hexed (2026) {tmdb-1538497} [CAM][AC3 2.0][x264]-DKS.mkv"
        self.assertEqual(self.cam_banner(cam, {"1538497": "2026-12-30"}), {"category": "home_release", "season": None, "episode": None, "date": "2026-12-30"})
        self.assertEqual(self.cam_banner(cam, {})["category"], "home_release_unknown")
        self.assertIsNone(self.cam_banner(cam.replace("[CAM]", "[WEBDL-1080p]"), {"1538497": "2026-12-30"}), "not a cam")
        off = sp.Style(badges=("status_banner",), status_banners={"home_release_unknown": {"enabled": False}})
        self.assertIsNone(self.cam_banner(cam, {}, off))
        style = sp.Style(badges=("audience_score", "status_banner"), status_banner_date_format="dd/mmm")
        layers = sp.badge_layers({"type": "movie", "media": {"files": [cam], "audience": 7.2, "banner": self.cam_banner(cam, {"1538497": "2026-12-30"})}}, style, Path("."))
        self.assertEqual([layer.get("banner") or layer["id"] for layer in layers], ["HOME RELEASE 30/DEC"], "the banner replaces the audience score")
        layers = sp.badge_layers({"type": "movie", "media": {"files": [cam], "audience": 7.2}}, style, Path("."))
        self.assertEqual([layer["id"] for layer in layers], ["audience_score"])

    def pick(self, last, seasons):
        data = {"status": "Returning Series", "last_episode_to_air": last, "seasons": seasons}
        return sp.banner_pick(data, None, self.TODAY, sp.banner_settings(()))["category"]

    def test_premiere_batch_is_season_started(self):
        seasons = [{"season_number": 3, "air_date": "2026-11-20", "episode_count": 8}]
        last = {"season_number": 3, "episode_number": 2, "air_date": "2026-11-20"}
        self.assertEqual(self.pick(last, seasons), "new_season_started")

    def test_later_episode_is_new_episode(self):
        seasons = [{"season_number": 3, "air_date": "2026-11-13", "episode_count": 8}]
        last = {"season_number": 3, "episode_number": 3, "air_date": "2026-11-20"}
        self.assertEqual(self.pick(last, seasons), "new_episode")

    def test_library_air_days_win(self):
        data = {"status": "Returning Series", "seasons": [{"season_number": 4, "air_date": "2026-11-22", "episode_count": 10}],
                "last_episode_to_air": {"season_number": 3, "episode_number": 10, "air_date": "2025-04-13"},
                "next_episode_to_air": {"season_number": 4, "episode_number": 1, "air_date": "2026-11-22", "episode_type": "standard"}}
        own = {"last": {"season_number": 4, "episode_number": 1, "air_date": "2026-11-20"},
               "next": {"season_number": 4, "episode_number": 2, "air_date": "2026-11-29"}, "seasons": {"4": "2026-11-20"}}
        merged = sp.with_airings(data, own)
        self.assertEqual(merged["seasons"][0]["air_date"], "2026-11-20")
        self.assertEqual(merged["next_episode_to_air"], own["next"])
        self.assertEqual(sp.banner_pick(merged, None, self.TODAY, sp.banner_settings(()))["category"], "new_season_started")
        upcoming = sp.with_airings(data, {"next": {"season_number": 4, "episode_number": 1, "air_date": "2026-11-20"}, "seasons": {"4": "2026-11-20"}})
        self.assertEqual(upcoming["next_episode_to_air"]["episode_type"], "standard", "TMDb's fields on the same episode are kept")
        self.assertEqual(upcoming["next_episode_to_air"]["air_date"], "2026-11-20")


    def test_pacific_day_follows_us_daylight_time(self):
        utc = lambda *parts: sp.datetime(*parts, tzinfo=sp.timezone.utc)
        self.assertEqual(sp.pacific_day(utc(2026, 11, 21, 1, 0)), date(2026, 11, 20), "8 pm ET Friday is still Friday")
        self.assertEqual(sp.pacific_day(utc(2026, 11, 21, 8, 30)), date(2026, 11, 21))
        self.assertEqual(sp.pacific_day(utc(2026, 7, 4, 6, 30)), date(2026, 7, 3), "daylight time: UTC-7")
        self.assertEqual(sp.pacific_day(utc(2026, 7, 4, 7, 30)), date(2026, 7, 4))
        self.assertEqual(sp.pacific_day(utc(2026, 3, 8, 9, 59).timestamp()), date(2026, 3, 8), "a timestamp works too")


if __name__ == "__main__":
    unittest.main()
