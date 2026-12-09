import { UiCapsule, UiInput, UiSectionCard } from '../../components/ui';
import { ShieldAlert } from 'lucide-react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { SafetyScreen, SafetyScreenItem } from '../../api/intake';

const sections = [
  { key: 'chronic_diseases', label: '慢病史', negative: '无慢病', placeholder: '其他慢病补充（选填）', options: ['高血压', '糖尿病', '冠心病', '肝病/脂肪肝', '肾病', '哮喘/慢阻肺', '胃溃疡', '甲状腺疾病', '自身免疫病'] },
  { key: 'allergies', label: '过敏史', negative: '无过敏史', placeholder: '其他过敏源补充（选填）', options: ['青霉素/头孢', '解热镇痛药', '磺胺类', '花粉/尘螨', '海鲜/坚果', '中药/草药过敏'] },
  { key: 'surgery_history', label: '手术史', negative: '无手术史', placeholder: '其他手术史补充（选填）', options: ['心脏支架/搭桥', '肝胆/胃肠手术', '甲状腺/乳腺手术', '妇科/剖宫产', '骨科手术', '肿瘤手术'] },
] as const;

function observation(state: SafetyScreenItem['state'], values: string[] = [], originalText: string | null = null): SafetyScreenItem {
  return { state, values, original_text: originalText, confirmed_by: state === 'unconfirmed' ? null : 'operator' };
}

const split = (text: string) => text.split(/[、,，]/).map((value) => value.trim()).filter(Boolean);

export function IntakeSafety() {
  const { profileId, profileInput, safetyScreen, setSafetyScreen } = useWorkbenchStore();
  const snapshots = {
    chronic_diseases: profileInput.chronicDiseases,
    allergies: profileInput.allergies,
    surgery_history: profileId && profileInput.surgeryHistory === 'none' ? ['无手术史'] : profileInput.surgeryDetail?.trim() ? [profileInput.surgeryDetail] : profileInput.surgeryHistory === 'has' ? ['有既往手术'] : [],
  };
  const update = (key: keyof SafetyScreen, item: SafetyScreenItem) => setSafetyScreen({ ...useWorkbenchStore.getState().safetyScreen, [key]: item });

  return <UiSectionCard className="intake-card intake-safety-card" aria-label="现代安全风险排查">
    <div className="intake-card-head">
      <ShieldAlert size={16} /><h2 className="intake-card-title">现代安全风险排查</h2>
      <span className="intake-field-hint" title="档案记录仅供参考，请确认本次情况。">档案记录仅供参考，请确认本次情况。</span>
      <button type="button" className="btn btn-sm" onClick={() => {
        const next = { ...safetyScreen };
        for (const { key, negative, options } of sections) {
          const entries = snapshots[key].flatMap(split);
          if (!entries.length) continue;
          const values = entries.filter((value) => value !== negative && value !== '无' && value !== '不清楚');
          const match = (value: string) => (options as readonly string[]).find((option) => option === value || option.split('/').includes(value));
          const chips = [...new Set(values.flatMap((value) => match(value) ?? []))];
          const details = values.filter((value) => !chips.includes(value));
          next[key] = values.length ? observation('present', [...chips, ...details], [...chips, ...details].join('、'))
            : observation(entries.includes('不清楚') ? 'unknown' : 'none');
        }
        setSafetyScreen(next);
      }}>沿用档案记录</button>
    </div>
    <div className="intake-safety-list">
      {sections.map(({ key, label, placeholder, options }) => {
        const saved = safetyScreen[key];
        const item = saved && { ...saved, state: saved.state === 'observed' ? 'present' : saved.state === 'denied' ? 'none' : saved.state === 'unobserved' ? 'unconfirmed' : saved.state };
        const presets: readonly string[] = options;
        const selected = item?.state === 'present' ? item.values.filter((value) => presets.includes(value)) : [];
        const additionalValues = item?.values.filter((value) => !presets.includes(value)) ?? [];
        const prefix = selected.join('、');
        const original = item?.original_text ?? '';
        const additional = item?.state === 'present' && original === prefix ? ''
          : item?.state === 'present' && prefix && original.startsWith(prefix + '、') ? original.slice(prefix.length + 1)
          : original || additionalValues.join('、');
        const setSpecifics = (chips: string[], detail: string) => {
          const values = [...chips, ...split(detail)];
          update(key, observation(values.length ? 'present' : 'unconfirmed', values, [chips.join('、'), detail].filter(Boolean).join('、') || null));
        };
        return <div key={key} className="intake-safety-item" role="group" aria-label={label}>
          <div className="intake-safety-identity">
            <strong>{label}</strong>
            <span className="intake-safety-snapshot" title={snapshots[key].join('、')}>档案：{snapshots[key].join('、') || '未记录'}</span>
            <div className="intake-chip-row">
              {(!item || item.state === 'unconfirmed') && <span className="intake-safety-pending">待确认</span>}
              {([['无', 'none'], ['不清楚', 'unknown']] as const).map(([name, state]) =>
                <UiCapsule key={state} className="is-neutral" type="button" aria-pressed={item?.state === state}
                  onClick={() => update(key, observation(item?.state === state ? 'unconfirmed' : state))}>{name}</UiCapsule>)}
            </div>
          </div>
          <div className="intake-chip-row">
            {options.map((name) => <UiCapsule key={name} type="button" className={key === "chronic_diseases" ? "risk-caution" : "risk-high"} aria-pressed={selected.includes(name)}
              onClick={() => setSpecifics(selected.includes(name) ? selected.filter((value) => value !== name) : [...selected, name], additional)}>{name}</UiCapsule>)}
          </div>
          <UiInput aria-label={placeholder} placeholder={placeholder} value={additional} onChange={(event) => setSpecifics(selected, event.target.value)} />
        </div>;
      })}
    </div>
  </UiSectionCard>;
}
