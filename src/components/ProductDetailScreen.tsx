import { AddProduct } from './AddProduct';
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, RefreshCw, Sparkles } from 'lucide-react';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { formatPrice } from './ProductCard';
import { DEFAULT_LEARNING_DAYS, HISTORICAL_MIN_CHECKS, learningDaysOptions, productAction, productMetrics, requestDetail, percentageTarget, type LearningDays, type ProductDetail, type ProductEdit, type HistoryRange } from '../lib/products';
import { historyRanges, validProductEdit } from '../../lib/detail-contract';
import { intervals } from '../../lib/product-contract';
import type { ProductGroup } from '../lib/groups';
import type { List } from '../lib/lists';
import { selectClass as baseSelectClass } from './ui/select';
import { cn } from '../lib/utils';
import { Skeleton } from './ui/skeleton';

const ProductHistory = lazy(() => import('./ProductHistory'));
const selectClass = cn('mt-1.5', baseSelectClass);
const statuses = { active: 'Activo', paused: 'Pausado', error: 'Error', pending_confirmation: 'Por confirmar' };
const extractorLabels: Record<string, string> = {
  json_ld: 'Datos estructurados',
  meta_microdata: 'Metadatos',
  heuristic: 'Precio visible',
  recipe: 'Selector CSS',
  adaptive: 'Selector recuperado',
};
type Props = { group?: ProductGroup; onGroup?: () => void; id: string; lists: List[]; onBack: () => void; onDeleted: () => void; onExpired: (message: string) => void };

