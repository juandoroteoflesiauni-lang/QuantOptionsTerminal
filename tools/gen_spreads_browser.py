"""Browser reference for 92de724's first structures, using the independent planning chains."""
import json
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'fixtures'
CHAINS = json.loads((ROOT / 'planning_browser.json').read_text(encoding='utf-8'), parse_float=Decimal)


def portfolio(chain, mode, legs, probability):
    """Calculate signed cash by quoted leg and read extrema at the actual payoff vertices."""
    rows = {row['strike']: row for row in chain['expirations'][0]['quotes']}
    total = Decimal(0)
    positions = []
    for qty, strike, kind in legs:
        # One contract at the closing midpoint for a debit vertical and at the
        # appropriate side of the book for a condor. No commissions in ranking.
        field = 'mid' if mode == 'debit' else 'ask' if qty > 0 else 'bid'
        premium = rows[strike][kind][field]
        total -= qty * premium
        positions.append(dict(qty=abs(qty), strike=strike, side='Compra' if qty > 0 else 'Venta',
                              type=kind.title(), premiumCents=int(premium * 100)))

    def pnl(s):
        return total + sum(qty * (max(0, s-k) if kind == 'call' else max(0, k-s))
                           for qty, k, kind in legs)

    points = [(s, pnl(s)) for s in sorted({0} | {k for _, k, _ in legs})]
    values = [p for _, p in points]
    bes = [a - left * (b - a) / (right - left)
           for (a, left), (b, right) in zip(points, points[1:]) if left * right < 0]
    return dict(legs=positions, amountCents=int(abs(total) * 10000),
                lossCents=int(-min(values) * 10000), gainCents=int(max(values) * 10000),
                breakevenCents=[int(b * 100) for b in bes], probability=probability)


# Active candidates and probability percentages recorded before the redesign.
# Percentages have distinct definitions (BE probability vs. risk-neutral POP).
reference = {}
for market, put, put_probability, condor, condor_probability in [
    ('ar', (4800, 4000), 26.0, (3600, 4000, 5000, 5400), 58.2),
    ('us', (610, 570), 28.2, (600, 610, 620, 640), 62.6),
]:
    source = CHAINS[market]
    reference[market] = {
        'debit': portfolio(source, 'debit', [(1, put[0], 'put'), (-1, put[1], 'put')], put_probability),
        'credit': portfolio(source, 'credit', [(1, condor[0], 'put'), (-1, condor[1], 'put'),
                                                (-1, condor[2], 'call'), (1, condor[3], 'call')], condor_probability),
    }

(ROOT / 'spreads_browser.json').write_bytes((json.dumps(reference, indent=2, allow_nan=False) + '\n').encode())
