import { useId } from 'react';
import { Area, AreaChart, YAxis } from 'recharts';
import type { ProductSummary } from '../lib/products';

export default function ProductSparkline({ history }: { history: ProductSummary['history'] }) {
  const gradientId = useId().replace(/:/g, '');
  const prices = history.map(point => point.price);
  const first = prices[0] ?? 0;
  const last = prices[prices.length - 1] ?? first;
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const stroke = last < first ? 'var(--color-good)' : last > first ? 'var(--color-warn)' : 'var(--color-muted-foreground)';
  const domain: [number | 'dataMin', number | 'dataMax'] = min === max
    ? [min === 0 ? 0 : min * 0.98, max === 0 ? 1 : max * 1.02]
    : ['dataMin', 'dataMax'];
  const lastIndex = history.length - 1;

  return <AreaChart responsive style={{ width: '100%', height: '100%' }} data={history} accessibilityLayer={false} margin={{ top: 5, bottom: 4, left: 3, right: 5 }}>
    <defs>
      <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={stroke} stopOpacity={0.22} />
        <stop offset="100%" stopColor={stroke} stopOpacity={0.0} />
      </linearGradient>
    </defs>
    <YAxis hide domain={domain} />
    <Area
      type="linear"
      dataKey="price"
      stroke={stroke}
      strokeWidth={1.5}
      fill={`url(#${gradientId})`}
      isAnimationActive={false}
      dot={props => props.index === lastIndex && typeof props.cx === 'number' && typeof props.cy === 'number'
        ? <circle key={props.index} cx={props.cx} cy={props.cy} r={2} fill={stroke} />
        : null}
    />
  </AreaChart>;
}
