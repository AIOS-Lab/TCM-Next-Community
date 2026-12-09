import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { EvidenceItemView, FinalPack, Inference, Review } from '../../types/api';
import ResultFlow, { decoctionParagraphs, highlightTerms } from './ResultFlow';

const classic: EvidenceItemView = {
  id: 'ev-classic-001', source_type: 'classic', title: null, locator: null,
  summary: null, excerpt: null, content_sha256: null, exact_read: true,
};
const inference: Inference = { prescription_name: '示例方', herbs: [{ name: '生甘草', dose_gram: 3 }] };
function show(entries: EvidenceItemView[], candidate: Inference = inference, review?: Review) {
  const pack: FinalPack = { inference: candidate, evidence: {
    status: 'ok', source_status: { classic: 'ok', formula: 'ok' }, knowledge_gap: false, duration_ms: 5, items: entries,
  } };
  return render(<ResultFlow pack={pack} review={review} historical={false} blocked={false} reviewStatus="待复核" />);
}
afterEach(cleanup);

it('剂数只占左列，煎法标签、正文与剂数理由依次排在右列', () => {
  const { container } = show([], {
    ...inference, suggested_doses: 1, herbs: [{ name: '生甘草', dose_gram: 3, decoction_method: '后下' }],
    decoction_instructions: '按说明分次温服。', dose_rationale: '保留完整理由。补充第二句。',
  });
  expect(container.querySelector('.rs-dose')?.textContent).toBe('建议剂数1 剂');
  const methods = container.querySelector('.rs-methods');
  expect([...methods!.children].map(node => node.textContent)).toEqual([
    '后下：生甘草', '煎服与分次：按说明分次温服。', '保留完整理由。补充第二句。',
  ]);
});

it.each([
  [[{ name: '葛根', decoction_method: '与麻黄先煎10分钟' }, { name: '麻黄', decoction_method: '与葛根先煎10分钟，去上沫' }], ['先煎：葛根、麻黄（10分钟，去上沫）']],
  [[{ name: '龙骨', decoction_method: '先煎30分钟' }, { name: '龟板', decoction_method: '先煎20分钟' }], ['先煎：龙骨（30分钟）、龟板（20分钟）']],
  [[{ name: '龙骨', decoction_method: '先煎30分钟' }, { name: '薄荷', decoction_method: '后下' }], ['先煎：龙骨（30分钟）', '后下：薄荷']],
])('合并同类煎法并保留不同时间和标签 %#', (herbs, expected) => {
  const { container } = show([], { ...inference, herbs });
  expect([...container.querySelectorAll('.rs-methods .badge')].map(badge => badge.textContent)).toEqual(expected);
});

it('不重复显示与煎服说明一致的剂数理由', () => {
  const { container } = show([], { ...inference, decoction_instructions: '分次服用。', dose_rationale: '分次服用！' });
  expect(container.querySelector('.rs-decoction')?.textContent?.match(/分次服用/g)).toHaveLength(1);
});

it('完整核查记录按句跨字段去重，并保留逐项来源和独有说明', () => {
  const { container } = show([], inference, {
    opinion: '保留观察。请补充依据。', readable_opinions: ['请补充依据！'],
    classical_note: '保留观察。仍需查对原文。', modern_note: '仍需查对原文！',
    issues: [{ id: 'sample', kind: 'safety', severity: 'hard', target: '示例方', description: '请补充依据。另有冲突。', basis_refs: ['《伤寒论》'] }],
    objections: ['另有冲突！'], unresolved_conflicts: ['另有冲突。', '尚待确认用法。'],
  });
  fireEvent.click(screen.getByRole('button', { name: '查看完整核查记录' }));
  const audit = container.querySelector('.rs-audit')!;
  for (const text of ['保留观察', '请补充依据', '仍需查对原文', '另有冲突', '尚待确认用法']) {
    expect(audit.textContent?.match(new RegExp(text, 'g'))).toHaveLength(1);
  }
  expect(within(audit as HTMLElement).getByText('《伤寒论》').closest('section')?.textContent).toContain('示例方');
});

