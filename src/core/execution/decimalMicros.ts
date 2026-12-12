export const MICROS_PER_DOLLAR = 1_000_000n;
export const MICROS_PER_CENT = 10_000n;

export type TickRounding = 'NEAREST_HALF_EVEN' | 'FLOOR' | 'CEIL';

export function parseDecimalToMicros(raw: string): bigint | null {
  const match = /^([+-]?)([0-9]+)(?:\.([0-9]{1,6}))?(?![\s\S])/.exec(raw);
  if (match === null || match[2] === undefined) return null;
  const fraction = match[3] === undefined ? 0n : BigInt(match[3].padEnd(6, '0'));
  const magnitude = BigInt(match[2]) * MICROS_PER_DOLLAR + fraction;
  return match[1] === '-' ? -magnitude : magnitude;
}

export function parsePositiveDecimalToMicros(raw: string): bigint | null {
  const micros = parseDecimalToMicros(raw);
  return micros !== null && micros > 0n ? micros : null;
}

export function formatMicrosToDecimal(micros: bigint, minDecimals = 2): string {
  if (!Number.isInteger(minDecimals) || minDecimals < 0 || minDecimals > 6) {
    throw new RangeError('INVALID_DECIMAL_PRECISION');
  }
  const magnitude = micros < 0n ? -micros : micros;
  const whole = (magnitude / MICROS_PER_DOLLAR).toString();
  const fraction = (magnitude % MICROS_PER_DOLLAR).toString().padStart(6, '0')
    .replace(/0+$/, '').padEnd(Math.max(2, minDecimals), '0');
  return (micros < 0n ? '-' : '') + whole + '.' + fraction;
}

export function roundToTickMicros(micros: bigint, tickMicros: bigint, mode: TickRounding): bigint {
  if (tickMicros <= 0n) throw new RangeError('INVALID_TICK');
  const remainder = ((micros % tickMicros) + tickMicros) % tickMicros;
  const floor = micros - remainder;
  if (remainder === 0n || mode === 'FLOOR') return floor;
  const ceil = floor + tickMicros;
  if (mode === 'CEIL' || remainder * 2n > tickMicros) return ceil;
  if (remainder * 2n < tickMicros) return floor;
  return (floor / tickMicros) % 2n === 0n ? floor : ceil;
}

export function gcdPositiveInts(values: readonly number[]): number {
  if (values.some(value => !Number.isSafeInteger(value) || value <= 0)) return 0;
  let divisor = 0n;
  for (const value of values) {
    let remainder = BigInt(value);
    while (remainder !== 0n) {
      [divisor, remainder] = [remainder, divisor % remainder];
    }
  }
  return Number(divisor);
}

/** Display-only percentage. Decisions based on it should use the original ratio. */
export function percentOf(numerator: bigint, denominator: bigint): number | null {
  if (denominator <= 0n) return null;
  if (numerator === 0n) return 0;
  const magnitude = (numerator < 0n ? -numerator : numerator) * 100n;
  const shift = denominator.toString().length - magnitude.toString().length + 18;
  const significand = shift >= 0 ? magnitude * 10n ** BigInt(shift) / denominator
    : magnitude / (denominator * 10n ** BigInt(-shift));
  const percentage = Number((numerator < 0n ? '-' : '') + significand.toString() + 'e' + String(-shift));
  return Number.isFinite(percentage) ? percentage : null;
}
