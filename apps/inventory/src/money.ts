/**
 * Exact decimal arithmetic with BigInt. Money = paise (scale 2), quantity = milli-units (scale 3),
 * percentages = thousandths of a percent (scale 3). No floating point anywhere in pricing.
 */
export function parseScaled(v: string | number, scale: number): bigint {
  const s = String(v).trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Invalid decimal: ${s}`);
  const [, sign, int, frac = ''] = m;
  const digits = (frac + '0'.repeat(scale + 1)).slice(0, scale + 1);
  let n = BigInt(int! + digits.slice(0, scale));
  if (Number(digits[scale]) >= 5) n += 1n; // round half up
  return sign === '-' ? -n : n;
}

export function formatScaled(n: bigint, scale: number): string {
  const neg = n < 0n;
  const abs = (neg ? -n : n).toString().padStart(scale + 1, '0');
  const out = scale === 0 ? abs : `${abs.slice(0, -scale)}.${abs.slice(-scale)}`;
  return neg ? `-${out}` : out;
}

/** a / b rounded half up (a >= 0, b > 0). */
export const divRound = (a: bigint, b: bigint): bigint => (a * 2n + b) / (2n * b);
