import {
 isHistoricalStats, isLearningDays, targetTypes, uuidPattern,
 type HistoricalStats, type LearningDays, type TargetType,
} from './product-contract.js';
import { safeWebUrl } from './home-contract.js';

export type { HistoricalStats, LearningDays, TargetType };
export type GroupOffer = {
 id: string; name: string; domain: string; url: string; image_url: string | null; currency: string;
 reference_price: number; target_type: TargetType; target_value: number | null; learning_days?: LearningDays;
 price: number | null; checked_at: string | null; status: string; interval: number; excluded: string | null;
 history: { time: string; price: number | null }[];
};
export type GroupEvent = { id: string; kind: string; status: string; created_at: string;
 snapshot: {
  name: string; currency: string; target: number; price: number; offer: GroupOffer; excluded: number;
  target_type?: TargetType; historical?: HistoricalStats;
 } };
export type ProductGroup = {
 id: string; name: string; currency: string; image_product_id: string | null; reference_price: number;
 target_type: TargetType; target_value: number | null; target: number | null; learning_days?: LearningDays;
 historical?: HistoricalStats;
 paused: boolean; dissolved: boolean;
 version: number; created_at: string; offers: GroupOffer[]; events: GroupEvent[];
};
export type GroupEdit = {
 name: string; reference_price: string; target_type: TargetType; target_value?: string | null;
 learning_days?: LearningDays; image_product_id: string;
};
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 9999999999.99;
const date = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const id = (v: unknown): v is string => typeof v === 'string' && uuidPattern.test(v);
export function validGroupEdit(v: unknown): v is GroupEdit {
 if (!v || typeof v !== 'object') return false;
 const b = v as GroupEdit;
 const numericTarget = typeof b.target_value === 'string' && /^\d{1,10}(\.\d{1,2})?$/.test(b.target_value);
 return typeof b.name === 'string' && b.name.trim().length > 0 && b.name.trim().length <= 300
  && typeof b.reference_price === 'string' && /^\d{1,10}(\.\d{1,2})?$/.test(b.reference_price) && Number(b.reference_price) > 0
  && (b.learning_days === undefined || isLearningDays(b.learning_days))
  && (b.target_type === 'price' ? numericTarget
   : b.target_type === 'percent' ? (numericTarget && Number(b.target_value) > 0 && Number(b.target_value) <= 100)
   : b.target_type === 'historical_low' && (b.target_value === undefined || b.target_value === null || b.target_value === '' || numericTarget))
  && id(b.image_product_id);
}
export function groupEditTarget(b: GroupEdit): number | null {
 if (b.target_type === 'historical_low') return null;
 return b.target_type === 'percent' ? Number(b.reference_price) * (1 - Number(b.target_value) / 100) : Number(b.target_value);
}
export function isGroupOffer(v: unknown): v is GroupOffer {
 if (!v || typeof v !== 'object') return false;
 const p = v as GroupOffer;
 return id(p.id) && typeof p.name === 'string' && typeof p.domain === 'string' && !!safeWebUrl(p.url)
  && (p.image_url === null || !!safeWebUrl(p.image_url)) && /^[A-Z]{3}$/.test(p.currency)
  && amount(p.reference_price) && (targetTypes as readonly string[]).includes(p.target_type)
  && (p.target_type === 'historical_low' ? (p.target_value === null || amount(p.target_value)) : amount(p.target_value))
  && (p.learning_days === undefined || isLearningDays(p.learning_days))
  && (p.price === null || amount(p.price)) && (p.checked_at === null || date(p.checked_at))
  && ['active','error','paused','pending_confirmation'].includes(p.status) && [3,6,12,24].includes(p.interval)
  && (p.excluded === null || typeof p.excluded === 'string') && Array.isArray(p.history)
  && p.history.every(h => h && date(h.time) && (h.price === null || amount(h.price)));
}
export function isProductGroup(v: unknown): v is ProductGroup {
 if (!v || typeof v !== 'object') return false;
 const g = v as ProductGroup;
 return id(g.id) && typeof g.name === 'string' && g.name.length > 0 && /^[A-Z]{3}$/.test(g.currency)
  && (g.image_product_id === null || id(g.image_product_id)) && amount(g.reference_price)
  && (targetTypes as readonly string[]).includes(g.target_type)
  && (g.target_type === 'historical_low' ? (g.target_value === null || amount(g.target_value)) : amount(g.target_value))
  && (g.target_type === 'historical_low' ? (g.target === null || amount(g.target)) : amount(g.target))
  && (g.learning_days === undefined || isLearningDays(g.learning_days))
  && (g.historical === undefined || isHistoricalStats(g.historical))
  && typeof g.paused === 'boolean' && typeof g.dissolved === 'boolean'
  && Number.isSafeInteger(g.version) && g.version > 0 && date(g.created_at)
  && Array.isArray(g.offers) && g.offers.every(p => isGroupOffer(p) && p.currency === g.currency)
  && Array.isArray(g.events) && g.events.every(e => e && id(e.id) && date(e.created_at)
   && ['claimed','sent','failed'].includes(e.status) && ['goal_reached','dropped_further'].includes(e.kind)
   && e.snapshot && typeof e.snapshot.name === 'string' && e.snapshot.currency === g.currency
   && amount(e.snapshot.target) && amount(e.snapshot.price) && Number.isInteger(e.snapshot.excluded)
   && (e.snapshot.target_type === undefined || (targetTypes as readonly string[]).includes(e.snapshot.target_type))
   && (e.snapshot.historical === undefined || isHistoricalStats(e.snapshot.historical))
   && isGroupOffer({ ...e.snapshot.offer, history: [] }));
}
export function bestGroupOffer(g: ProductGroup) {
 return g.offers.filter(p => p.excluded === null && p.price !== null)
  .sort((a,b) => a.price! - b.price! || a.id.localeCompare(b.id))[0];
}
