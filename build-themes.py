#!/usr/bin/env python3
"""regenerate themes.css from the central themes (ozmos343/themes,
~/workspace/themes) via adapters/hardchats.json, catalogue 24 +
material layer appended verbatim (dec 13 2026 batch). phosphor
first: hardchats' default face. regenerate, don't hand-edit:
  python3 build-themes.py   (in hardchats/)
contract: CONTRACT.md in the themes repo."""
import os, subprocess, sys
ORDER = ["phosphor","bbs","terminal","hub","playa","classic",
         "gameboy","c64","vhs","paper","midnight","synthwave",
         "studio","helm",
         # trackist-origin, material pilot+batch dec 13 2026
         "lsdj","nanoloop","renoise","fasttracker2","impulse",
         "protracker","milky","famitracker","deflemask","sunvox"]
HEADER = """/* hardchats themes — vendored from ozmos343/themes (the central
   definitions), generated through adapters/hardchats.json, all 24
   catalogue themes + the material layer (material.css appended
   verbatim at the tail, dec 13 2026 batch: binds the --theme-*
   material vars to panels/controls/separators/headings/texture).
   regenerate, don't hand-edit: python3 build-themes.py
   palette slugs are the central ones; bare :root[data-theme]
   rules carry each theme's default palette. phosphor first —
   hardchats' default face. */

"""
def main():
    repo = os.path.expanduser("~/workspace/themes")
    here = os.path.dirname(os.path.abspath(__file__))
    chunks = [HEADER]
    for t in ORDER:
        r = subprocess.run([sys.executable, os.path.join(repo,"generate.py"),
                            os.path.join(repo,"themes",t+".json"),
                            "--adapter","hardchats"],
                           capture_output=True, text=True)
        if r.returncode: print(t, r.stderr, file=sys.stderr); return 1
        chunks.append(r.stdout)
    with open(os.path.join(repo,"material.css")) as f:
        chunks.append("\n/* ==== material layer: material.css from "
                      "ozmos343/themes, verbatim ==== */\n" + f.read())
    chunks.append("\n/* material role binding: project panels */\n"
        ".login,.settings,.search-panel,.slash-popup,.ctx-menu,"
        ".art-viewer-panel,.channels,.users{"
        "border-width:var(--theme-card-border-width,1px);"
        "border-style:var(--theme-border-panel-style,solid);"
        "border-color:var(--theme-card-border-color,currentColor);"
        "border-radius:var(--theme-radius-card,8px);"
        "box-shadow:var(--theme-card-shadow,none);"
        "backdrop-filter:var(--theme-card-backdrop-filter,none);}\n")
    out = os.path.join(here,"themes.css")
    open(out,"w").write("\n".join(chunks))
    print(f"wrote {out} ({len(ORDER)} themes)")
if __name__ == "__main__": sys.exit(main())
