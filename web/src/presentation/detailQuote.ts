type Observation = Readonly<{
  price: number | null | undefined;
  asOf: number | null | undefined;
  change?: number | null | undefined;
  extended?: boolean;
}>;

type DisplayQuote = Readonly<{
  price: number | null;
  asOf: number | null;
  source: 'stream' | 'snapshot' | 'bars' | undefined;
  change: number | null;
  extended: boolean;
}>;

/** Prices and timestamps are inseparable. A candle is a last resort, never a live trade. */
export function selectDetailQuote(stream: Observation, snapshot: Observation, bars: Observation): DisplayQuote {
  let selected: DisplayQuote = { price: null, asOf: null, source: undefined, change: null, extended: false };
  for (const [source, observation] of [['snapshot', snapshot], ['stream', stream], ['bars', bars]] as const) {
    const { price, asOf, change, extended } = observation;
    if (price == null || !Number.isFinite(price) || price <= 0) continue;
    const stamp = asOf != null && Number.isInteger(asOf) && asOf > 0 && asOf <= 4_102_444_800 ? asOf : null;
    if (selected.price != null && (source === 'bars' || stamp == null ||
        (selected.asOf != null && stamp <= selected.asOf))) continue;
    selected = {
      price, asOf: stamp, source, extended: extended === true,
      change: change != null && Number.isFinite(change) ? change : null,
    };
  }
  return selected;
}