export function ProductDetailScreen({ id, lists, onBack, onDeleted, onExpired, group, onGroup }: Props) {
  const [repairing, setRepairing] = useState(false);
  const [detail, setDetail] = useState<ProductDetail | null>(null);
  const [range, setRange] = useState<HistoryRange>('30');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [edit, setEdit] = useState<ProductEdit | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [reviewQueued, setReviewQueued] = useState<string | null | undefined>(undefined);
  const submitting = useRef(false);
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const title = useRef<HTMLHeadingElement>(null);
  const editNameInput = useRef<HTMLInputElement>(null);
  const editFormRef = useRef<HTMLFormElement>(null);
  const deleteBoxRef = useRef<HTMLDivElement>(null);
  const deleteConfirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    if (edit) {
      editFormRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      editNameInput.current?.focus();
    }
  }, [edit !== null]);
  useEffect(() => {
    if (deleting) {
      deleteBoxRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      deleteConfirmRef.current?.focus();
    }
  }, [deleting]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    requestDetail(id, range, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setDetail(data);
      document.title = `Scrappy · ${data.product.name || data.product.domain}`;
      setReviewQueued(current => current !== undefined && current !== data.product.last_checked_at ? undefined : current);
    }).catch((failure: { status: number; message: string }) => {
      if (controller.signal.aborted) return;
      if (failure.status === 401) expired.current(failure.message); else setError(failure.message);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [id, range, refresh]);

  async function act(action: 'edit' | 'pause' | 'resume' | 'delete' | 'review') {
    if (submitting.current || !detail) return;
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try {
      await productAction(id, action, edit ?? undefined);
      if (action === 'delete') { onDeleted(); return; }
      if (action === 'review') {
        setReviewQueued(detail.product.last_checked_at);
        setNotice('Revisión solicitada. Pulsa Actualizar detalle en unos momentos para consultar el resultado.');
      } else {
        setEdit(null); setNotice(action === 'pause' ? 'Revisiones pausadas.' : action === 'resume' ? 'Producto reanudado.' : 'Cambios guardados.');
        setRefresh(value => value + 1);
      }
    } catch (failure) {
      const e = failure as { status: number; message: string };
      if (e.status === 401) expired.current(e.message); else setError(e.message);
    } finally { submitting.current = false; setBusy(false); }
  }

  function beginEdit() {
    if (!detail) return;
    const p = detail.product;
    setEdit({ name: p.name || p.domain, reference_price: String(p.reference_price ?? ''),
      target_type: p.target_type ?? 'price',
      target_value: p.target_type === 'historical_low' ? '' : String((p.target_type === 'percent' ? p.target_percent : p.target_price) ?? ''),
      learning_days: p.learning_days ?? DEFAULT_LEARNING_DAYS,
      check_interval_hours: p.check_interval_hours });
    setDeleting(false); setError('');
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (!validProductEdit(edit)) { setError('Revisa el nombre, referencia positiva, meta e intervalo.'); return; }
    void act('edit');
  }
  const p = detail?.product;
  const metrics = p ? productMetrics(p) : null;
  const stats = detail?.statistics;
  let equivalent = '';
  if (edit?.target_type === 'percent' && edit.target_value && validProductEdit(edit)) equivalent = percentageTarget(edit.reference_price, edit.target_value);
  const effectiveTargetType = group ? group.target_type : p?.target_type;
  const isHistoricalMode = effectiveTargetType === 'historical_low';
  const effectiveHistorical = group ? (group.target_type === 'historical_low' ? group.historical : undefined) : (p?.target_type === 'historical_low' ? p.historical : undefined);
  const effectiveLearningDays = effectiveHistorical?.learning_days ?? (group ? group.learning_days : p?.learning_days) ?? DEFAULT_LEARNING_DAYS;
  const isLearning = isHistoricalMode && !effectiveHistorical?.mature;
  const daysElapsed = Math.min(effectiveHistorical?.days_elapsed ?? 0, effectiveLearningDays);
  const validChecks = effectiveHistorical?.valid_checks ?? 0;
  const targetReached = group
    ? p?.last_price !== null && p?.last_price !== undefined && group.target !== null && p.last_price <= group.target
    : !!metrics?.reached;

  if (repairing && p) return <AddProduct lists={[]} repair={{ id, name: p.name || p.domain, currency: p.currency }} onExpired={onExpired} onClose={() => setRepairing(false)} onCloseLabel="Volver al producto" onSaved={() => { setRepairing(false); setRefresh(n => n+1); setNotice('Enlace reparado; historial y metas conservados.'); }} />;

  return <section aria-labelledby="detail-title" aria-busy={loading || busy} className="mx-auto w-full min-w-0 max-w-7xl self-start">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Button variant="ghost" size="sm" className="-ml-3" onClick={onBack} disabled={busy}><ArrowLeft aria-hidden="true" />Volver a Productos</Button>
      <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => setRefresh(value => value + 1)}><RefreshCw aria-hidden="true" />Actualizar detalle</Button>
    </div>
    <div className="mt-5 mb-6 min-w-0">
      <p className="mb-1.5 font-mono text-xs text-subtle-foreground">Detalle de producto</p>
      <h1 ref={title} tabIndex={-1} id="detail-title" className="text-[28px] leading-tight font-semibold tracking-tight outline-none [overflow-wrap:anywhere]">{p?.name || p?.domain || 'Tu producto'}</h1>
      {p && <p className="mt-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">{p.domain} · {statuses[p.status]} · cada {p.check_interval_hours} h</p>}
    </div>
    {error && <p role="alert" className="mb-4 rounded-xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-sm leading-relaxed text-foreground empty:sr-only">{error}</p>}
    <p role="status" className="mb-4 text-sm text-muted-foreground empty:sr-only">{loading ? 'Cargando detalle…' : notice}</p>
    {!detail && loading && <div aria-hidden="true" className="mt-6 space-y-4"><Skeleton className="h-10 w-2/3" /><Skeleton className="h-72 rounded-xl" /><div className="grid grid-cols-3 gap-3"><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /></div></div>}
    {detail && p && stats && <>
      {group&&<aside className="mt-5 space-y-3 rounded-xl border border-border-strong bg-elevated p-4 text-sm"><p>La meta y referencia se gestionan en {group.name}. La meta individual anterior queda guardada. Para eliminar esta oferta, retírala primero del grupo; las reglas de canastas se conservan.</p><Button variant="outline" onClick={onGroup}>Volver a la meta común</Button></aside>}
      <div className="mt-6 grid min-w-0 gap-4 rounded-xl border border-border bg-card p-5 sm:grid-cols-3">
        <div><p className="text-xs text-muted-foreground">Último precio conocido</p><p className="mt-2 text-[28px] leading-tight font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere]">{formatPrice(p.last_price, p.currency)}</p></div>
        <div>
          <p className="text-xs text-muted-foreground">{group ? (isHistoricalMode ? 'Meta dinámica del grupo' : 'Meta común del grupo') : (isHistoricalMode ? 'Meta dinámica' : 'Tu meta')}{targetReached ? ' · alcanzada' : ''}</p>
          {isLearning ? <>
            <div className="mt-2"><Badge tone="info"><Sparkles aria-hidden="true" />Aprendiendo · {daysElapsed}/{effectiveLearningDays} días</Badge></div>
            <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">{validChecks}/{HISTORICAL_MIN_CHECKS} lecturas válidas</p>
          </> : <>
            <p className="mt-2 text-lg tabular-nums [overflow-wrap:anywhere]">{formatPrice(group ? group.target : metrics?.target ?? null, p.currency)}</p>
            {isHistoricalMode && effectiveHistorical?.mature && effectiveHistorical.historical_min !== null && effectiveHistorical.historical_median !== null && (
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">Mín. {formatPrice(effectiveHistorical.historical_min, p.currency)} · Med. {formatPrice(effectiveHistorical.historical_median, p.currency)}</p>
            )}
          </>}
        </div>
        <div><p className="text-xs text-muted-foreground">Referencia</p><p className="mt-2 text-lg tabular-nums [overflow-wrap:anywhere]">{formatPrice(group?.reference_price ?? p.reference_price, p.currency)}</p></div>
      </div>
      <div className="mt-6 flex flex-wrap gap-3">
        <Button variant="outline" disabled={busy || loading} onClick={() => setRepairing(true)}>Reparar enlace</Button>
        <Button variant={edit ? 'default' : 'outline'} disabled={busy || loading || p.status === 'pending_confirmation'} onClick={() => edit ? setEdit(null) : beginEdit()}>Editar</Button>
        <Button variant="outline" disabled={busy || loading || p.status === 'pending_confirmation'} onClick={() => void act(p.status === 'paused' ? 'resume' : 'pause')}>{p.status === 'paused' ? 'Reanudar' : 'Pausar'}</Button>
        <Button disabled={busy || loading || !['active', 'error'].includes(p.status) || reviewQueued !== undefined} onClick={() => void act('review')}>Revisar ahora</Button>
        <Button variant="outline" disabled={busy || loading || !!group} onClick={() => { setDeleting(true); setEdit(null); }}>Eliminar</Button>
        <Button variant="outline" asChild><a href={p.url} target="_blank" rel="noopener noreferrer">Abrir tienda ↗</a></Button>
      </div>
      {reviewQueued !== undefined && <p className="mt-3 text-xs text-muted-foreground">Revisión pendiente de resultado. Si falla, actualiza el historial antes de reintentar. <button type="button" className="rounded-sm text-foreground underline decoration-border-strong underline-offset-4 outline-none hover:decoration-foreground focus-visible:focus-ring disabled:opacity-50" disabled={busy || loading} onClick={() => setReviewQueued(undefined)}>Permitir otro intento</button></p>}
      {deleting && <div ref={deleteBoxRef} role="group" aria-label="Confirmar eliminación" className="mt-5 rounded-xl border border-destructive/40 bg-destructive/5 p-5"><p className="text-sm">Se eliminarán el producto y todo su historial de precios.</p><div className="mt-4 flex flex-wrap gap-3"><Button ref={deleteConfirmRef} variant="destructive" disabled={busy} onClick={() => void act('delete')}>Eliminar definitivamente</Button><Button variant="outline" disabled={busy} onClick={() => setDeleting(false)}>Cancelar</Button></div></div>}
      {edit && <form ref={editFormRef} onSubmit={save} aria-label="Editar producto" className="mt-5 grid min-w-0 max-w-4xl gap-5 rounded-xl border border-border-strong bg-card p-5 sm:grid-cols-2">
        <label className="min-w-0 text-sm">Nombre<Input ref={editNameInput} className="mt-2" value={edit.name} disabled={busy} required maxLength={300} onChange={e => setEdit({ ...edit, name: e.target.value })} /></label>
        <label className="min-w-0 text-sm">Precio de referencia ({p.currency})<Input className="mt-2" inputMode="decimal" value={edit.reference_price} disabled={busy||!!group} required onChange={e => setEdit({ ...edit, reference_price: e.target.value.replace(',', '.') })} /></label>
        <label className="min-w-0 text-sm">Tipo de meta<select className={selectClass} value={edit.target_type} disabled={busy||!!group} onChange={e => setEdit({ ...edit, target_type: e.target.value as ProductEdit['target_type'], target_value: '', learning_days: edit.learning_days ?? DEFAULT_LEARNING_DAYS })}><option value="price">Precio máximo</option><option value="percent">Descuento porcentual</option><option value="historical_low">Mínimo histórico</option></select></label>
        {edit.target_type === 'historical_low' ? <label className="min-w-0 text-sm">Ventana de aprendizaje<select className={selectClass} value={edit.learning_days ?? DEFAULT_LEARNING_DAYS} disabled={busy||!!group} onChange={e => setEdit({ ...edit, learning_days: Number(e.target.value) as LearningDays })}>{learningDaysOptions.map(days => <option key={days} value={days}>{days} días</option>)}</select></label>
          : <label className="min-w-0 text-sm">{edit.target_type === 'percent' ? 'Descuento (%)' : `Precio meta (${p.currency})`}<Input className="mt-2" inputMode="decimal" value={edit.target_value ?? ''} disabled={busy||!!group} required onChange={e => setEdit({ ...edit, target_value: e.target.value.replace(',', '.') })} />{equivalent && <span className="mt-1.5 block text-xs text-muted-foreground tabular-nums">Equivale a {formatPrice(Number(equivalent), p.currency)}</span>}</label>}
        {edit.target_type === 'historical_low' && <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2">Avisa cuando el precio iguale o baje del mínimo histórico y sea al menos 5 % menor que la mediana. Requiere al menos {edit.learning_days ?? DEFAULT_LEARNING_DAYS} días y {HISTORICAL_MIN_CHECKS} lecturas válidas antes de activar avisos.</p>}
        <label className="min-w-0 text-sm">Intervalo<select className={selectClass} value={edit.check_interval_hours} disabled={busy} onChange={e => setEdit({ ...edit, check_interval_hours: Number(e.target.value) })}>{intervals.map(hours => <option key={hours} value={hours}>Cada {hours} horas</option>)}</select></label>
        <div className="flex flex-wrap gap-3 sm:col-span-2"><Button type="submit" disabled={busy}>Guardar cambios</Button><Button type="button" variant="outline" disabled={busy} onClick={() => setEdit(null)}>Cancelar edición</Button></div>
      </form>}
      <div className="mt-6 grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-6">
        <h2 className="text-[17px] font-semibold">Historial de precios</h2>
        <div aria-label="Rango del historial" className="mt-4 flex flex-wrap gap-2">{historyRanges.map(value => <Button key={value} variant={range === value ? 'default' : 'outline'} aria-pressed={range === value} disabled={busy || loading} onClick={() => setRange(value)}>{value === 'all' ? 'Todo' : `${value} días`}</Button>)}</div>
        {detail.history.length ? <div role="img" aria-label={`Historial con ${detail.history.length} precios válidos, meta y referencia`} className="mt-5 h-64 min-w-0"><Suspense fallback={<><Skeleton className="h-full" /><p className="sr-only">Cargando gráfico…</p></>}><ProductHistory detail={group?{...detail,product:{...p,reference_price:group.reference_price,target_type:group.target_type,target_price:group.target,target_percent:group.target_type==='percent'?group.target_value:null,learning_days:group.learning_days,historical:group.historical}}:detail} /></Suspense></div>
          : <p className="py-10 text-sm text-muted-foreground">No hay precios válidos en este rango. Prueba «Todo» o solicita una revisión.</p>}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-0.5 w-4 rounded-full bg-[var(--color-chart-1)]" />Precio</span>
          {!isLearning && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-0 w-4 border-t-2 border-dashed border-good" />{isHistoricalMode ? 'Meta dinámica' : 'Meta'}</span>}
          <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-0 w-4 border-t-2 border-dashed border-subtle-foreground" />Referencia</span>
        </div>
      </div>
      <div className="min-w-0 rounded-xl border border-border bg-card p-5">
        <h2 className="text-[17px] font-semibold">Estadísticas históricas</h2><p className="mt-2 text-xs text-muted-foreground">{stats.count} lecturas válidas de {p.currency || 'moneda sin confirmar'} · todo el historial</p>
        <dl className="mt-5 grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-3 xl:grid-cols-1">{([['Mínimo', stats.min], ['Máximo', stats.max], ['Promedio', stats.average]] as const).map(([label, value]) => <div key={label}><dt className="text-xs text-subtle-foreground">{label}</dt><dd className="mt-1 text-[17px] font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere]">{value === null ? <><span aria-hidden="true" className="text-subtle-foreground">—</span><span className="sr-only">Sin datos</span></> : formatPrice(value, p.currency)}</dd></div>)}</dl>
        <p className="mt-5 text-sm text-muted-foreground">Tendencia del descuento: {stats.discount_change === null ? 'se necesitan dos lecturas y una referencia positiva.' : `${stats.discount_change > 0 ? '+' : ''}${new Intl.NumberFormat('es-PE', { maximumFractionDigits: 1 }).format(stats.discount_change)} puntos porcentuales desde la primera lectura.`}</p>
      </div>
      </div>
      <div className="mt-8"><h2 className="text-[17px] font-semibold">Últimas revisiones</h2><p className="mt-2 text-xs text-muted-foreground">Los intentos fallidos y lecturas de otras monedas no cuentan en las estadísticas.</p>
        {detail.reviews.length ? <ol className="mt-5 divide-y divide-border">{detail.reviews.map(review => <li key={review.id} className="flex min-w-0 flex-wrap justify-between gap-2 py-4 text-sm"><div className="min-w-0"><time dateTime={review.checked_at} className="text-muted-foreground">{new Intl.DateTimeFormat('es-PE', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(review.checked_at))}</time><p className="mt-1 [overflow-wrap:anywhere]">{review.ok ? 'Lectura válida' : `Lectura fallida${review.error_code ? ` · ${review.error_code}` : ''}`}{review.method ? ` · ${extractorLabels[review.method] ?? review.method}` : ''}</p></div><span className="tabular-nums [overflow-wrap:anywhere]">{formatPrice(review.price, review.currency)}</span></li>)}</ol> : <p className="mt-4 text-sm text-muted-foreground">Todavía no hay revisiones.</p>}
      </div>
    </>}
  </section>;
}
