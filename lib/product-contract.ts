export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const intervals = [3, 6, 12, 24];
export const learningDaysOptions = [7, 14, 30, 60] as const;
export type LearningDays = typeof learningDaysOptions[number];
export const targetTypes = ['price', 'percent', 'historical_low'] as const;
export type TargetType = typeof targetTypes[number];
export const DEFAULT_LEARNING_DAYS: LearningDays = 14;
export const HISTORICAL_MIN_CHECKS = 10;

export type HistoricalStats = {
  learning_days: LearningDays;
  valid_checks: number;
  days_elapsed: number;
  mature: boolean;
  historical_min: number | null;
  historical_median: number | null;
  effective_target: number | null;
};

export type Candidate = { price: string; currency: string | null; context: string; selector?: string | null; name?: string | null };
export type ReadingResult = {
  name: string | null; price: string | null; currency: string | null; original_price: string | null;
  image_url: string | null; method: string; confidence: number; candidates: Candidate[]; warnings: string[];
};
export type Reading = {
  id: string; url: string; status: 'queued' | 'reading' | 'ready' | 'failed' | 'confirmed';
  result: ReadingResult | null; product_id: string | null; created_at: string;
};
export type Confirmation = {
  list_id: string | null; name: string; currency: string; candidate_index: number | null;
  reference_price: string; target_type: TargetType; target_value?: string | null; check_interval_hours: number;
  learning_days?: LearningDays;
};

export function isLearningDays(value: unknown): value is LearningDays {
  return typeof value === 'number' && Number.isInteger(value)
    && (learningDaysOptions as readonly number[]).includes(value);
}

const nullableAmount = (value: unknown) =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 9999999999.99);

export function isHistoricalStats(value: unknown): value is HistoricalStats {
  if (!value || typeof value !== 'object') return false;
  const h = value as HistoricalStats;
  return isLearningDays(h.learning_days)
    && Number.isInteger(h.valid_checks) && h.valid_checks >= 0
    && Number.isInteger(h.days_elapsed) && h.days_elapsed >= 0
    && typeof h.mature === 'boolean'
    && nullableAmount(h.historical_min)
    && nullableAmount(h.historical_median)
    && nullableAmount(h.effective_target);
}

export function computeHistoricalStats(
  points: readonly { checked_at: string; price: number }[],
  learningDays: LearningDays = DEFAULT_LEARNING_DAYS,
  nowMs: number = Date.now(),
): HistoricalStats {
  const valid_checks = points.length;
  if (valid_checks === 0) {
    return {
      learning_days: learningDays,
      valid_checks: 0,
      days_elapsed: 0,
      mature: false,
      historical_min: null,
      historical_median: null,
      effective_target: null,
    };
  }
  let earliest = Infinity;
  const prices: number[] = [];
  for (const point of points) {
    const ts = Date.parse(point.checked_at);
    if (ts < earliest) earliest = ts;
    prices.push(point.price);
  }
  prices.sort((a, b) => a - b);
  const days_elapsed = Number.isFinite(earliest) ? Math.max(0, Math.floor((nowMs - earliest) / 86_400_000)) : 0;
  const historical_min = prices[0];
  const mid = Math.floor(prices.length / 2);
  const rawMedian = prices.length % 2 === 1 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
  const historical_median = Math.round((rawMedian + Number.EPSILON) * 100) / 100;
  const mature = valid_checks >= HISTORICAL_MIN_CHECKS && days_elapsed >= learningDays;
  const antiNoise = Math.round((rawMedian * 0.95 + Number.EPSILON) * 100) / 100;
  const effective_target = mature ? Math.min(historical_min, antiNoise) : null;
  return {
    learning_days: learningDays,
    valid_checks,
    days_elapsed,
    mature,
    historical_min,
    historical_median,
    effective_target,
  };
}

export function money(value: unknown, allowZero = false): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(value)
    && (allowZero ? Number(value) >= 0 : Number(value) > 0) && Number(value) <= 9999999999.99;
}

export function percentageTarget(reference: string, percent: string): string {
  const hundredths = (value: string) => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  };
  const cents = (hundredths(reference) * (10000n - hundredths(percent)) + 5000n) / 10000n;
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

export function productUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || (url.port && !['80', '443'].includes(url.port))
      || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(url.hostname)
      || /\.(local|localhost|internal|test|invalid)$/i.test(url.hostname)) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

const confirmRequiredKeys = ['candidate_index', 'check_interval_hours', 'currency', 'list_id', 'name', 'reference_price', 'target_type'];
const confirmAllowedKeys = new Set([...confirmRequiredKeys, 'target_value', 'learning_days']);

export function validConfirmation(value: unknown): value is Confirmation {
  if (!value || typeof value !== 'object') return false;
  const body = value as Confirmation;
  const keys = Object.keys(body);
  return keys.every(k => confirmAllowedKeys.has(k))
    && confirmRequiredKeys.every(k => k in body)
    && (body.list_id === null || typeof body.list_id === 'string' && uuidPattern.test(body.list_id))
    && typeof body.name === 'string' && !!body.name.trim() && [...body.name.trim()].length <= 300
    && typeof body.currency === 'string' && /^[A-Z]{3}$/.test(body.currency)
    && (body.candidate_index === null || (Number.isInteger(body.candidate_index) && body.candidate_index >= 0 && body.candidate_index < 5))
    && money(body.reference_price) && intervals.includes(body.check_interval_hours)
    && (body.learning_days === undefined || isLearningDays(body.learning_days))
    && (body.target_type === 'price' ? money(body.target_value, true)
      : body.target_type === 'percent' ? (money(body.target_value) && Number(body.target_value) <= 100)
      : body.target_type === 'historical_low' && (body.target_value === undefined || body.target_value === null || body.target_value === '' || money(body.target_value, true)));
}

export function isReading(value: unknown): value is Reading {
  if (!value || typeof value !== 'object') return false;
  const row = value as Reading;
  if (!uuidPattern.test(row.id) || typeof row.url !== 'string' || !productUrl(row.url)
    || !['queued', 'reading', 'ready', 'failed', 'confirmed'].includes(row.status)
    || (row.product_id !== null && !uuidPattern.test(row.product_id))
    || typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))) return false;
  if (row.status === 'confirmed' && !row.product_id) return false;
  if (row.result === null) return row.status !== 'ready' && row.status !== 'confirmed';
  const r = row.result;
  return (r.name === null || typeof r.name === 'string') && (r.price === null || money(r.price))
    && (r.original_price === null || money(r.original_price))
    && (r.currency === null || /^[A-Z]{3}$/.test(r.currency))
    && (r.image_url === null || typeof r.image_url === 'string')
    && typeof r.method === 'string' && Number.isFinite(r.confidence) && r.confidence >= 0 && r.confidence <= 1
    && Array.isArray(r.warnings) && r.warnings.every(w => typeof w === 'string')
    && Array.isArray(r.candidates) && r.candidates.length <= 5 && r.candidates.every(c => c && money(c.price)
      && (c.currency === null || /^[A-Z]{3}$/.test(c.currency)) && typeof c.context === 'string'
      && (c.selector === undefined || c.selector === null || typeof c.selector === 'string'));
}
