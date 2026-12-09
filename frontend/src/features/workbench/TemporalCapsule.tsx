import { useEffect, useState } from 'react';
import { apiGetChecked } from '../../lib/client';
import { UiCapsule, UiSelect } from '../../components/ui';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';

const solarTerms = '立春 雨水 惊蛰 春分 清明 谷雨 立夏 小满 芒种 夏至 小暑 大暑 立秋 处暑 白露 秋分 寒露 霜降 立冬 小雪 大雪 冬至 小寒 大寒'.split(' ');

interface TemporalContext {
  solar_term: string;
  season: string;
  season_phase: string | null;
  next_solar_term: string;
  days_to_next_solar_term: number;
}

export default function TemporalCapsule() {
  const [open, setOpen] = useState(false);
  const override = useWorkbenchStore((s) => s.temporalOverride);
  const setOverride = useWorkbenchStore((s) => s.setTemporalOverride);
  const readOnly = useWorkbenchStore((s) => s.phase === 'closed' || s.viewStep !== null || s.viewRoundIndex !== null);
  const [context, setContext] = useState<TemporalContext>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    const load = () => apiGetChecked<{ temporal_context: TemporalContext }>('/workbench/temporal-context')
      .then(({ temporal_context }) => { if (active) setContext(temporal_context); })
      .catch(() => { if (active) setContext(undefined); });
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [refresh]);
  const phase = context && [context.season_phase, context.season].filter(Boolean).join('');
  const automatic = context ? '当前时令 · ' + context.solar_term + '（' + phase + '）· 距' + context.next_solar_term + ' ' + context.days_to_next_solar_term + ' 天' : '时令待同步';
  const caption = override ? '研习时令 · ' + (override.mode === 'unrestricted' ? '不限时令' : override.value) : automatic;
  return <div className="topbar-temporal" onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}>
    <UiCapsule type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{caption}</UiCapsule>
    {open && <div className="topbar-temporal-panel" role="group" aria-label="研习时令">
      <UiSelect aria-label="研习时令" disabled={readOnly} value={override ? (override.mode === 'unrestricted' ? 'unrestricted' : override.mode + ':' + override.value) : ''} onChange={(event) => {
        const [mode, value] = event.target.value.split(':');
        setOverride(mode === 'season' || mode === 'solar_term' ? { mode, value } : mode === 'unrestricted' ? { mode } : null);
      }}>
        <option value="">当前节气</option>
        <option value="unrestricted">不限时令</option>
        <optgroup label="季节">{['春', '夏', '长夏', '秋', '冬'].map((value) => <option key={value} value={'season:' + value}>{value}</option>)}</optgroup>
        <optgroup label="节气">{solarTerms.map((value) => <option key={value} value={'solar_term:' + value}>{value}</option>)}</optgroup>
      </UiSelect>
      <button className="btn btn-sm" disabled={readOnly} onClick={() => { setOverride(null); setOpen(false); }}>恢复当前节气</button>
      {!context && <button className="btn btn-sm" onClick={() => setRefresh(refresh + 1)}>重试同步</button>}
    </div>}
  </div>;
}
