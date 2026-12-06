/** Percentile with linear interpolation (p in 0..100). Ignores null/NaN. Returns null for an empty set. */
export function percentile(values: Array<number | null | undefined>, p: number): number | null {
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  if (v.length === 1) return v[0];
  const rank = (p / 100) * (v.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return v[lo] + (v[hi] - v[lo]) * (rank - lo);
}

export const median = (values: Array<number | null | undefined>): number | null => percentile(values, 50);
