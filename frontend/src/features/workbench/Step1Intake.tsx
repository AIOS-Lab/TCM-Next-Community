import { UiInput, UiTextarea, UiSelect, UiCapsule, UiSectionCard } from '../../components/ui';
import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  User,
  ShieldAlert,
  AlertTriangle,
  ArrowRight,
  X,
  HeartPulse,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import PageFrame from './PageFrame';
import { operatorMessage } from '../../lib/operatorMessage';
import type { PreflightResponse, TimeProcess } from '../../api/intake';
import { sampleRequest } from '../../api/feedback';
import { isPlaceholderProfileIdentity } from '../../store/useWorkbenchStore';
import { IntakeSafety } from './IntakeSafety';

// 前门急症关键词简单检测
const EMERGENCY_KEYWORDS = [
  '胸痛', '压榨性', '心梗', '脑梗', '卒中', '口角歪斜', '偏瘫', '呕血', '咯血', '黑便', '腹部剧痛', '昏迷', '抽搐', '呼吸困难', '窒息'
];

export default function Step1Intake() {
  const s = useWorkbenchStore();
  const readOnly = s.viewStep !== null || s.viewRoundIndex !== null || s.phase === 'closed' || s.episodeRounds.some((round) => round.workflow_id === s.workflowId && round.archived_state === 'ARCHIVED_READONLY');
  const updateTime = (patch: Partial<TimeProcess>) => {
    if (readOnly) return;
    const empty: TimeProcess = { onset_time: null, time_interval_to_now: null, time_precision: 'unknown', time_source: 'unknown', progression_trend: 'unknown', past_treatments: { state: 'unobserved', items: [] }, original_text: null, confirmed_by: null, described_at: null };
    s.setTimeProcess({ ...(s.timeProcess ?? empty), ...patch, confirmed_by: 'operator' });
  };

  /** 是否已点击过「进入下一步」：未点击前不展示错误条（静态标定已可见） */
  const [attempted, setAttempted] = useState(false);
  const [contact, setContact] = useState({ workflowId: s.workflowId, value: '' });
  const [contactError, setContactError] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const profileCommand = useRef<{ payload: string; commandId: string }>();
  const isNewProfile = !s.profileId || isPlaceholderProfileIdentity(s.profileId, s.workflowId);
  const [editingProfileIdentity, setEditingProfileIdentity] = useState(false);
  useEffect(() => setEditingProfileIdentity(false), [s.profileId, s.workflowId]);
  const identityLocked = readOnly || (!isNewProfile && !editingProfileIdentity);
  const phone = contact.workflowId === s.workflowId ? contact.value : '';
  // 装配结果反馈（急症阻断 / 需澄清 / 模型失败）
  const [assemblyNotice, setAssemblyNotice] = useState<{
    kind: 'emergency_stop' | 'requires_clarification' | 'model_failed' | 'validation_failed';
    reason: string;
    seat?: string;
    violations?: unknown[];
  } | null>(null);

  const {
    enterFixedIntake,
    assemblyState,
    profileInput,
    setProfileInput,
    anchor,
    setAnchor,
    chiefComplaint,
    setChiefComplaint,
  } = s;

  // 实时可见的缺失项：字段一旦修正即自动从提示条移除，全部消除后提示条消失（SPEC §1.2.5）
  const hasIntakeSource = Boolean(s.anchor || s.chiefComplaint.trim());
  const visibleErrors = attempted && !hasIntakeSource ? ['请选择病症目录或填写自述'] : [];

  // 动态级联判断：是否展示育龄妇科项
  const isReproductiveFemale = profileInput.gender === 'female';
  const missingGender = profileInput.gender !== 'male' && profileInput.gender !== 'female';
  const missingAge = typeof profileInput.age !== 'number' || !Number.isInteger(profileInput.age) || profileInput.age < 0 || profileInput.age > 150;

  // 前门急症红旗即时检测
  const emergencyHits = useMemo(() => {
    const text = (chiefComplaint + ' ' + (anchor?.plainLabel || '')).toLowerCase();
    return EMERGENCY_KEYWORDS.filter((kw) => text.includes(kw));
  }, [chiefComplaint, anchor]);

  // 推理前补问已取消：第一步只承载菜单、健康档案与自述，不因输入停顿自动调用模型。
  // 生成式鉴别问题统一在第二步装配中产生（ADR 修订 §2.1–§2.2）。

  /** 中栏滚动容器平滑回顶：错误产生在底部操作点，必须回到顶部呈现（SPEC §1.2.2） */
  const scrollCenterToTop = () => {
    const el = document.getElementById('center-scroll');
    if (el && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (el) {
      el.scrollTop = 0;
    }
  };

  /**
   * 装配并进入 Step 2（第二轮修复 SPEC §4.12）：
   * 装配阶段不推进 EncounterState，只准备工作面；失败一律留在 Step 1。
   */
  const runAssembly = async () => {
    const current = useWorkbenchStore.getState();
    if (current.assemblyState === 'assembling' || readOnly) return;
    const quick = current.quickSensations;
    if (!quick || quick.triggers.length || quick.sensations.length || quick.patterns.length) {
      current.setQuickSensations({ triggers: [], sensations: [], patterns: [] });
    }
    setAssemblyNotice(null);
    const result: PreflightResponse = await enterFixedIntake();
    if (result.code === 'stale_context') return;
    if (result.status !== 'allow') {
      setAssemblyNotice({
        kind: result.result === 'emergency_stop' ? 'emergency_stop'
          : result.result === 'requires_clarification' ? 'requires_clarification'
            : 'validation_failed',
        reason: result.reason ?? result.message ?? '暂不能继续分析',
        violations: result.violations,
      });
      scrollCenterToTop();
    }
  };

  const saveProfile = async () => {
    setContactError('');
    const value = phone.trim();
    if (!/^[0-9+() -]{1,64}$/.test(value)) {
      setContactError('请填写有效手机号，或清空后继续研习。');
      return;
    }
    const profile = { name: profileInput.name.trim() || null, gender: profileInput.gender || 'unknown', age: missingAge ? null : profileInput.age, phone: value };
    const payload = JSON.stringify(profile);
    if (profileCommand.current?.payload !== payload) profileCommand.current = { payload, commandId: crypto.randomUUID() };
    setSavingProfile(true);
    try {
      const result = await sampleRequest<{ profile: { profile_id: string } }>('/profiles', {
        command_id: profileCommand.current.commandId, expected_version: 0, profile,
      }, 'POST', true);
      const current = useWorkbenchStore.getState();
      if (current.workflowId === s.workflowId && current.navigationEpoch === s.navigationEpoch && current.profileId === s.profileId) {
        current.setProfile(result.profile.profile_id);
        setContact({ workflowId: s.workflowId, value: '' });
        profileCommand.current = undefined;
      }
      window.dispatchEvent(new Event('tcm-profile-list-changed'));
    } catch (error) {
      setContactError(error instanceof Error && 'code' in error && error.code === 'PROFILE_QUOTA_EXCEEDED'
        ? error.message : '档案暂未保存，请重试。');
    } finally { setSavingProfile(false); }
  };

  const handleNextStep = () => {
    if (!hasIntakeSource) {
      setAttempted(true);
      scrollCenterToTop();
      return;
    }
    if (missingGender || missingAge) {
      setAttempted(true);
      document.getElementById(missingGender ? 'intake-gender' : 'intake-age')?.focus();
      return;
    }
    setAttempted(false);

    void runAssembly();
  };

  return (
    <PageFrame
      testId="step1-intake-page"
      title="诉求与特征"
      busy={assemblyState === 'assembling'}
      actions={!readOnly && (
        <div className="page-actions-row">
          <span role="status" className="sr-only">{assemblyState === 'assembling' ? '正在准备四诊采集' : ''}</span>
          <span className="page-actions-hint">{s.intakeDraftStatus === 'saved' ? '已自动暂存草稿，刷新或切页后可从左栏继续。' : s.intakeDraftStatus === 'failed' ? '草稿暂存未完成，输入仍保留在当前页面。' : '填写内容会自动暂存。'}</span>
          <button
            type="button"
            onClick={handleNextStep}
            disabled={assemblyState === 'assembling'}
            data-testid="goto-step2"
            className="btn btn-primary btn-page-primary"
          >
            {assemblyState === 'assembling' ? (
              <>
                <Loader2 size={16} className="spin" />
                <span>正在准备四诊采集…</span>
              </>
            ) : (
              <>
                <span>进入固定四诊</span>
                <ArrowRight size={16} />
              </>
            )}
          </button>
        </div>
      )}
    >
      {/* Gate 1 缺失项醒目提示条（逐条列明，role=alert，回顶后与字段同处一屏） */}
      {visibleErrors.length > 0 && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="gate1-error-bar"

         className="intake-primary">
          <div  className="intake-secondary">
            <AlertTriangle size={18} />
            <span>准入门禁未通过，请补齐以下 {visibleErrors.length} 项</span>
          </div>
          <ul  className="intake-tertiary">
            {visibleErrors.map((reason) => (
              <li key={reason}  className="intake-detail">
                {reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 装配阶段反馈：急症阻断 / 需澄清 / 模型失败（一律留在 Step 1） */}
      {assemblyNotice && (
        <div
          role="alert"
          data-testid="assembly-notice"
          data-kind={assemblyNotice.kind}
          style={{
            padding: 'var(--s-4)',
            borderRadius: 'var(--r-md)',
            backgroundColor: assemblyNotice.kind === 'emergency_stop'
              ? 'var(--danger-soft)'
              : 'var(--warning-soft)',
            border: `1px solid ${assemblyNotice.kind === 'emergency_stop' ? 'var(--danger)' : 'var(--warning-border)'}`,
            color: assemblyNotice.kind === 'emergency_stop' ? 'var(--danger)' : 'var(--warning)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--s-2)',
          }}
        >
          <div  className="intake-context">
            {assemblyNotice.kind === 'emergency_stop' ? <ShieldAlert size={18} /> : <AlertTriangle size={18} />}
            <span>
              {assemblyNotice.kind === 'emergency_stop'
                ? '发现危急信号，请先寻求医疗帮助'
                : assemblyNotice.kind === 'requires_clarification'
                ? '请先明确本次情况，再继续分析'
                : '当前暂未完成准备，请稍后重试'}
            </span>
          </div>
          <div  className="intake-summary">{operatorMessage(assemblyNotice.reason, '当前暂未完成准备，请稍后重试。')}</div>
          {!readOnly && assemblyNotice.kind !== 'emergency_stop' && (
            <div>
              <button
                type="button"
                data-testid="assembly-retry"
                onClick={() => void runAssembly()}
                className="intake-status"
              >
                <RotateCcw size={13} /> 重新尝试
              </button>
            </div>
          )}
        </div>
      )}

      {/* 前门急症红旗预警 */}
      {emergencyHits.length > 0 && (
        <div

         className="intake-content">
          <div  className="intake-heading">
            <ShieldAlert size={18} />
            <span>危急情况提醒</span>
          </div>
          <div  className="intake-caption">
            检测到可能涉及危急病症词汇（{emergencyHits.join('、')}）。若档案本人当前处于急性发作、剧烈压榨性胸痛、突发肢体偏瘫或急性大出血，严禁自行中药试药，建议立即拨打 120 呼叫急救送医！
          </div>
        </div>
      )}

      <fieldset disabled={readOnly}  className="intake-two-col">
      <div className="intake-col intake-col-primary">
      {/* 模块一：档案本人基本生理档案 */}
      <UiSectionCard

       className="intake-card intake-profile-card">
        <div  className="intake-card-head">
          <User size={16} color="var(--accent)" />
          <h2 className="intake-card-title">健康档案信息</h2>
        </div>

        {/* 档案卡宽度足够时使用一行四列，窄卡片使用 2×2。 */}
        {!isNewProfile && !readOnly && <div className="intake-context" role="status"><span>当前归属：{profileInput.name || '已有健康档案'}</span><button type="button" className="btn btn-sm" aria-pressed={editingProfileIdentity} onClick={() => setEditingProfileIdentity(value => !value)}>编辑档案资料</button><button type="button" className="btn btn-sm" onClick={() => void s.requestEncounter({ kind: 'first_visit', profileId: null })}>改为新建健康档案</button>{editingProfileIdentity && <span className="t-meta">修改将用于当前健康档案</span>}</div>}
        <div className="intake-basics-grid">
          {/* 姓名 */}
          <div className="intake-field">
            <label  className="intake-field-label">
              档案称呼
              {' '}
              <span  className="intake-field-hint">选填</span>
            </label>
            <UiInput
              type="text"
              placeholder="档案本人姓名"
              disabled={identityLocked}
              value={profileInput.name}
              onChange={(e) => setProfileInput({ name: e.target.value })}
              className="intake-field-control"
            />
          </div>

          {/* 性别大胶囊 */}
          <div className="intake-field">
            <label className="intake-field-label">
              性别
              {' '}
              <span className="intake-required-mark" aria-label="必填" title="必填">*</span>
            </label>
            <div  className="intake-gender-options">
              <UiCapsule
                type="button"
                disabled={identityLocked}
                id="intake-gender"
                aria-invalid={attempted && missingGender}
                onClick={() => setProfileInput({ gender: 'male' })}
                selected={profileInput.gender === 'male'}
              >
                男
              </UiCapsule>
              <UiCapsule
                type="button"
                onClick={() => setProfileInput({ gender: 'female' })}
                selected={profileInput.gender === 'female'}
              >
                女
              </UiCapsule>
            </div>
          </div>

          {/* 年龄步进 */}
          <div className="intake-field">
            <label className="intake-field-label" htmlFor="intake-age">
              年龄
              {' '}
              <span className="intake-required-mark" aria-label="必填" title="必填">*</span>
            </label>
            <UiInput
              type="number"
              disabled={identityLocked}
              id="intake-age"
              aria-label="年龄"
              aria-invalid={attempted && missingAge}
              min={0}
              max={150}
              value={profileInput.age}
              onChange={(e) => setProfileInput({ age: e.target.value === '' ? '' : Number(e.target.value) })}
              className="intake-field-control"
            />
          </div>

          <div className="intake-field">
            <label className="intake-field-label" htmlFor="intake-phone">
              手机号码
              <span className="intake-field-hint" id="intake-phone-hint" >选填</span>
            </label>
            <UiInput
              id="intake-phone"
              aria-label="手机号码"
              aria-describedby="intake-phone-hint"
              type="tel"
              placeholder="常用手机号"
              value={phone}
              disabled={!isNewProfile || savingProfile}
              onChange={(e) => setContact({ workflowId: s.workflowId, value: e.target.value })}
              className="intake-field-control"
            />
          </div>
        </div>
        {attempted && (missingGender || missingAge) && (
          <p className="intake-demographics-message" role="alert">
            请补充{[missingGender && '性别', missingAge && '有效年龄（0–150 岁）'].filter(Boolean).join('、')}，以便继续。
          </p>
        )}
        {(!isNewProfile || phone.trim() || contactError) && <div className="intake-phone-actions">
          {isNewProfile && phone.trim() && <button type="button" className="btn btn-sm" disabled={savingProfile} onClick={() => void saveProfile()}>保存档案及联系方式</button>}
          {!isNewProfile && <button type="button" className="btn btn-sm" onClick={() => s.openLeftSection('profile')}>在档案中心查看</button>}
          {contactError && <span role="alert">{contactError}</span>}
        </div>}

        {isReproductiveFemale && <div className="intake-menstrual-section">
          {([['menstrualStatus', '生理期'], ['pregnancyStatus', '妊娠'], ['lactationStatus', '哺乳']] as const).map(([key, label]) =>
            <label key={key}>{label}<UiSelect aria-label={label} value={profileInput[key] ?? ''} onChange={(event) => setProfileInput({ [key]: event.target.value || undefined })}>
              <option value="">待确认</option><option value="yes">是</option><option value="no">否</option><option value="unknown">不清楚</option>
            </UiSelect></label>
          )}
        </div>}
      </UiSectionCard>

      {/* 模块三：本次就诊诉求（双层解耦） */}
      <UiSectionCard

       className="intake-card intake-concern-card">
        <div className="intake-card-head">
          <HeartPulse size={16} color="var(--accent)" />
          <h2 className="intake-card-title">诉求与特征</h2>
          <div className="intake-anchor-row">
            <span  className="intake-anchor-label">
              已选病症：
            </span>
            {anchor ? (
              <div

               className="intake-anchor-chip">
                <span  className="intake-anchor-name">
                  {anchor.plainLabel}
                </span>
                {anchor.tcmLabel && (
                  <span  className="intake-anchor-tcm">
                    · {anchor.tcmLabel}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setAnchor(null)}
                  className="intake-anchor-clear"
                  title="清除已选目录"
                >
                  <X size={13} />
                </button>
              </div>
            ) : (
              <span  className="intake-anchor-empty">
                未指定
              </span>
            )}
          </div>
          <button type="button" className="btn btn-sm" onClick={() => {
            s.setRailCollapsed(false);
            s.openLeftSection('catalog');
          }}>从左侧目录选择</button>
        </div>

        {/* 下层：档案本人自述文本框（手打或粘贴，不冲刷） */}
        <div>
          <UiTextarea
            rows={7}
            aria-label="诉求与特征"
            value={chiefComplaint}
            onChange={(e) => setChiefComplaint(e.target.value)}
            placeholder="用日常语言描述哪里不舒服、持续多久、做过哪些处理（选填，也可点左侧目录或下方标签）"
            className="intake-complaint-input"
          />
        </div>
        <div className="intake-quick-groups">
          <div className="intake-chip-row" role="group" aria-label="起病">
            <span>起病</span>
            {['今天', '2–3天', '一周内', '半月以上', '长期反复'].map((label) => {
              const selected = s.timeProcess?.time_precision === 'relative' && s.timeProcess.onset_time === label;
              return <UiCapsule key={label} type="button" className="is-gold" aria-pressed={selected} onClick={() => updateTime({
                onset_time: selected ? null : label,
                time_interval_to_now: selected || label === '长期反复' ? null : label,
                time_precision: selected ? 'unknown' : 'relative',
                time_source: selected ? 'unknown' : 'operator_stated',
                original_text: selected ? null : label,
              })}>{label}</UiCapsule>;
            })}
            {s.timeProcess?.onset_time && !['今天', '2–3天', '一周内', '半月以上', '长期反复'].includes(s.timeProcess.onset_time) && <span>{s.timeProcess.onset_time}</span>}
          </div>
          <div className="intake-chip-row" role="group" aria-label="变化">
            <span>变化</span>
            {([['渐重', 'worsening'], ['反复', 'fluctuating'], ['渐缓', 'improving']] as const).map(([label, value]) => {
              const selected = s.timeProcess?.progression_trend === value;
              return <UiCapsule key={value} type="button" className="is-gold" aria-pressed={selected} onClick={() => updateTime({ progression_trend: selected ? 'unknown' : value })}>{label}</UiCapsule>;
            })}
          </div>
          <div className="intake-chip-row" role="group" aria-label="处置">
            <span>处置</span>
            {['未用药', '已用西药', '已用中药'].map((label) => {
              const treatments = s.timeProcess?.past_treatments;
              const selected = label === '未用药'
                ? treatments?.state === 'denied'
                : treatments?.state === 'observed' && treatments.items.length === 1 && treatments.items[0].description === label;
              return <UiCapsule key={label} type="button" className={label === '未用药' ? 'is-neutral' : 'is-gold'} aria-pressed={selected} onClick={() => updateTime({
                past_treatments: {
                  state: selected ? 'unobserved' : label === '未用药' ? 'denied' : 'observed',
                  items: selected || label === '未用药' ? [] : [{ description: label, timing_text: null, response_text: null }],
                },
              })}>{label}</UiCapsule>;
            })}
          </div>
        </div>
      </UiSectionCard>
      </div>
      <div className="intake-col intake-col-secondary">
        <IntakeSafety />
      </div>
      </fieldset>
    </PageFrame>
  );
}
