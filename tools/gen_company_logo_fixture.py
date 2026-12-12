"""Inventory QOT instruments from the published catalogs, separately from the UI registry."""
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]


def catalog_symbols():
    runtime = (ROOT / 'src/server/marketRuntime.ts').read_text(encoding='utf8')
    ar = (ROOT / 'src/server/argentinaMarketLoader.ts').read_text(encoding='utf8')
    byma = (ROOT / 'src/server/primaryRofexLoader.ts').read_text(encoding='utf8')
    local = (ROOT / 'web/src/data/marketData.ts').read_text(encoding='utf8')
    stocks = runtime.split('const US_EQUITY_UNIVERSE:')[1].split('];')[0]
    extensions = runtime.split('const OPTIONS_ONLY_US_EXTENSIONS:')[1].split('] as const')[0]
    us = set(re.findall(r"(?:symbol: |makeGeneralUsEquityMeta\()'([A-Z0-9.]+)'", stocks + extensions))
    us.update(re.findall(r"makeSkeletonUsStock\('([^']+)'", local))
    for label in ['US_ADR_TICKERS', 'MASSIVE_WS_CORE_SYMBOLS']:
        us.update(re.findall("'([A-Z0-9.]+)'", runtime.split('const ' + label + ':')[1].split('] as const')[0]))
    us.update(['TLT', 'EEM', 'HYG', 'LQD', 'GLOB'])
    ar_stocks = set(re.findall("ticker: '([^']+)'", ar.split('const AR_STOCK_META:')[1].split('];')[0]))
    ar_stocks.update(re.findall(r"makeSkeletonStock\('([^']+)'", local))
    ar_stocks.update(re.findall("'([A-Z0-9.]+)'", byma.split('const BYMA_L2_MERVAL_TICKERS:')[1].split('];')[0]))
    cedears = dict(re.findall(r"([A-Z0-9.]+): \{ usTicker: '([^']+)'", ar.split('const CEDEAR_RATIOS:')[1].split('};')[0]))
    for symbol in re.findall("'([A-Z0-9.]+)'", byma.split('const BYMA_L2_CEDEAR_TICKERS:')[1].split('];')[0]):
        cedears.setdefault(symbol, symbol)
    us.update(cedears.values())
    assert ar_stocks.isdisjoint(cedears)
    return {'byma': sorted(ar_stocks), 'cedears': dict(sorted(cedears.items())), 'us': sorted(us)}


if __name__ == '__main__':
    fixture = catalog_symbols()
    (ROOT / 'fixtures/company_logo_reference.json').write_text(
        json.dumps(fixture, ensure_ascii=False, indent=2) + '\n', encoding='utf8', newline='\n')
