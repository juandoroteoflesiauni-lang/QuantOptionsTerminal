"""Independent disclosure examples for the six chart indicators. No network or market files."""
import copy
from datetime import datetime, timezone, timedelta
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import sys

# Calendar facts for these two fixed observations: EDT in May, EST in January.
instant = datetime(2026, 5, 26, 19, 45, tzinfo=timezone.utc)
winter = datetime(2026, 1, 6, 19, 45, tzinfo=timezone.utc)
at = int(instant.timestamp())
et = instant.astimezone(timezone(timedelta(hours=-4))).strftime('%H:%M:%S ET')
est = winter.astimezone(timezone(timedelta(hours=-5))).strftime('%H:%M:%S ET')

base = dict(market='US', loading=False, feed='EOD_CIERRE', asOf=at,
            gammaAsOf=at, netGamma=-1200, guardrail=None, dr1=None, dr7=None,
            institutional=dict(available=False, gammaBadge=dict(kind='UNKNOWN'),
                               dominantConfluence='BALANCED', bounceScore=None, breakoutScore=None))
observations = []
common = ['Sesgo de mercado', 'Contexto institucional', 'Prima de volatilidad', 'Exposición gamma']
labels = dict(US=common + ['Volatilidad v2-2', 'Estado de cotización'],
              AR=common + ['Control de riesgo operativo', 'Estado de cotización'])


def observe(key, state, value, status, updated=et, contains='', **extra):
    observations.append(dict(id=key, input=copy.deepcopy({k: v for k, v in state.items() if k not in base or base[k] != v}),
                             expected=dict(status=status, value=value, updated=updated, **extra),
                             contains=contains))


def readings(**changes):
    return dict(base, **changes)


for ballots, average, direction in [('DDDDDDUU', '0.57', 'Bajista'),
                                    ('UUUUDNNN', '0.225', 'Alcista'),
                                    ('UDNNNNNN', '0', 'Neutro')]:
    count = len(ballots)
    scale = (Decimal(average) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP)
    dr7 = dict(status='VALID', emitUtcSec=at, pitValid=True, dagValid=True, reasonCodes=['OK'],
               familyVector=dict(observedFamiliesCount=count, applicableFamiliesCount=8,
                                 bullishFamiliesCount=ballots.count('U'), bearishFamiliesCount=ballots.count('D'),
                                 meanAvailableStrength01=float(average)))
    observe('bias', readings(dr7=dr7), f'{direction} · {scale}/100', 'Disponible',
            contains=f'Intensidad {scale}/100 · {count} de 8 familias')
for invalid in [dict(status='ABSTAIN'), dict(pitValid=False), dict(dagValid=False)]:
    observe('bias', readings(dr7=dict(dr7, **invalid)), '—', 'Sin datos suficientes')
dr7['familyVector'].update(meanAvailableStrength01=None)
observe('bias', readings(dr7=dr7), 'Neutro · —', 'Parcial')
observe('bias', readings(loading=True), '—', 'Cargando')
avwap = dict(available=True, gammaBadge=dict(kind='SHORT_GAMMA_BOUNCE_HAZARD'),
             dominantConfluence='BREAKOUT', bounceScore=12, breakoutScore=36)
observe('institutional', readings(institutional=avwap), 'Gamma negativa', 'Disponible',
        contains='Gamma negativa teórica · Índice espacial ruptura/rebote (no calibrado) · Puntuación de ruptura 36 · Puntuación de rebote 12')
observe('institutional', readings(market='AR', institutional=avwap), '—', 'Sin datos suficientes')
book = dict(bids=[{}, {}], asks=[{}], asOfUtcSec=at, source='BYMA')
observe('institutional', readings(market='AR', book=book), 'Libro BYMA', 'Disponible', contains='Compras en 2 niveles')

# Percentage points are calculated directly from known percent levels.
for implied, realized, regime in [('23.1', '17.3', 'RICH_IV'), ('19.7', '23.2', 'CHEAP_IV'), ('15', '15', 'FAIR_IV')]:
    points = Decimal(implied) - Decimal(realized)
    annualized = Decimal(implied) / 100 - Decimal(realized) / 100
    vrp = dict(vrpVolSpread=float(annualized), spreadRegime=regime, status='VALID', reasonCodes=['OK'])
    dr1 = dict(overallStatus='VALID', asOfUtcSec=at, ivCollapseGuard=dict(triggered=False), reasonCodes=[], vrpDual=vrp)
    price = (f'{points:+.1f}' if points else '0.0').replace('.', ',')
    observe('premium', readings(dr1=dr1), price + ' pp', 'Disponible')