it('完整核查记录过滤内部引用、路径、枚举和编号，同时保留可读说明', () => {
  const { container } = show([], inference, {
    opinion: '可读意见。候选：candidate:/reasoning_summary。',
    classical_note: '请核对原文。rules:/禁忌/药味',
    modern_note: '建议观察。retry_required',
    issues: [{ id: 'qc-private-345', kind: 'safety', severity: 'hard', target: '/herbs/0/processing',
      description: '请核对炮制要求。', correction_request: '核对 /suggested_doses。',
      basis_refs: ['《伤寒论》', 'facts:/四诊/秘密字段', 'candidate:/suggested_doses', 'rules:/compatibility', 'ev-classic-555', 'KB_PRIVATE_01'] }],
    unchecked: [{ dimension: 'dose_unit', reason: '缺少计量说明。' }, { dimension: 'arbitrary_enum', reason: '暂不能核对。' }],
    confidence_display: 'confidence: high',
    challenge: '现有依据足够吗？D:\\内部目录\\隐蔽文件.md',
    challenge_reply: { stance: 'narrow', rationale: '建议缩小范围。unknown', proposed_changes: ['保留观察。candidate:/reasoning_summary'], evidence_refs: [] },
    challenge_result: 'insufficient', challenge_result_reason: '待核验。CPM_001',
  });
  fireEvent.click(screen.getByTestId('review-details-toggle'));
  const audit = container.querySelector('.rs-audit')!;
  expect(audit.textContent).not.toMatch(/[a-z_\/\\]|秘密字段|内部目录|隐蔽文件/i);
  for (const text of ['可读意见', '请核对炮制要求', '建议剂数', '《伤寒论》', '剂量与单位', '缺少计量说明', '暂不能核对', '现有依据足够吗', '保留观察', '待核验']) {
    expect(audit.textContent).toContain(text);
  }
});

it('在核查记录底部收起内容并把焦点还给顶部开关', () => {
  const { container } = show([], inference, { opinion: '请核对原文。' });
  const toggle = screen.getByTestId('review-details-toggle');
  fireEvent.click(toggle);
  const bottom = screen.getByTestId('review-details-collapse-bottom');
  expect(bottom.textContent).toContain('收起完整核查记录');
  expect(container.querySelector('.rs-audit')?.lastElementChild).toBe(bottom);
  bottom.focus();
  fireEvent.click(bottom);
  expect(container.querySelector('.rs-audit')).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
});

it('篇名、摘要、阅读窗及提示属性不显示路径、键名或编号', () => {
  const blocked = /KB_|CPM_|classic:|formula:|doc_id|chunk_|#L|\.jsonl|\.md|sha256|ev-|internal_key|秘密目录|隐藏标识/i;
  const { container } = show([
    { ...classic, title: 'classic:《伤寒论》太阳病第35条 KB_A_17 #L35 D:\\秘密目录\\隐藏标识.md#L35', locator: 'D:\\秘密目录\\隐藏标识.md#L35',
      summary: '可读摘要。doc_id: 隐藏标识', excerpt: '可读节选。CPM_0001',
      content: '{"doc_id":"秘密目录","sha256":"abc"}\n太阳病，头痛发热。\n绝不展示 internal_key:隐藏标识' },
    { ...classic, id: 'ev-classic-002', title: 'doc_id:隐藏标识', locator: '/秘密目录/隐藏标识.jsonl#L12', summary: '另有可读摘要' },
    { ...classic, id: 'ev-formula-003', source_type: 'formula', title: 'formula:CPM_001', locator: 'chunk_12', summary: '方剂参考摘要' },
  ], { ...inference, knowledge_refs: ['KB_UNRESOLVED_4'] });
  const chip = screen.getByRole('button', { name: '《伤寒论》太阳病第35条' });
  expect(chip.getAttribute('title')).toBe('《伤寒论》太阳病第35条');
  expect(screen.getAllByRole('button', { name: '经典条文参考' })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '展开摘要' }));
  expect(screen.getByText('可读摘要。')).toBeTruthy();
  expect(screen.getByText('参考方剂记录')).toBeTruthy();
  expect(container.innerHTML).not.toMatch(blocked);
  fireEvent.click(chip);
  const modal = screen.getByRole('dialog', { name: '《伤寒论》太阳病第35条' });
  expect(within(modal).getByText('太阳病，头痛发热。')).toBeTruthy();
  expect(modal.textContent).toContain('未附来源位置');
  expect(modal.innerHTML).not.toMatch(blocked);
});

