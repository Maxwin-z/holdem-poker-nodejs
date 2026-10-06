#!/usr/bin/env python3
"""Re-embed the landing page's brush font after its text changes.

The page ships only the glyphs it actually shows (a few dozen KB instead of
3 MB), so adding a poem or changing a label means subsetting again:

    pip install fonttools
    python3 scripts/gate/embed-font.py path/to/ma-shan-zheng-chinese-simplified-400-normal.woff

The source font is Ma Shan Zheng (SIL OFL 1.1), e.g. from the npm package
@fontsource/ma-shan-zheng under files/.
"""
import base64
import pathlib
import re
import subprocess
import sys
import tempfile

HERO = pathlib.Path(__file__).resolve().parents[2] / "cloudflare/gate/hero.html"
MARKER = re.compile(r"(/\* font:begin \*/).*?(/\* font:end \*/)", re.S)


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    html = HERO.read_text(encoding="utf-8")
    # Strip the old payload first so its base64 does not count as page text.
    bare = MARKER.sub(r"\1\2", html)
    text = "".join(sorted({c for c in bare if ord(c) > 0x2E7F or c in "，。、《》"}))
    with tempfile.TemporaryDirectory() as tmp:
        out = pathlib.Path(tmp) / "subset.woff"
        subprocess.check_call([
            sys.executable, "-m", "fontTools.subset", sys.argv[1],
            f"--text={text}", "--flavor=woff", f"--output-file={out}",
            "--layout-features=*", "--no-hinting",
        ])
        payload = base64.b64encode(out.read_bytes()).decode()
    face = (
        '@font-face { font-family: "Yunshen Brush"; font-display: swap; '
        f'src: url("data:font/woff;base64,{payload}") format("woff"); }}'
    )
    if not MARKER.search(html):
        sys.exit("hero.html has no /* font:begin */ ... /* font:end */ markers")
    HERO.write_text(MARKER.sub(lambda m: f"{m.group(1)}{face}{m.group(2)}", html), encoding="utf-8")
    print(f"embedded {len(text)} glyphs, {len(payload) * 3 // 4} bytes")


if __name__ == "__main__":
    main()
