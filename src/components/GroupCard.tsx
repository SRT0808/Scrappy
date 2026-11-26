import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, ExternalLink, ImageOff, Layers, Pause, Sparkles, TrendingDown, TriangleAlert } from 'lucide-react';
import { bestGroupOffer, DEFAULT_LEARNING_DAYS, HISTORICAL_MIN_CHECKS, type ProductGroup } from '../lib/groups';
import { cn } from '../lib/utils';
import { formatPrice } from './ProductCard';
import { Badge } from './ui/badge';
import { Button } from './ui/button';

export function GroupCard({ group, onOpen }: { group: ProductGroup; onOpen: () => void }) {
  const [imageFailed, setImageFailed] = useState(false);
  const best = bestGroupOffer(group);
  const image = group.offers.find(p => p.id === group.image_product_id);
  const imageUrl = image?.image_url ?? null;
  const isHistorical = group.target_type === 'historical_low';
  const historical = isHistorical ? group.historical : undefined;
  const learningDays = historical?.learning_days ?? group.learning_days ?? DEFAULT_LEARNING_DAYS;
  const isLearning = isHistorical && !historical?.mature;
  const daysElapsed = Math.min(historical?.days_elapsed ?? 0, learningDays);
  const validChecks = historical?.valid_checks ?? 0;
  const reached = !!best && best.price !== null && group.target !== null && best.price <= group.target;
  const variation = best && best.price !== null && group.reference_price > 0
    ? ((best.price - group.reference_price) / group.reference_price) * 100
    : null;
  const span = group.target !== null ? group.reference_price - group.target : 0;
  const progress = best && best.price !== null && group.target !== null
    ? reached ? 100 : span > 0 ? Math.max(0, Math.min(100, ((group.reference_price - best.price) / span) * 100)) : null
    : null;
  const remaining = !reached && best && best.price !== null && group.target !== null && best.price > group.target ? best.price - group.target : null;
  const excludedCount = group.offers.filter(p => p.excluded).length;
  const dimmed = group.paused || !best;

  return <article aria-labelledby={`group-${group.id}`} className="min-w-0 rounded-xl border border-border bg-card transition-colors hover:border-border-strong motion-safe:duration-150">
    <div className="flex flex-col gap-3 p-3.5 sm:p-4">
      <div className="flex items-start gap-3">
        <div className={cn('flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg', imageUrl && !imageFailed ? 'bg-white/95 p-1 ring-1 ring-inset ring-black/10' : 'bg-muted')}>
          {imageUrl && !imageFailed ? <img src={imageUrl} alt={group.name} loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-contain" onError={() => setImageFailed(true)} />
            : <span className="text-subtle-foreground"><ImageOff aria-hidden="true" className="size-5" strokeWidth={1.5} /><span className="sr-only">Sin imagen</span></span>}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id={`group-${group.id}`} className="line-clamp-2 text-[15px] leading-snug font-medium [overflow-wrap:anywhere]">{group.name}</h2>
          <p className="truncate font-mono text-xs text-subtle-foreground">{best ? `Mejor en ${best.domain}` : 'Sin ofertas válidas'}</p>
        </div>
        <div className="shrink-0 space-y-1 text-right">
          <p className={cn('text-[17px] font-semibold tracking-tight tabular-nums', dimmed ? 'text-muted-foreground' : reached ? 'text-good' : 'text-foreground')}>{formatPrice(best?.price ?? null, group.currency)}</p>
          {variation === null ? <p className="text-xs text-subtle-foreground">Sin lectura</p>
            : <p className={cn('inline-flex items-center gap-0.5 text-xs font-semibold tabular-nums', variation < 0 ? 'text-good' : 'text-muted-foreground')}>
              {variation < 0 ? <ArrowDown aria-hidden="true" className="size-3" strokeWidth={3} /> : variation > 0 ? <ArrowUp aria-hidden="true" className="size-3" strokeWidth={3} /> : null}
              {`${new Intl.NumberFormat('es-PE', { maximumFractionDigits: 1 }).format(Math.abs(variation))} %`}
              <span className="sr-only">{variation < 0 ? ' por debajo de la referencia' : variation > 0 ? ' por encima de la referencia' : ' igual a la referencia'}</span>
            </p>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone="neutral"><Layers aria-hidden="true" />{group.offers.length} tiendas</Badge>
        {group.paused && <Badge tone="neutral"><Pause aria-hidden="true" />Avisos pausados</Badge>}
        {!best && <Badge tone="destructive"><TriangleAlert aria-hidden="true" />Sin precio válido</Badge>}
        {isLearning && <Badge tone="info"><Sparkles aria-hidden="true" />Aprendiendo · {daysElapsed}/{learningDays} días</Badge>}
        {isHistorical && historical?.mature && !reached && <Badge tone="neutral"><TrendingDown aria-hidden="true" />Mínimo histórico</Badge>}
        {reached && <Badge tone="good"><Check aria-hidden="true" strokeWidth={3} />Meta alcanzada</Badge>}
      </div>

      <div className="space-y-1.5">
        <p className="flex flex-wrap justify-between gap-x-2 text-xs tabular-nums">
          <span className="text-muted-foreground">{isHistorical ? 'Meta dinámica' : 'Meta común'}</span>
          <span>{isLearning ? `Aprendiendo (${validChecks}/${HISTORICAL_MIN_CHECKS} lect.)` : formatPrice(group.target, group.currency)}{group.target_type === 'percent' && group.target_value !== null ? ` (−${group.target_value} %)` : ''}</span>
        </p>
        {isLearning ? <p className="text-xs text-subtle-foreground tabular-nums">Recopilando historial ({daysElapsed}/{learningDays} días · {validChecks}/{HISTORICAL_MIN_CHECKS} lecturas).</p>
          : progress !== null ? <div role="progressbar" aria-label={`Progreso hacia la meta común de ${group.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress)} className="h-1 overflow-hidden rounded-full bg-muted"><div className={cn('h-full rounded-full', reached ? 'bg-good' : 'bg-foreground')} style={{ width: `${progress}%` }} /></div>
          : <p className="text-xs text-subtle-foreground">Sin datos para calcular el progreso.</p>}
        {isHistorical && historical?.mature && historical.historical_min !== null && historical.historical_median !== null && (
          <p className="text-xs text-subtle-foreground tabular-nums">Mín. {formatPrice(historical.historical_min, group.currency)} · Med. {formatPrice(historical.historical_median, group.currency)}</p>
        )}
        {remaining !== null && <p className="text-xs text-muted-foreground tabular-nums">Faltan {formatPrice(remaining, group.currency)} para tu meta</p>}
      </div>

      <p className="text-xs leading-relaxed text-subtle-foreground">
        {excludedCount > 0 ? `${excludedCount} ${excludedCount === 1 ? 'oferta excluida' : 'ofertas excluidas'} de la comparación actual.` : 'Comparando todas las tiendas verificadas.'}
      </p>

      <div className="grid grid-cols-2 gap-2">
        <Button size="sm" variant="outline" onClick={onOpen} className={cn(!best && 'col-span-2')} aria-label={`Ver grupo ${group.name}`}>Ver grupo</Button>
        {best && <a href={best.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 text-[13px] font-medium text-muted-foreground transition-colors outline-none hover:bg-elevated hover:text-foreground focus-visible:focus-ring" aria-label={`Abrir mejor oferta de ${group.name}`}>Mejor tienda <ExternalLink aria-hidden="true" className="size-3.5" /></a>}
      </div>
    </div>
  </article>;
}
