// 冻结输入快照 InputSnapshotV2 构建器（SPEC §3.2）。
// 仅正式分析提交使用：采集中回答已作为结构化事实进入 confirmedFacts。
import type { InputFactV2, InputSnapshotV2 } from '../../api/commands';
import type { IntakeFact, QuickSensations, TemporalOverride, SafetyScreen, TimeProcess } from '../../api/intake';
import type { ConfirmedFactItem, DiseaseAnchor, PatientProfileInput } from './types';

/** 构建快照所需的最小状态视图（由调用方从 store 摘取，避免反向依赖 store） */
export interface SnapshotSourceState {
  profileInput: PatientProfileInput;
  quickSensations?: QuickSensations | null;
  temporalOverride?: TemporalOverride | null;
  safetyScreen?: SafetyScreen;
  timeProcess?: TimeProcess | null;
  anchor: DiseaseAnchor | null;
  chiefComplaint: string;
  confirmedFacts: Record<string, ConfirmedFactItem>;
  captureCurrent?: IntakeFact[];
  captureHistory?: IntakeFact[];
}

export function buildInputSnapshotV2(
  state: SnapshotSourceState,
  opts: {
    revision: number;
    encounterType: 'first_visit' | 'follow_up';
  },
): InputSnapshotV2 {
  const hasCapture = Array.isArray(state.captureCurrent);
  const facts: InputFactV2[] = hasCapture ? [] : Object.values(state.confirmedFacts).map((fact) => ({
    fact_key: fact.factKey,
    value: fact.factVal,
    status: fact.status,
    // operator_input / unknown_declared / imported_record 均视为操作者直接陈述口径；
    // 仅明确的确认来源标记 operator_confirmed。
    source: fact.source === 'operator_confirmed' ? 'operator_confirmed' : 'operator_stated',
    declared: fact.declared,
  }));

  const diseaseName = state.anchor?.diseaseName ?? state.anchor?.tcmLabel ?? null;

  return {
    schema_version: 'workbench_input.v2',
    input_revision: opts.revision,
    encounter_type: opts.encounterType,
    profile_snapshot: {
      name: state.profileInput.name,
      gender: state.profileInput.gender || 'unknown',
      age: state.profileInput.age === '' ? null : state.profileInput.age,
      chronic_diseases: state.profileInput.chronicDiseases,
      allergies: state.profileInput.allergies,
      surgery_history: state.profileInput.surgeryHistory,
      surgery_detail: state.profileInput.surgeryDetail ?? '',
      menstrual_status: ['yes', 'no', 'unknown'].includes(state.profileInput.menstrualStatus ?? '') ? state.profileInput.menstrualStatus ?? null : null,
      ...(state.profileInput.pregnancyStatus ? { pregnancy_status: state.profileInput.pregnancyStatus } : {}),
      ...(state.profileInput.lactationStatus ? { lactation_status: state.profileInput.lactationStatus } : {}),
    },
    entry: state.anchor
      ? {
          disease_id: state.anchor.diseaseId,
          ...(hasCapture && state.anchor.groupId && state.anchor.groupId !== state.anchor.diseaseId
            ? { group_id: state.anchor.groupId }
            : {}),
          plain_label: state.anchor.plainLabel,
          disease_name: diseaseName,
        }
      : null,
    chief_complaint: state.chiefComplaint,
    ...(state.quickSensations ? { quick_sensations: state.quickSensations } : {}),
    ...(state.temporalOverride ? { temporal_override: state.temporalOverride } : {}),
    ...(state.safetyScreen ? { safety_screen: state.safetyScreen } : {}),
    ...(state.timeProcess ? { time_process: state.timeProcess } : {}),
    facts,
    ...(hasCapture ? {
      capture_schema: 'tcm_intake_capture.v1' as const,
      intake_capture: { current: state.captureCurrent ?? [], history: state.captureHistory ?? [] },
    } : {}),
    // 旧版补问回答不再进入新提交；旧记录由后端只读兼容。
  };
}
