import React from 'react';

interface ChartPayload {
  type?: unknown;
  title?: unknown;
  source?: unknown;
  unit?: unknown;
  labels?: unknown;
  values?: unknown;
}

interface ValidChart {
  type: 'bar';
  title: string;
  source: string;
  unit: string;
  labels: string[];
  values: number[];
}

const MAX_POINTS = 12;
const MAX_ABSOLUTE_VALUE = 1_000_000_000;

function parseChartPayload(raw: string): ValidChart | null {
  let payload: ChartPayload;
  try {
    payload = JSON.parse(raw) as ChartPayload;
  } catch {
    return null;
  }

  if (payload.type !== 'bar' || typeof payload.title !== 'string' || !payload.title.trim()) return null;
  if (typeof payload.source !== 'string' || !payload.source.trim()) return null;
  if (!Array.isArray(payload.labels) || !Array.isArray(payload.values)) return null;
  if (payload.labels.length === 0 || payload.labels.length > MAX_POINTS || payload.labels.length !== payload.values.length) return null;

  const labels = payload.labels.map((label) => (typeof label === 'string' ? label.trim() : ''));
  const values = payload.values.map((value) => (typeof value === 'number' ? value : Number.NaN));
  if (labels.some((label) => !label) || values.some((value) => !Number.isFinite(value) || Math.abs(value) > MAX_ABSOLUTE_VALUE)) return null;

  return {
    type: 'bar',
    title: payload.title.trim(),
    source: payload.source.trim(),
    unit: typeof payload.unit === 'string' ? payload.unit.trim() : '',
    labels,
    values,
  };
}

function ChartFallback({ reason = '图表数据缺少可信来源或格式不完整，已降级为文字提示。' }: { reason?: string }) {
  return (
    <div className="chatcore-chart-fallback" data-testid="chatcore-chart-fallback" role="note">
      {reason}
    </div>
  );
}

export default function ChatChartBlock({ raw }: { raw: string }) {
  const chart = parseChartPayload(raw);
  if (!chart) return <ChartFallback />;

  const max = Math.max(...chart.values.map((value) => Math.abs(value)), 1);
  const baseline = 190;
  const chartHeight = 145;
  const chartWidth = 600;
  const slotWidth = chartWidth / chart.values.length;
  const barWidth = Math.max(12, Math.min(42, slotWidth * 0.58));

  return (
    <figure className="chatcore-chart" data-testid="chatcore-chart" aria-labelledby="chatcore-chart-title">
      <figcaption id="chatcore-chart-title" className="chatcore-chart-title">{chart.title}</figcaption>
      <svg className="chatcore-chart-svg" viewBox="0 0 640 240" role="img" aria-label={`${chart.title}，来源：${chart.source}`}>
        <line x1="20" y1={baseline} x2="620" y2={baseline} className="chatcore-chart-axis" />
        {chart.values.map((value, index) => {
          const magnitude = Math.abs(value) / max;
          const height = magnitude * chartHeight;
          const x = 20 + index * slotWidth + (slotWidth - barWidth) / 2;
          const y = value >= 0 ? baseline - height : baseline;
          return (
            <g key={`${chart.labels[index]}-${index}`}>
              <rect x={x} y={y} width={barWidth} height={height} rx="3" className="chatcore-chart-bar" />
              <text x={x + barWidth / 2} y="214" textAnchor="middle" className="chatcore-chart-label">{chart.labels[index]}</text>
              <text x={x + barWidth / 2} y={Math.max(16, y - 6)} textAnchor="middle" className="chatcore-chart-value">{value}{chart.unit}</text>
            </g>
          );
        })}
      </svg>
      <div className="chatcore-chart-source">来源：{chart.source}</div>
      <div className="chatcore-chart-table-wrap">
        <table className="chatcore-chart-table">
          <caption className="sr-only">{chart.title}数据表</caption>
          <thead><tr><th>项目</th><th>数值</th></tr></thead>
          <tbody>{chart.labels.map((label, index) => <tr key={`row-${label}-${index}`}><td>{label}</td><td>{chart.values[index]}{chart.unit}</td></tr>)}</tbody>
        </table>
      </div>
    </figure>
  );
}

export { parseChartPayload };
