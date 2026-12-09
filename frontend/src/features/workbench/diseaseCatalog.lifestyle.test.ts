import { describe, expect, it } from 'vitest';
import {
  ENTRY_GROUPS,
  DISEASES,
  LIFESTYLE_GROUPS,
  LIFESTYLE_DISEASES,
  ALL_ENTRY_GROUPS,
  ALL_DISEASES,
  diseasesOf,
  countOf,
  pinyinInitialsOf,
  validateAndLoadLifestyleAsset,
} from './diseaseCatalog';
import rawLifestyleData from '../../../../../config/clinical/lifestyle-navigation.json';

describe('T01 现代调理双轨菜单数据闭包与运行时校验 (WP1)', () => {
  it('传统目录零漂移：保持 11 组与 103 项', () => {
    expect(ENTRY_GROUPS).toHaveLength(11);
    expect(DISEASES).toHaveLength(103);
    expect(ENTRY_GROUPS.map((g) => g.groupId)).toEqual([
      'resp',
      'gi',
      'psy',
      'ent',
      'ortho',
      'uro',
      'derm',
      'gyn',
      'ped',
      'ton',
      'emer',
    ]);
  });

  it('现代目录资产闭包：精确包含六组与 38 项', () => {
    expect(LIFESTYLE_GROUPS).toHaveLength(6);
    expect(LIFESTYLE_DISEASES).toHaveLength(38);

    const expectedGroupIds = [
      'life_sleep',
      'life_looks',
      'life_digest',
      'life_shape',
      'life_female',
      'life_coder',
    ];
    expect(LIFESTYLE_GROUPS.map((g) => g.groupId)).toEqual(expectedGroupIds);

    const counts = expectedGroupIds.map((gid) => countOf(gid));
    expect(counts).toEqual([7, 7, 6, 7, 6, 5]);

    // 所有现代条目必须唯一且启用了 enabled: true
    const seen = new Set<string>();
    for (const d of LIFESTYLE_DISEASES) {
      expect(seen.has(d.diseaseId)).toBe(false);
      seen.add(d.diseaseId);
      expect(d.enabled).toBe(true);
      expect(d.groupIds).toHaveLength(1);
      expect(expectedGroupIds).toContain(d.groupIds[0]);
      expect(d.plainLabel.trim()).toBeTruthy();
      expect(d.aliases.length).toBeGreaterThan(0);
    }
  });

  it('五项 Coder 专席具备 geekLabel，其他 33 项省略 geekLabel', () => {
    const coderEntries = diseasesOf('life_coder');
    expect(coderEntries).toHaveLength(5);
    for (const ce of coderEntries) {
      expect(ce.geekLabel).toBeDefined();
      expect(typeof ce.geekLabel).toBe('string');
      expect(ce.geekLabel!.trim()).toBeTruthy();
    }

    const nonCoderEntries = LIFESTYLE_DISEASES.filter(
      (d) => !d.groupIds.includes('life_coder')
    );
    expect(nonCoderEntries).toHaveLength(33);
    for (const nce of nonCoderEntries) {
      expect(nce.geekLabel).toBeUndefined();
    }
  });

  it('合并全量视图 ALL_ENTRY_GROUPS (17) 与 ALL_DISEASES (141) 正确', () => {
    expect(ALL_ENTRY_GROUPS).toHaveLength(11 + 6);
    expect(ALL_DISEASES).toHaveLength(103 + 38);
    // 确保没有组 ID 冲突
    const allGroupIds = new Set(ALL_ENTRY_GROUPS.map((g) => g.groupId));
    expect(allGroupIds.size).toBe(17);
  });

  it('pinyinInitialsOf 惰性计算并覆盖现代条目（支持拼音缩写检索）', () => {
    const insomnia = LIFESTYLE_DISEASES.find((d) => d.diseaseId === 'ls_insomnia_diff');
    expect(insomnia).toBeDefined();
    const initials = pinyinInitialsOf(insomnia!);
    expect(initials.length).toBeGreaterThan(0);
    // 入睡困难 -> rskn
    expect(initials).toContain('rskn');
  });

  it('validateAndLoadLifestyleAsset 强检验反例：拒绝损毁或越界的非法资产', () => {
    // 1. 根节点非对象
    expect(() => validateAndLoadLifestyleAsset(null)).toThrow(/资产根节点必须为对象/);

    // 2. schema_version 错误
    expect(() =>
      validateAndLoadLifestyleAsset({
        ...rawLifestyleData,
        schema_version: 'invalid.v1',
      })
    ).toThrow(/schema_version/);

    // 3. revision 错误
    expect(() =>
      validateAndLoadLifestyleAsset({
        ...rawLifestyleData,
        revision: '2025-01-01',
      })
    ).toThrow(/revision/);

    // 4. 图标 Token 非法
    const badIconData = JSON.parse(JSON.stringify(rawLifestyleData));
    badIconData.groups[0].iconToken = 'forbidden_icon';
    expect(() => validateAndLoadLifestyleAsset(badIconData)).toThrow(
      /不在支持的图标集合中/
    );

    // 5. 组数量不足 6
    const fewGroupsData = JSON.parse(JSON.stringify(rawLifestyleData));
    fewGroupsData.groups.pop();
    expect(() => validateAndLoadLifestyleAsset(fewGroupsData)).toThrow(
      /groups 数量必须精确为 6/
    );

    // 6. 条目数量不足 38
    const fewEntriesData = JSON.parse(JSON.stringify(rawLifestyleData));
    fewEntriesData.entries.pop();
    expect(() => validateAndLoadLifestyleAsset(fewEntriesData)).toThrow(
      /entries 数量必须精确为 38/
    );

    // 7. 条目引用未登记的组
    const badRefData = JSON.parse(JSON.stringify(rawLifestyleData));
    badRefData.entries[0].groupIds = ['non_existent_group'];
    expect(() => validateAndLoadLifestyleAsset(badRefData)).toThrow(
      /未登记的现代组/
    );
  });
});