it('篇名不重复拼入出处，未核验正文不显示', () => {
  show([{ ...classic, title: '《金匮要略》', locator: '《金匮要略》·卷一', summary: '仅可读摘要', content: '不可核验的正文', exact_read: false }]);
  fireEvent.click(screen.getByRole('button', { name: '《金匮要略》' }));
  const modal = screen.getByRole('dialog');
  expect(modal.textContent).toContain('卷一');
  expect(modal.textContent).not.toContain('不可核验的正文');
});

it.each([
  [{ path: 'cited', basis_refs: ['《临证医案医方》'] }, '现代成方参考'],
  [{ path: 'modified', basis_refs: ['ev-formula-001'], rationale: '对照《伤寒论》的病机' }, '现代成方参考'],
  [{ path: 'cited', basis_refs: ['待核对出处'] }, '参考方剂'],
  [{ path: 'cited', basis_refs: ['ev-classic-001'] }, '经方原方'],
  [{ path: 'modified', basis_refs: ['《金匮要略》卷一'] }, '经方化裁'],
  [{ path: 'inferred' }, '因机制宜拟方'],
])('按本方明确出处判定标签，而非按路径或无关检索结果 %#', (derivation, label) => {
  show([{ ...classic, title: '《伤寒论》' }, { ...classic, id: 'ev-formula-001', source_type: 'formula', title: '示例方', content: '出处：《临证医案医方》\n功用：样本文字' }], { ...inference, derivation });
  const formula = screen.getByRole('region', { name: 'AI 推荐方剂（参考）' });
  expect(within(formula).getByText(label, { exact: true })).toBeTruthy();
  if (!label.startsWith('经方')) expect(formula.textContent).not.toMatch(/经方原方|经方化裁/);
});


it('分段呈现辨证论述，以五色标注本轮词项，不将内容解析为 HTML', () => {
  const opening = '风寒表虚证参照《伤寒论》，底方用桂枝汤。示例方用生甘草和甘草后下。持续高热或呼吸困难应立即就医。';
  const rest = '<img src=x>黄芪未列入本轮。';
  const { container } = show([{ ...classic, title: '《伤寒论》', summary: '可读摘要。' }], {
    ...inference, syndrome: '风寒表虚证', herbs: [{ name: '甘草' }, { name: '生甘草' }],
    derivation: { path: 'modified', base_formula: '桂枝汤', change_summary: ['保留底方结构'] },
    differentiation_narrative: opening + rest + '\n\n另段单独保留。',
  });
  expect(screen.getByRole('button', { name: '《伤寒论》' }).classList.contains('tcm-formula')).toBe(true);
  const analysis = screen.getByRole('region', { name: '辨证方解与化裁考量' });
  const paragraphs = [...analysis.querySelectorAll('.rs-narrative p')];
  expect(paragraphs.map(node => node.textContent)).toEqual([
    '风寒表虚证参照《伤寒论》，底方用桂枝汤。示例方用生甘草和甘草后下。',
    '持续高热或呼吸困难应立即就医。' + rest,
    '另段单独保留。',
  ]);
  const highlights = (kind: string) => paragraphs.flatMap(p => [...p.querySelectorAll(`.tcm-${kind}`)].map(node => node.textContent));
  expect(highlights('syndrome')).toEqual(['风寒表虚证']);
  expect(highlights('formula')).toEqual(['《伤寒论》', '桂枝汤', '示例方']);
  expect(highlights('herb')).toEqual(['生甘草', '甘草', '黄芪']);
  expect(highlights('process')).toEqual(['后下']);
  expect(highlights('risk')).toEqual(['高热', '呼吸困难', '立即就医']);
  expect(analysis.querySelector('.rs-derivation')?.textContent).toContain('保留底方结构');
  expect(container.querySelector('img')).toBeNull();
});

it('将分号分隔的加减要点渲染为独立列表项', () => {
  const { container } = show([], { ...inference, derivation: {
    path: 'modified', base_formula: '桂枝汤', change_summary: ['保留桂枝； 加入甘草；调整剂量'],
  } });
  const derivation = container.querySelector('.rs-derivation')!;
  expect(derivation.querySelector('.rs-derivation-base')?.textContent).toContain('桂枝汤');
  expect(derivation.querySelector('.rs-derivation-changes > strong')?.textContent).toBe('加减要点：');
  expect([...derivation.querySelectorAll('.rs-derivation-list > li')].map(item => item.textContent)).toEqual(['保留桂枝', '加入甘草', '调整剂量']);
});

