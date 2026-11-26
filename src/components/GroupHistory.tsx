import { useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ProductGroup } from '../lib/groups';
import { formatPrice } from './ProductCard';
import { Button } from './ui/button';

const colors = [1, 2, 3, 4, 5, 6].map(n => `var(--color-chart-${n})`);

function buildOfferLabels(offers: ProductGroup['offers']): Map<string, string> {
  const counts = new Map<string, number>();
  for (const offer of offers) counts.set(offer.domain, (counts.get(offer.domain) ?? 0) + 1);
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const offer of offers) {
    if ((counts.get(offer.domain) ?? 0) > 1) {
      const idx = (seen.get(offer.domain) ?? 0) + 1;
      seen.set(offer.domain, idx);
      labels.set(offer.id, `${offer.domain} #${idx}`);
    } else {
      labels.set(offer.id, offer.domain);
    }
  }
  return labels;
}

export default function GroupHistory({ group }: { group: ProductGroup }) {
  const [hidden, setHidden] = useState<string[]>([]);
  const [range, setRange] = useState('all');
  const labels = useMemo(() => buildOfferLabels(group.offers), [group.offers]);
  const cutoff = range === 'all' ? -Infinity : Date.now() - Number(range) * 86400000;

  // Build unified sorted chartData and contiguous non-null runs per offer so Recharts
  // reliably renders every checked store while preserving gaps where price === null.
  const { chartData, runs, hasPoints } = useMemo(() => {
    const visibleOffers = group.offers.filter(p => !hidden.includes(p.id));
    const rowsByTime = new Map<number, Record<string, number>>();
    const allRuns: { key: string; offerId: string; label: string; color: string; dash?: string; showDots: boolean }[] = [];

    for (const offer of visibleOffers) {
      const offerIndex = group.offers.findIndex(o => o.id === offer.id);
      const color = colors[offerIndex % colors.length];
      const dash = offerIndex < colors.length ? undefined : `${2 + Math.floor(offerIndex / colors.length) * 2} 3`;
      const filtered = offer.history
        .map(h => ({ time: Date.parse(h.time), price: h.price }))
        .filter(h => Number.isFinite(h.time) && h.time >= cutoff)
        .sort((a, b) => a.time - b.time);

      const validCount = filtered.filter(h => h.price !== null).length;
      let runIdx = 0;
      let currentKey: string | null = null;
      let currentHasData = false;

      for (const point of filtered) {
        if (point.price === null) {
          if (currentHasData) {
            runIdx += 1;
            currentKey = null;
            currentHasData = false;
          }
          continue;
        }
        if (!currentKey) {
          currentKey = `${offer.id}__${runIdx}`;
          allRuns.push({
            key: currentKey,
            offerId: offer.id,
            label: labels.get(offer.id) ?? offer.domain,
            color,
            dash,
            showDots: validCount < 15,
          });
        }
        currentHasData = true;
        const row = rowsByTime.get(point.time) ?? { time: point.time };
        row[currentKey] = point.price;
        rowsByTime.set(point.time, row);
      }
    }

    const sorted = Array.from(rowsByTime.values()).sort((a, b) => a.time - b.time);
    return { chartData: sorted, runs: allRuns, hasPoints: sorted.length > 0 };
  }, [group.offers, hidden, cutoff, labels]);

  return <section className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-6">
    <h2 className="text-[17px] font-semibold">Historial por tienda</h2>
    <div className="my-4 flex flex-wrap gap-2" aria-label="Rango del grupo">
      {['7', '30', '90', 'all'].map(r => <Button key={r} size="sm" variant={range === r ? 'default' : 'outline'} aria-pressed={range === r} onClick={() => setRange(r)}>{r === 'all' ? 'Todo' : `${r} días`}</Button>)}
    </div>
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {group.offers.map((p, i) => {
        const color = colors[i % colors.length];
        const checked = !hidden.includes(p.id);
        return <label key={p.id} className="flex min-w-0 cursor-pointer items-center gap-2 text-sm [overflow-wrap:anywhere]">
          <input type="checkbox" checked={checked} onChange={e => setHidden(e.target.checked ? hidden.filter(id => id !== p.id) : [...hidden, p.id])} />
          <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: color, opacity: checked ? 1 : 0.35 }} />
          <span className={checked ? 'text-foreground' : 'text-muted-foreground line-through'}>{labels.get(p.id) ?? p.domain}</span>
        </label>;
      })}
    </div>
    {hasPoints ? <div role="img" aria-label="Historial de cada tienda y meta común actual" className="mt-5 h-72 min-w-0">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <LineChart data={chartData} margin={{ top: 12, right: 12, bottom: 8, left: 0 }} accessibilityLayer>
          <CartesianGrid stroke="var(--color-border)" vertical={false} />
          <XAxis
            dataKey="time"
            type="number"
            domain={['dataMin', 'dataMax']}
            padding={{ left: 12, right: 12 }}
            tickFormatter={v => new Date(v).toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })}
            tick={{ fill: 'var(--color-subtle-foreground)', fontSize: 11, fontFamily: 'var(--font-mono)' }}
            tickLine={false}
            axisLine={{ stroke: 'var(--color-border)' }}
            minTickGap={40}
          />
          <YAxis
            width={56}
            domain={['auto', 'auto']}
            tick={{ fill: 'var(--color-subtle-foreground)', fontSize: 11, fontFamily: 'var(--font-mono)' }}
            tickLine={false}
            axisLine={false}
            tickFormatter={v => new Intl.NumberFormat('es-PE', { notation: 'compact' }).format(Number(v))}
          />
          <Tooltip
            labelFormatter={v => new Date(Number(v)).toLocaleString('es-PE')}
            formatter={(v, name) => [formatPrice(Number(v), group.currency), String(name)]}
            contentStyle={{ background: 'var(--color-elevated)', borderColor: 'var(--color-border-strong)', borderRadius: 10, fontSize: 13, fontVariantNumeric: 'tabular-nums' }}
          />
          {group.target !== null && <ReferenceLine y={group.target} stroke="var(--color-good)" strokeDasharray="5 4" ifOverflow="extendDomain" label={{ value: group.target_type === 'historical_low' ? 'Meta dinámica' : 'Meta', position: 'insideBottomLeft', fill: 'var(--color-good)', fontSize: 11 }} />}
          {runs.map(run => <Line
            key={run.key}
            dataKey={run.key}
            name={run.label}
            type="linear"
            stroke={run.color}
            strokeWidth={2}
            strokeDasharray={run.dash}
            dot={run.showDots ? { r: 2.5, fill: run.color, strokeWidth: 0 } : false}
            activeDot={{ r: 4 }}
            connectNulls
            isAnimationActive={false}
          />)}
        </LineChart>
      </ResponsiveContainer>
    </div> : <p className="py-8 text-sm text-muted-foreground">Sin lecturas para las tiendas y el rango seleccionados.</p>}
    <p className="mt-4 text-xs leading-relaxed text-subtle-foreground">Cada línea conserva su historial anterior al grupo. Los fallos cortan la línea; no son precios cero. {group.target_type === 'historical_low' && group.target === null ? 'La meta dinámica aparecerá cuando se complete la ventana de aprendizaje.' : 'La línea discontinua verde muestra la meta actual, no metas históricas.'}</p>
  </section>;
}
