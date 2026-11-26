import { useState, type FormEvent } from 'react';
import { DEFAULT_LEARNING_DAYS, groupEditTarget, HISTORICAL_MIN_CHECKS, learningDaysOptions, validGroupEdit, type GroupEdit, type LearningDays, type TargetType } from '../lib/groups';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { selectClass } from './ui/select';
import { formatPrice } from './ProductCard';

type Base = {
  id: string;
  name: string;
  currency: string;
  image_url: string | null;
  reference_price: number;
  target_type: TargetType;
  target_value: number | null;
  learning_days?: LearningDays;
  price: number | null;
  excluded: string | null;
};

function offerOptionLabels(offers: Base[]) {
  const counts = new Map<string, number>();
  for (const o of offers) counts.set(o.name, (counts.get(o.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(offers.map(o => {
    if ((counts.get(o.name) ?? 0) > 1) {
      const n = (seen.get(o.name) ?? 0) + 1;
      seen.set(o.name, n);
      return [o.id, `${o.name} #${n}`];
    }
    return [o.id, o.name];
  }));
}

export function GroupEditor({ offers, initial, busy, error, creating, onSave, onCancel }: {
  offers: Base[];
  initial?: GroupEdit;
  busy: boolean;
  error: string;
  creating?: boolean;
  onSave: (edit: GroupEdit) => void;
  onCancel: () => void;
}) {
  const [base, setBase] = useState(offers[0]?.id ?? '');
  const fromOffer = (p: Base): GroupEdit => ({
    name: p.name,
    reference_price: String(p.reference_price),
    target_type: p.target_type,
    target_value: p.target_type === 'historical_low' ? '' : String(p.target_value ?? ''),
    learning_days: p.learning_days ?? DEFAULT_LEARNING_DAYS,
    image_product_id: p.id,
  });
  const [edit, setEdit] = useState<GroupEdit>(() => initial ?? fromOffer(offers[0]));
  const [confirmed, setConfirmed] = useState(false);
  const labels = offerOptionLabels(offers);
  const valid = validGroupEdit(edit);
  const target = valid ? groupEditTarget(edit) : null;
  const met = target !== null && offers.some(p => !p.excluded && p.price !== null && p.price <= target);
  const field = cn('mt-2', selectClass);
  const learningDays = edit.learning_days ?? DEFAULT_LEARNING_DAYS;

  function save(event: FormEvent) {
    event.preventDefault();
    if (valid && (!creating || confirmed)) onSave(edit);
  }

  return <form aria-label={creating ? 'Crear grupo' : 'Editar grupo'} onSubmit={save} className="space-y-5 rounded-xl border border-border bg-card p-5 sm:p-6">
    <h2 className="text-[17px] font-semibold">{creating ? 'Un producto, varias tiendas' : 'Meta y presentación del grupo'}</h2>
    {creating && <>
      <p className="text-sm text-muted-foreground">Confirma que todas las ofertas tienen la misma fórmula, presentación y cantidad. Los combos se comparan desde Canastas.</p>
      <label className="block text-sm">Usar como punto de partida<select className={field} value={base} disabled={busy} onChange={e => { setBase(e.target.value); setEdit(fromOffer(offers.find(p => p.id === e.target.value)!)); }}>{offers.map(p => <option key={p.id} value={p.id}>{labels.get(p.id)}</option>)}</select></label>
    </>}
    <label className="block text-sm">Nombre del grupo<Input className="mt-2" required maxLength={300} value={edit.name} disabled={busy} onChange={e => setEdit({ ...edit, name: e.target.value })} /></label>
    <label className="block text-sm">Imagen de la oferta<select className={field} value={edit.image_product_id} disabled={busy} onChange={e => setEdit({ ...edit, image_product_id: e.target.value })}>{offers.map(p => <option key={p.id} value={p.id}>{labels.get(p.id)}</option>)}</select></label>
    <div className="grid gap-5 sm:grid-cols-2">
      <label className="block min-w-0 text-sm">Referencia común ({offers[0].currency})<Input className="mt-2" inputMode="decimal" required value={edit.reference_price} disabled={busy} onChange={e => setEdit({ ...edit, reference_price: e.target.value.replace(',', '.') })} /></label>
      <label className="block min-w-0 text-sm">Definir meta como<select className={field} value={edit.target_type} disabled={busy} onChange={e => setEdit({ ...edit, target_type: e.target.value as TargetType, target_value: '', learning_days: edit.learning_days ?? DEFAULT_LEARNING_DAYS })}><option value="price">Monto máximo</option><option value="percent">Descuento sobre referencia común</option><option value="historical_low">Mínimo histórico</option></select></label>
    </div>
    {edit.target_type === 'historical_low' ? <>
      <label className="block text-sm">Ventana de aprendizaje<select className={field} value={learningDays} disabled={busy} onChange={e => setEdit({ ...edit, learning_days: Number(e.target.value) as LearningDays })}>{learningDaysOptions.map(days => <option key={days} value={days}>{days} días</option>)}</select></label>
      <p className="text-sm font-medium">Meta dinámica automática</p>
      <p className="text-sm text-muted-foreground">Avisa cuando la mejor oferta iguale o baje del mínimo histórico combinado y sea al menos 5 % menor que la mediana. Requiere al menos {learningDays} días y {HISTORICAL_MIN_CHECKS} lecturas válidas entre las tiendas del grupo.</p>
    </> : <>
      <label className="block text-sm">{edit.target_type === 'price' ? 'Monto objetivo' : 'Descuento deseado (%)'}<Input className="mt-2" inputMode="decimal" required value={edit.target_value ?? ''} disabled={busy} onChange={e => setEdit({ ...edit, target_value: e.target.value.replace(',', '.') })} /></label>
      <p className="text-sm font-medium tabular-nums">Meta común: {target === null ? 'Completa los datos' : formatPrice(target, offers[0].currency)}{valid && edit.target_type === 'price' ? ` · ${((1 - target! / Number(edit.reference_price)) * 100).toFixed(2)} % frente a referencia` : ''}</p>
      <p className="text-sm text-muted-foreground">Al editar la referencia conservamos {edit.target_type === 'percent' ? 'el porcentaje y recalculamos el monto' : 'el monto y recalculamos el porcentaje'}. Las metas individuales quedan guardadas para cuando separes las ofertas.</p>
    </>}
    {met && <p className="rounded-xl border border-good/30 bg-good/8 px-3.5 py-3 text-sm">Una oferta ya cumple esta meta. Crear el grupo o cambiar el monto objetivo permite un aviso en la próxima evaluación programada.</p>}
    {creating && <label className="flex items-start gap-3 text-sm"><input className="mt-1 size-5 shrink-0 accent-emerald-500" type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />Confirmo que son exactamente el mismo producto, presentación y cantidad.</label>}
    {error && <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-sm leading-relaxed text-foreground empty:sr-only">{error}</p>}
    <div className="flex flex-wrap gap-3"><Button disabled={busy || !valid || (!!creating && !confirmed)}>{busy ? 'Guardando…' : creating ? 'Crear grupo' : 'Guardar cambios'}</Button><Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancelar</Button></div>
  </form>;
}
