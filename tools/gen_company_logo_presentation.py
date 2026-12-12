"""Offline visual reference from the reviewed PNG swatches, independent of the SVG filters."""
from pathlib import Path
import json

# Each pair is one backing pixel and one solid glyph pixel from the source image.
# No CSS selector, implementation constant, or extracted SVG is used here.
SWATCHES = {
    'AR:GFGC5000AB': ('ffffff', 'fa6400'),
    'AR:CEPU': ('f0f3fa', '1f4fa3'),
    'US:AAPL': ('ffffff', '0d0d0d'),
    'US:YPF': ('0070b8', 'ffffff'),
    'AR:LOMA': ('e20613', 'ffffff'),
    'AR:ALUA': ('8e9090', 'ffffff'),
    'AR:AGRO': ('fdba2d', 'feffff'),
    'US:VIST': ('6848d9', 'ffffff'),
    'US:IWM': ('50cd00', '000000'),
    'US:NBIS': ('e1ff4f', '052b42'),
    'US:HIMS': ('e5dacf', '000000'),
    'US:FCX': ('000000', '4eade3'),
    'US:WULF': ('191f2f', 'e4e2eb'),
    'US:AI': ('ffffffff', '00000000'),
    'US:PATH': ('fa440eff', '00000000'),
    'AR:PAMP': ('00a7f3', '003399'),
    'AR:HARG': ('f2353b', '000000'),
}
reference = {
    'swatches': {
        key: {back: 0, glyph: 1}
        for key, (back, glyph) in SWATCHES.items()
    },
    'native': ['US:MSFT', 'US:GOOGL', 'US:NVDA', 'US:SBUX', 'US:SPY', 'US:TSLA'],
    'inline': ['MEP', 'I:VIX', 'EMBI'],
    'monograms': {'US:UNLISTED': 'UNL', 'PANEL LÍDER': 'MRV'},
}
target = Path(__file__).resolve().parents[1] / 'fixtures/company_logo_presentation.json'
target.write_text(json.dumps(reference, indent=2, ensure_ascii=False) + '\n', encoding='utf8', newline='\n')
