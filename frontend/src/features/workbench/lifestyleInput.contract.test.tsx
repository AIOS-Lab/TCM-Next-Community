import { describe, expect, it } from 'vitest';
import { buildInputSnapshotV2, type SnapshotSourceState } from './inputSnapshot';
import type { DiseaseAnchor, PatientProfileInput } from './types';
import { LIFESTYLE_DISEASES } from './diseaseCatalog';

describe('T06: 现代入口 InputSnapshotV2 构建器与输入隔离契约 (WP3)', () => {
  const mockProfile: PatientProfileInput = {
    name: '张三',
    gender: 'female',
    age: 35,
    phone: '13800138000',
    chronicDiseases: [],
    allergies: [],
    surgeryHistory: 'none',
    surgeryDetail: '',
    menstrualStatus: '正常',
  };

  it('现代有病名条目（如入睡困难 -> 不寐）：正确映射 disease_name，且不污染 facts', () => {
    const insomnia = LIFESTYLE_DISEASES.find((d) => d.diseaseId === 'ls_insomnia_diff')!;
    const anchor: DiseaseAnchor = {
      diseaseId: insomnia.diseaseId,
      groupId: insomnia.groupIds[0],
      plainLabel: insomnia.plainLabel,
      tcmLabel: insomnia.tcmLabel,
    };

    const state: SnapshotSourceState = {
      profileInput: mockProfile,
      anchor,
      chiefComplaint: '躺下两小时无法入睡',
      confirmedFacts: {},
    };

    const snapshot = buildInputSnapshotV2(state, {
      revision: 1,
      encounterType: 'first_visit',
    });

    expect(snapshot.schema_version).toBe('workbench_input.v2');
    expect(snapshot.entry).toEqual({
      disease_id: 'ls_insomnia_diff',
      plain_label: '入睡困难 / 躺下清醒',
      disease_name: '不寐',
    });

    // 严禁从入口文字向 facts 偷渡任何已确认事实
    expect(snapshot.facts).toEqual([]);
    expect(snapshot.chief_complaint).toBe('躺下两小时无法入睡');
  });

  it('现代无病名条目（如久盯屏视疲劳）：disease_name 为 null，geekLabel 不泄露进 entry', () => {
    const coderEye = LIFESTYLE_DISEASES.find((d) => d.diseaseId === 'lc_gpu_overload_eye')!;
    const anchor: DiseaseAnchor = {
      diseaseId: coderEye.diseaseId,
      groupId: coderEye.groupIds[0],
      plainLabel: coderEye.plainLabel,
      tcmLabel: coderEye.tcmLabel, // undefined
    };

    const state: SnapshotSourceState = {
      profileInput: mockProfile,
      anchor,
      chiefComplaint: '每日盯屏 12 小时，眼干涩有红血丝',
      confirmedFacts: {},
    };

    const snapshot = buildInputSnapshotV2(state, {
      revision: 2,
      encounterType: 'first_visit',
    });

    expect(snapshot.entry).toEqual({
      disease_id: 'lc_gpu_overload_eye',
      plain_label: '久盯屏眼睛干涩 / 视疲劳',
      disease_name: null,
    });
    // 隐喻 geekLabel 严禁进入 entry 契约
    expect((snapshot.entry as any)?.geekLabel).toBeUndefined();
    expect((snapshot.entry as any)?.aliases).toBeUndefined();
  });

  it('保留已有已确认四诊事实：现代条目与既有四诊事实正交共存', () => {
    const acidReflux = LIFESTYLE_DISEASES.find((d) => d.diseaseId === 'ld_acid_reflux_burn')!;
    const anchor: DiseaseAnchor = {
      diseaseId: acidReflux.diseaseId,
      groupId: acidReflux.groupIds[0],
      plainLabel: acidReflux.plainLabel,
      tcmLabel: acidReflux.tcmLabel,
    };

    const state: SnapshotSourceState = {
      profileInput: mockProfile,
      anchor,
      chiefComplaint: '饭后经常反酸烧心',
      confirmedFacts: {
        '四诊.问诊.寒热': {
          factKey: '四诊.问诊.寒热',
          factVal: '往来寒热',
          status: 'observed',
          source: 'operator_confirmed',
          declared: true,
        },
      },
    };

    const snapshot = buildInputSnapshotV2(state, {
      revision: 3,
      encounterType: 'first_visit',
    });

    expect(snapshot.facts).toHaveLength(1);
    expect(snapshot.facts[0].fact_key).toBe('四诊.问诊.寒热');
    expect(snapshot.facts[0].value).toBe('往来寒热');
    expect(snapshot.facts[0].source).toBe('operator_confirmed');
  });
});
