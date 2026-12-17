import { useMemo } from 'react';
import { VirtualizedOptionChainTable, type ExecSelectedLegBadge } from '../options/VirtualizedOptionChainTable';
import { buildEnrichedChainForExpiry, computeInlineMarkersForRows } from '../options/optionsDerived';
import { chainWindow, type ChainBand, type ChainMode } from '../options/chainReading';
import type { OptionExpiryGroup } from '../../data/marketData';
import type { ArOptionsResponse } from '../../data/liveTypes';

export interface ExecCoupledChainBridgeProps {
  readonly instrument: string;
  readonly expiryGroup: OptionExpiryGroup;
  readonly liveOptions: ArOptionsResponse | undefined;
  readonly spot: number;
  readonly rateDec: number;
  readonly colMode: ChainMode;
  readonly band: ChainBand;
  readonly execSelectedLegs: Readonly<Record<string, ExecSelectedLegBadge>>;
  readonly onToggleLeg: (symbol: string, side: 'buy' | 'sell') => void;
  readonly onAdjustRatio: (symbol: string, delta: -1 | 1) => void;
  readonly onNudgeStrike: (symbol: string, direction: -1 | 1) => void;
}

const EMPTY_HOLDINGS: ReadonlyMap<string, number> = new Map();

export function ExecCoupledChainBridge({
  instrument,
  expiryGroup,
  liveOptions,
  spot,
  rateDec,
  colMode,
  band,
  execSelectedLegs,
  onToggleLeg,
  onAdjustRatio,
  onNudgeStrike,
}: ExecCoupledChainBridgeProps) {
  const book = useMemo(
    () =>
      buildEnrichedChainForExpiry({
        exp: expiryGroup,
        rawExpiry: liveOptions?.expiries.find((e) => e.expiryCode === expiryGroup.id),
        liveOptions,
        spot,
        rateDec,
        holdingsBySymbol: EMPTY_HOLDINGS,
        marketStateLabel: 'OPRA',
      }),
    [expiryGroup, liveOptions, spot, rateDec],
  );

  const view = useMemo(() => {
    const band1SigmaAbs = book.summary.band1SigmaAbs;
    const window = chainWindow(book.rows, spot, band1SigmaAbs, band);
    const markers = computeInlineMarkersForRows({
      rows: window.visible,
      spot,
      band1SigmaAbs,
      onlySigmaRange: band !== null && window.canFilter,
      sigmaMultiplier: band ?? 1,
    });
    return { ...window, ...markers };
  }, [book, spot, band]);

  return (
    <VirtualizedOptionChainTable
      filteredRows={view.visible}
      beforeFirst={view.beforeFirst}
      afterIndex={view.afterIndex}
      colMode={colMode}
      density="densa"
      displaySpot={spot}
      daysToExpiry={expiryGroup.daysToExpiry}
      effectiveRateDec={rateDec}
      band={band}
      canFilter={view.canFilter}
      atm={view.nearest}
      leader={book.summary.flowLeaderLabel}
      total={expiryGroup.rows.length}
      expiry={expiryGroup.expiryDate}
      instrument={instrument}
      currency="USD"
      ticket={false}
      execSelectedLegs={execSelectedLegs}
      onExecAdjustRatio={onAdjustRatio}
      onExecNudgeStrike={onNudgeStrike}
      onQuoteClick={(_e, _item, _type, sideLabel, _price, ticker) => {
        onToggleLeg(ticker, sideLabel === 'Compra' ? 'buy' : 'sell');
      }}
    />
  );
}