observe('premium', readings(dr1=dict(dr1, ivCollapseGuard=dict(triggered=True))), '—', 'Bloqueado')
for flag, status, phrase in [('STALE_ORATS_IV30', 'Vencido', 'vencida'),
                             ('BYMA_LITE_NO_IV_SURFACE', 'Sin cobertura', 'solo aporta'),
                             ('MISSING_RV_ONLY_REFERENCE', 'Sin datos suficientes', 'historia')]:
    v = dict(vrp, status='NOT_SUPPORTED' if 'BYMA' in flag else 'ABSTAIN', reasonCodes=[flag])
    observe('premium', readings(dr1=dict(dr1, vrpDual=v)), '—', status, contains=phrase)
observe('premium', readings(volState='loading'), '—', 'Cargando')
observe('premium', readings(volState='unsupported'), '—', 'Sin cobertura')
pending_surface = dict(dr1, vrpDual=dict(vrp, status='NOT_SUPPORTED', vrpVolSpread=None))
observe('premium', readings(dr1=pending_surface, volState='loading'), '—', 'Cargando', contains='consultando')
observe('premium', readings(dr1=pending_surface, volState='unsupported'), '—', 'Sin cobertura')
observe('premium', readings(dr1=dr1, volState='loading'), '0,0 pp', 'Disponible')
observe('premium', readings(dr1=dr1, volState='unavailable'), '0,0 pp', 'Parcial',
        contains='Falló la actualización de volatilidad')
observe('gamma', readings(netGamma=None, gammaLoading=True), '—', 'Cargando')
observe('gamma', readings(netGamma=None, gammaLoading=False, loading=True), '—', 'Sin datos suficientes')
for raw, label in [(0, 'Neutra'), (100, 'Positiva'), (-100, 'Negativa')]:
    observe('gamma', readings(netGamma=raw), label, 'Disponible')
observe('gamma', readings(netGamma=None, gammaAsOf=None), '—', 'Sin datos suficientes', '—')
for raw, label, status in [('CLEAR', 'Dentro de límites', 'Disponible'), ('CAUTION', 'Cautela', 'Disponible'),
                           ('BLOCKED', 'Bloqueado', 'Bloqueado'), ('UNAVAILABLE', '—', 'Sin datos suficientes')]:
    guard = dict(overallStatus=raw, reasonCodes=['OK'], asOfUtcSec=at)
    observe('risk', readings(market='AR', guardrail=guard), label, status)
observe('risk', readings(guardrail=dict(guard, overallStatus='CLEAR')), '—', 'Sin datos suficientes', '—',
        'Snapshot de volatilidad promovida no disponible.')
for feed, value, status in [('DIFERIDO_20M', 'Diferido', 'Diferido'), ('EOD_CIERRE', 'Cierre', 'Cierre'),
                            ('LIVE', 'En vivo', 'Disponible'), ('PARTIAL', 'Parcial', 'Parcial'),
                            ('NO_DATA', '—', 'Sin datos suficientes')]:
    observe('quote', readings(feed=feed, asOf=int(winter.timestamp())), value, status, est)
observe('quote', readings(feed=None, asOf=at * 1000), '—', 'Sin datos suficientes', '—')
# The snapshot predates the quote. Its timestamp and modality cannot be borrowed.
quote_time = int((instant + timedelta(seconds=47)).timestamp())
observed = '15:45:47 ET'
observe('quote', readings(quoteSource='bars', quoteAsOf=quote_time, feed=None, asOf=None),
        'Últ. cierre', 'Parcial', observed, 'Falta una cotización',
        source='Barras de precios · EE. UU.', unit='Cierre de la última vela')
observe('quote', readings(quoteSource='bars', quoteAsOf=None, feed='LIVE', market='AR'),
        'Últ. cierre', 'Parcial', '—', 'actualización de las barras', source='Barras de precios · BYMA')
for mode in [None, 'NO_DATA', 'EOD_CIERRE', 'LIVE']:
    observe('quote', readings(quoteSource='stream', quoteAsOf=quote_time, feed=mode),
            'Último precio', 'Parcial', observed, 'demora del flujo',
            source='Flujo de cotizaciones · EE. UU.', unit='Precio recibido')
observe('quote', readings(quoteSource='snapshot', quoteAsOf=quote_time, feed='LIVE'),
        'En vivo', 'Disponible', observed)
payload = (json.dumps(dict(base=base, labels=labels, cases=observations), ensure_ascii=False, indent=2) + '\n').encode()
if '--stdout' in sys.argv:
    sys.stdout.buffer.write(payload)
else:
    (Path(__file__).resolve().parents[1] / 'fixtures/stock_detail_indicators.json').write_bytes(payload)
