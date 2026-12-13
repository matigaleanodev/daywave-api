# Regenera las fuentes de las imágenes sociales (assets/social/fonts) desde las woff2 del front
# (daywave/public/fonts). resvg no lee woff2 ni ejes variables: se instancia cada peso, se unen
# los subconjuntos de alfabetos y se renombra la familia (NR520, SS650...) para no usar los
# nombres reservados por la OFL en una versión modificada.
#
# Uso: python3 -m pip install fonttools brotli
#      python3 -I scripts/social-fonts.py <daywave/public/fonts> assets/social/fonts
import os
import sys
import tempfile

from fontTools.merge import Merger, Options
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

FAMILIES = {
    "NR": ("newsreader", ["latin", "latin-ext", "vietnamese"], [520, 600]),
    "SS": (
        "source-sans-3",
        ["latin", "latin-ext", "vietnamese", "greek", "cyrillic"],
        [400, 600, 650, 700],
    ),
}

src, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
with tempfile.TemporaryDirectory() as tmp:
    for tag, (base, subsets, weights) in FAMILIES.items():
        for weight in weights:
            parts = []
            for subset in subsets:
                font = instantiateVariableFont(
                    TTFont(os.path.join(src, f"{base}-{subset}.woff2")), {"wght": weight}
                )
                font.flavor = None
                path = os.path.join(tmp, f"{tag}{weight}-{subset}.ttf")
                font.save(path)
                parts.append(path)
            merged = Merger(Options(drop_tables=["vhea", "vmtx"])).merge(parts)
            name = f"{tag}{weight}"
            table = merged["name"]
            table.names = [rec for rec in table.names if rec.nameID not in (3, 25)]
            for rec in table.names:
                if rec.nameID in (1, 4, 6, 16):
                    rec.string = name
                elif rec.nameID in (2, 17):
                    rec.string = "Regular"
            table.setName(name, 3, 3, 1, 0x409)
            merged["OS/2"].usWeightClass = 400
            merged.save(os.path.join(out, f"{name}.ttf"))
            print(name, len(merged.getBestCmap()))