it('按句数与转折提示拆分辨证论述', () => {
  const { container } = show([], { ...inference,
    differentiation_narrative: '第一句。第二句。第三句。注意观察变化。继续随访。若出现不适及时就医。',
  });
  const paragraphs = [...container.querySelectorAll('.rs-narrative p')].map(p => p.textContent ?? '');
  expect(paragraphs).toEqual(['第一句。第二句。', '第三句。', '注意观察变化。继续随访。', '若出现不适及时就医。']);
  for (const paragraph of paragraphs) expect(paragraph.match(/[。！？]/g)?.length ?? 0).toBeLessThanOrEqual(2);
});

it('将明确高危、就医边界与硬风险条目和常规复核提示分色', () => {
  show([], inference, {
    readable_opinions: ['留意日常变化。', '持续胸痛应立即就医。'],
    issues: [{ id: 'sample', kind: 'safety', severity: 'hard', description: '这项存在明确冲突。' }],
  });
  const safety = screen.getByRole('region', { name: '安全与复核要点' });
  const texts = (selector: string) => [...safety.querySelectorAll(selector)].map(node => node.textContent);
  expect(texts('.rs-safety-item--risk')).toEqual(['这项存在明确冲突。', '持续胸痛应立即就医。']);
  expect(texts('.rs-safety-item--routine')).toEqual(['留意日常变化。']);
  expect(texts('.rs-safety-item--risk .tcm-risk')).toEqual(['这项存在明确冲突。', '胸痛', '立即就医']);
});

it.each([[1, 'single'], [2, 'multiple']])('中成药 %i 项采用 %s 布局并保留完整两行结构', (count, layout) => {
  show([], { ...inference, cpm_alternatives: [
    { product_name: '示例颗粒', form: '颗粒', source: '第一册', composition_herbs: ['甘草', '大枣'] },
    { product_name: '示例丸', form: '丸剂', source: '第二册', composition_herbs: ['陈皮'] },
  ].slice(0, count) });
  const grid = screen.getByTestId('prescription-cpm-alternatives');
  expect(grid.classList.contains(`rs-cpm-grid--${layout}`)).toBe(true);
  const cards = within(grid).getAllByRole('article');
  expect(cards).toHaveLength(count);
  for (const [index, card] of cards.entries()) {
    const head = card.querySelector('.rs-cpm-heading');
    expect(head?.querySelector('.tcm-formula')?.textContent).toBe(index === 0 ? '示例颗粒' : '示例丸');
    expect(head?.querySelector('.rs-cpm-source')?.textContent).toContain(index === 0 ? '第一册' : '第二册');
    expect(card.querySelector('.rs-cpm-composition .tcm-herb')?.textContent).toBe(index === 0 ? '甘草、大枣' : '陈皮');
    expect(within(card).getByRole('button', { name: '查看详情' }).parentElement).toBe(card);
  }
});


it('按起点、长度及组顺序选择字面和量化匹配', () => {
  const highlight = highlightTerms([['risk', ['相同']], ['formula', ['葛根加半夏汤', '相同']], ['herb', ['葛根']], ['process', ['先煎'], [/先煎\d+分钟/g]]]);
  const { container } = render(<div>{highlight('葛根加半夏汤，相同，先煎20分钟')}</div>);
  expect(container.querySelector('.tcm-formula')?.textContent).toBe('葛根加半夏汤');
  expect(container.querySelector('.tcm-risk')?.textContent).toBe('相同');
  expect(container.querySelector('.tcm-process')?.textContent).toBe('先煎20分钟');
});

it('煎服说明拆分三阶段并标记药味、参数和警示', () => {
  const text = '葛根加水800ml煮沸后小火煎20分钟，滤取300ml。分2次温服，首服后观察。若心悸停止服用并立即就医。';
  expect(decoctionParagraphs(text)).toHaveLength(3);
  const { container } = show([], { ...inference, decoction_instructions: text });
  const methods = container.querySelector('.rs-methods')!;
  expect(methods.querySelectorAll('p')).toHaveLength(3);
  expect(methods.querySelector('.tcm-herb')?.textContent).toBe('葛根');
  expect([...methods.querySelectorAll('.tcm-process')].map(node => node.textContent)).toEqual(['煎服与分次：', '800ml', '20分钟', '300ml', '分2次温服']);
  expect([...methods.querySelectorAll('.tcm-risk')].some(node => node.textContent === '停止服用')).toBe(true);
});
