# -*- coding: utf-8 -*-
# Reference by labelled cases, independent of the server's Massive/XOMS parsing.
from pathlib import Path
import json
import sys
import unicodedata

instruments = [
    ('QOT.A', 'QOT ADR', 'ADRC', 'ADR', 'XNYS', 'NYSE'),
    ('QOT', 'QOT Trust', 'ETF', 'ETF', 'ARCX', 'NYSE ARCA'),
    ('QOTZ', 'QOT Corporation', 'CS', 'STOCK', 'XNAS', 'NASDAQ'),
]
rows = []
expected = {}
for ticker, name, code, kind, mic, exchange in instruments:
    rows.append(dict(ticker=ticker, name=name, market='stocks', locale='us', active=True,
                     primary_exchange=mic, currency_name='usd', type=code))
    expected[('US', ticker)] = dict(symbol=ticker, name=name, market='US', currency='USD',
                                    kind=kind, exchange=exchange)
# The venue-labelled equity is in the search space, not the bond, option or CI-only record.
catalog = [
    ('QOT', 'ESVUFR', 'QOT Energía', '24hs'),
    ('QOTB', 'DBFTFR', 'QOT Bono', '24hs'),
    ('QOTC', 'OCASPS', 'QOT Opción', '24hs'),
    ('QOTF', 'ESVUFR', 'QOT CI', 'CI'),
]
xoms = [dict(instrumentId=dict(symbol=f'MERV - XMEV - {sym} - {settlement}', marketId='ROFX'),
             cficode=cfi, description=name) for sym, cfi, name, settlement in catalog]
expected[('AR', 'QOT')] = dict(symbol='QOT', name='QOT Energía', market='AR',
                                 currency='ARS', kind='STOCK', exchange='BYMA')
rows.extend([dict(rows[0]), dict(rows[0], ticker='QOTX', active=False),
             dict(rows[0], ticker='QOTF', type='WARRANT'),
             dict(rows[0], ticker='QOTD', currency_name='eur'),
             dict(rows[0], ticker='QOT Y', type='CS'),
             dict(rows[0], ticker='QOTB', locale='gb')])

def fold(value):
    return unicodedata.normalize('NFKD', value).encode('ascii', 'ignore').decode().casefold()

ordered = sorted(expected.values(), key=lambda item: (
    fold(item['symbol']) != 'qot', fold(item['symbol']), item['market']))
# Local stock independent of XOMS. One duplicate and out-of-scope securities.
stocks = [dict(symbol=symbol, c=10) for symbol in ('QZZ', 'QZZ', 'GGAL', 'GD30', 'GFGC523F', 'XX QQ')]
argentinian = [dict(market='AR', symbol='QZZ', name='QZZ', exchange='BYMA', currency='ARS', kind='STOCK')]
reference = dict(primary=xoms, massive=dict(status='OK', results=rows), ordered=ordered,
                 data912=stocks, local=argentinian,
                 normalizedQuery=fold('Qót').upper(), ttlMs=15*60*1000)
data = (json.dumps(reference, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
if '--stdout' in sys.argv:
    sys.stdout.buffer.write(data)
else:
    (Path(__file__).resolve().parents[1] / 'fixtures/instrumentSearchServer.json').write_bytes(data)
