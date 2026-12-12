export interface OccParts {
  readonly underlying: string;
  readonly expiration: string;
  readonly optionType: 'C' | 'P';
  readonly strikeMicros: bigint;
}

export interface OccSymbol extends OccParts {
  readonly compactSymbol: string;
  readonly paddedSymbol: string;
}

export function isValidCalendarDate(raw: string): boolean {
  const fields = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?![\s\S])/.exec(raw);
  if (fields === null) return false;
  const year = Number(fields[1]);
  const month = Number(fields[2]);
  const day = Number(fields[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (month === 2) return day <= (leap ? 29 : 28);
  return day <= ([4, 6, 9, 11].includes(month) ? 30 : 31);
}

function isOptionType(value: unknown): value is OccParts['optionType'] {
  return value === 'C' || value === 'P';
}

export function formatOccSymbol(parts: OccParts): OccSymbol | null {
  const { underlying, expiration, optionType, strikeMicros } = parts;
  if (!/^[A-Z]{1,6}(?![\s\S])/.test(underlying) || !expiration.startsWith('20')
      || !isValidCalendarDate(expiration) || !isOptionType(optionType)) return null;
  if (strikeMicros < 0n || strikeMicros > 99_999_999_000n || strikeMicros % 1_000n !== 0n) return null;
  const strike = (strikeMicros / 1_000n).toString().padStart(8, '0');
  const date = expiration.slice(2).replaceAll('-', '');
  const suffix = date + optionType + strike;
  return { underlying, expiration, optionType, strikeMicros,
    compactSymbol: underlying + suffix, paddedSymbol: underlying.padEnd(6, ' ') + suffix };
}

export function parseOccSymbol(raw: string): OccSymbol | null {
  const fields = /^([A-Z]{1,6})( {0,5})([0-9]{2})([0-9]{2})([0-9]{2})([CP])([0-9]{8})(?![\s\S])/.exec(raw);
  if (fields === null) return null;
  const [, underlying, padding, year, month, day, optionType, strike] = fields;
  if (underlying === undefined || padding === undefined || (padding !== '' && raw.length !== 21)
      || year === undefined || month === undefined || day === undefined || strike === undefined
      || !isOptionType(optionType)) return null;
  return formatOccSymbol({
    underlying,
    expiration: ['20' + year, month, day].join('-'),
    optionType,
    strikeMicros: BigInt(strike) * 1_000n,
  });
}
