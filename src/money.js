// All money is stored as integer micro-dollars (1 USD = 1,000,000) so that
// per-MB and per-minute rates never accumulate float error.
export const M = 1_000_000;

export const toMicros = (dollars) => Math.round(Number(dollars) * M);
export const toDollars = (micros) => micros / M;

// "$12.50", "$0.078", "-$1.20". Two decimals minimum, up to four when needed.
export function fmt(micros) {
  const neg = micros < 0;
  let s = (Math.abs(micros) / M).toFixed(4);
  s = s.replace(/(\.\d\d\d*?)0+$/, '$1');
  return `${neg ? '-' : ''}$${s}`;
}

// Plain number string for form inputs.
export function plain(micros) {
  return String(Number((micros / M).toFixed(6)));
}
