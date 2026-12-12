"""Independent reference for aggregate exposure, calendars and terminal cash flows."""
from decimal import Decimal as D, getcontext
from itertools import combinations
from datetime import date, timedelta
import json
from pathlib import Path
import sys

getcontext().prec = 45
dates = ["2026-01-09", "2026-02-02", "2026-02-20"]
tenors = [3, 27, 45]
vol = [20, 24, 23]
theta = [-5, -3, -2]
strikes = [95, 100, 105]
# Call/put OI, volume and signed dollar GEX on each side
sheets = [
    [[2, 5, 1, 4, 20, -12], [3, 8, 4, 0, 10, -25], [7, 1, 0, 3, 30, -4]],
    [[1, 8, 6, 4, 7, -30], [5, 5, 5, 2, 19, -9], [8, 1, 0, 2, 20, -3]],
    [[0, 4, 0, 2, 0, -6], [5, 1, 1, 9, 18, -3], [2, 0, 3, 0, 3, 0]],
]
cols = [list(map(sum, zip(*group))) for group in zip(*sheets)]
co, po, cv, pv, cg, pg = map(sum, zip(*cols))


def payout(spot):
    return sum(max(spot-k, 0)*r[0]+max(k-spot, 0)*r[1] for k, r in zip(strikes, cols))


aggregate = dict(netGex=cg+pg, callGex=cg, putGex=pg, netDex=sum([10,-8,21]),
                 netVex=sum([7,1,-12]), netCex=sum([-2,5,-1]), callOi=co, putOi=po,
                 callVolume=cv, putVolume=pv, pcOi=po/co, pcVolume=pv/cv,
                 callWall=max(strikes, key=lambda k: cols[strikes.index(k)][4]),
                 putWall=min(strikes, key=lambda k: cols[strikes.index(k)][5]),
                 maxPain=min(strikes, key=payout))
pairs = []
for i, j in combinations(range(3), 2):
    # Solve the variance replication identity by bisection in vol points.
    lo, hi = D(0), D(100)
    for _ in range(160):
        mid = (lo+hi)/2
        if tenors[i]*vol[i]**2 + (tenors[j]-tenors[i])*mid**2 > tenors[j]*vol[j]**2:
            hi = mid
        else:
            lo = mid
    pairs.append(dict(near=dates[i], far=dates[j], ivSpread=vol[j]-vol[i], forwardPct=float(mid),
                      netTheta=theta[j]-theta[i], thetaRatio=float(D(theta[j]-theta[i])/abs(theta[i]))))
# Exhaustive terminal grid for a long call butterfly in cents.
trades = [(1,95,610,630),(-2,100,290,310),(1,105,90,110)]
cash = sum(-n*(a if n>0 else b) for n,k,b,a in trades)
middle = sum(-n*(a+b)/2 for n,k,b,a in trades)
grid = {i:cash+sum(n*max(i-100*k,0) for n,k,b,a in trades) for i in range(8000,12001)}
result = dict(dates=dates,tenors=tenors,vol=vol,theta=theta,strikes=strikes,sheets=sheets,
              aggregate=aggregate,pairs=pairs,mid=middle,conservative=cash,
              gain=max(grid.values()),loss=-min(grid.values()),be=[k/100 for k,v in grid.items() if v==0],
              annual=float(D('0.0004').sqrt()*D(252).sqrt()*100), sigma5=float(D(20).sqrt()),
              wing=(30+24)/2, thetaVega=-5/2, sessions=[
                  sum(day.weekday() < 5 and day.isoformat() not in ('2026-01-19','2026-02-16')
                      for day in (date(2026,1,6)+timedelta(days=t) for t in range(1,n+1)))
                  for n in tenors],
              contract=dict(netDex=2*100*100*0.5, netGex=200*0.01*100, netVex=200*0.25,
                            netCex=200*100*0.0365/365))
data = (json.dumps(result, indent=2, allow_nan=False)+'\n').encode()
if '--stdout' in sys.argv:
    sys.stdout.buffer.write(data)
else:
    (Path(__file__).resolve().parents[1]/'fixtures/us_options_multi.json').write_bytes(data)
