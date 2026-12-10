import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { CPMAlternativeItem, EvidenceItemView, FinalPack, Inference, Review, RetryRequest } from '../../types/api';
import { readableAnalysisText as read } from './ConsultPanel';
import { formatReviewText, hasCurrentFormula, noCurrentFormulaMessage, suggestedDoseLabel } from './recommendationDisplay';
import HerbTable from './HerbTable';
import { TCM_FORMULAS, TCM_HERBS } from '../../chatcore/tcmHighlight';
import CpmDetailModal, { ReadingModal } from './CpmDetailModal';

const bands = {
  green: ['绿标 · 平稳通过', 'badge-success'], amber: ['黄标 · 提示与条件', 'badge-warning'], red: ['红标 · 硬风险警示', 'badge-danger'],
};
const sourceStatus = { ok: '', no_match: '未找到相关参考', unavailable: '参考暂不可用', failure: '参考暂不可用' };
const challengeResults: Record<string, string> = { supported: '依据经核验可成立', insufficient: '依据不足 · 风险不降低', invalid: '依据不可核验 · 风险不降低', unavailable: '未取得有效答复' };
const unavailable = '本次未提供';
const unique = (values: string[]) => [...new Set(values.filter(Boolean))];
const normal = (text: string) => text.replace(/^(?:【[^】]+】\s*)+/, '').replace(/[\p{P}\p{Z}\s]+/gu, '');
const han = /\p{Script=Han}/u;
const processTerms = ['先煎', '后下', '包煎', '生用', '炙用', '酒制', '醋制', '冲服', '烊化', '另煎', '另炖', '分次服', '分次温服', '武火煮沸', '小火煎', '微火煎', '文火煎', '撇去浮沫', '少量进食后服', '温覆取遍身微汗', '遍身微汗', '微汗', '不必尽剂', '中病即止', '温服'];
const riskTerms = ['呼吸困难', '胸痛', '高热', '过量', '超量', '慎用', '禁忌', '忌用', '禁用', '忌服', '禁服', '不宜同用', '不可同用', '十八反', '十九畏', '立即就医', '及时就医', '尽快就医', '就近就医', '就医', '急诊', '急救', '忌', '禁', '避免生冷和饮酒', '避免生冷', '停止服用', '过汗伤津', '心悸', '胸闷', '明显头晕', '汗出过多', '意识异常', '剧烈头痛', '颈部明显强直', '皮疹', '不再按普通外感自行处理'];
const syndromeAnchors = ['太阳伤寒', '风寒束表', '风寒表实', '风寒表虚', '卫阳被遏', '经输不利', '太阳经输不利', '辛温发汗解表', '升津舒筋', '解肌散寒', '调和营卫', '清热生津', '温阳化气', '益气养阴', '遍身微汗', '过汗伤津', '津液耗伤', '里热', '寒饮'];
const decoctionProcessTerms = ['先煎', '后下', '包煎', '冲服', '烊化', '另煎', '另炖', '微汗'];
const decoctionRiskTerms = ['避免生冷和饮酒', '避免生冷', '停止服用', '立即就医', '及时就医', '尽快就医', '就近就医', '禁忌', '禁用', '慎用'];
const decoctionPatterns = [/\d+(?:[—\-~至]\d+)?\s*(?:ml|mL|毫升|升|碗)/g, /\d+(?:[—\-~至]\d+)?\s*(?:分钟|小时)/g, /分\d+次(?:温|冷|热)?服|每日\d+次|日\d+次/g];
const riskPattern = new RegExp(riskTerms.join('|'));
type TcmTone = 'syndrome' | 'formula' | 'herb' | 'process' | 'risk';

export function highlightTerms(groups: [TcmTone, string[], RegExp[]?][], includeBookTitles = false) {
  return (text: string): ReactNode => {
    const matches: { start: number; term: string; tone: TcmTone; order: number }[] = [];
    groups.forEach(([tone, terms, patterns = []], order) => {
      for (const term of terms) {
        if (!term) continue;
        let pos = text.indexOf(term);
        while (pos !== -1) { matches.push({ start: pos, term, tone, order }); pos = text.indexOf(term, pos + 1); }
      }
      for (const source of patterns) {
        const pattern = new RegExp(source.source, source.flags.includes('g') ? source.flags : source.flags + 'g');
        for (const match of text.matchAll(pattern)) if (match[0]) matches.push({ start: match.index!, term: match[0], tone, order });
      }
    });
    if (includeBookTitles) for (const match of text.matchAll(/《[^《》\r\n]+》/g)) matches.push({ start: match.index!, term: match[0], tone: 'formula', order: groups.findIndex(([tone]) => tone === 'formula') });
    matches.sort((a, b) => a.start - b.start || b.term.length - a.term.length || a.order - b.order);
    const nodes: ReactNode[] = [];
    let end = 0;
    for (const { start, term, tone } of matches) {
      if (start < end) continue;
      if (start > end) nodes.push(text.slice(end, start));
      nodes.push(<span className={`tcm-term tcm-${tone}`} key={start}>{term}</span>);
      end = start + term.length;
    }
    return end ? [...nodes, text.slice(end)] : text;
  };
}
export const highlightHerbText = highlightTerms([['herb', [...TCM_HERBS]]]);
export const highlightRiskText = highlightTerms([['risk', riskTerms], ['formula', [...TCM_FORMULAS]], ['herb', [...TCM_HERBS]]], true);
export const highlightDecoctionText = (text: string, herbs: string[] = []) => highlightTerms([['risk', decoctionRiskTerms], ['herb', [...herbs, ...TCM_HERBS]], ['process', decoctionProcessTerms, decoctionPatterns]])(text);
const safetyHighlighter = (formula: string[], herbs: string[]) => highlightTerms([['risk', riskTerms], ['formula', [...formula, ...TCM_FORMULAS]], ['herb', [...herbs, ...TCM_HERBS]]], true);

export function decoctionParagraphs(text: string) {
  const blocks = text.split(/\n+/).map(block => block.trim()).filter(Boolean);
  if (blocks.length !== 1) return blocks;
  const block = blocks[0];
  const warning = /若(?:心悸|出现)|出现呼吸困难|停止服用|立即就医/.exec(block);
  const warningIndex = warning?.index ?? block.length;
  const beforeWarning = block.slice(0, warningIndex);
  const dosing = /分\d+次(?:温|冷|热)?服|每次约?|首服后/g;
  let split = -1;
  for (const match of beforeWarning.matchAll(dosing)) {
    if (/滤取|煮沸|煎/.test(beforeWarning.slice(0, match.index))) { split = match.index!; break; }
  }
  return [split >= 0 ? block.slice(0, split) : beforeWarning, split >= 0 ? block.slice(split, warningIndex) : '', block.slice(warningIndex)].map(part => part.trim()).filter(Boolean);
}

function narrativeParagraphs(text: string) {
  return text.split(/\r?\n+/).flatMap(block => {
    const sentences = (block.match(/[^。！？]+[。！？]?/g) ?? []).map(sentence => sentence.trim()).filter(Boolean);
    const paragraphs: string[] = [];
    let current = '';
    let count = 0;
    for (const sentence of sentences) {
      if (current && (count >= 2 || current.length >= 75 || /^(?:鉴别|排除|注意|禁忌|煎服|随访|转归|若出现|停服)/.test(sentence))) {
        paragraphs.push(current);
        current = '';
        count = 0;
      }
      current += sentence;
      count++;
    }
    if (current) paragraphs.push(current);
    return paragraphs;
  });
}
const readingCharacters = /^[\p{Script=Han}\p{M}\d \t《》〈〉「」『』【】〔〕（）“”‘’、，。；：！？％…—·,:;!?()]+$/u;
const internalTitleSuffix = /\s*(?:#L\d+(?:-L?\d+)?|(?:KB_|CPM_|chunk_|ev-)[\w-]+)\s*$/i;
const internalLocationTail = /\s+(?=(?:[a-z]:[\\/]|[a-z][\w+.-]*:\/\/|[\\/]|[^\s《》]+[\\/]|[^\s《》]+\.(?:jsonl?|md|txt|sqlite|db)(?=$|[\s#]))).*/i;
const normalizeEvidence = (value: unknown) => typeof value === 'string'
  ? value.replace(/\p{Cf}/gu, '').replace(/[Ａ-Ｚａ-ｚ０-９＿＃．／＼＝]/g, character => character.normalize('NFKC')).trim() : '';

function evidenceText(value: unknown, mode: 'title' | 'locator' | 'body', id?: string) {
  const internalId = normalizeEvidence(id);
  const safe = (text: string) => text !== '已关联参考资料' && !(internalId && (text === internalId || (han.test(internalId) && text.includes(internalId)))) && han.test(text)
    && readingCharacters.test(mode === 'body' ? text.replace(/(?<=\d)\.(?=\d)/g, '').replace(/(?<=\d)\s*(?:mg|kg|g|mL)\b/g, '') : text);
  return normalizeEvidence(value).split(/\r?\n/).map(line => {
    if (/[{}\[\]"'`=<>]/.test(line)) return '';
    if (mode === 'locator') return safe(line.trim()) ? line.trim() : '';
    if (mode === 'title') {
      let title = line.replace(/^(?:classic|formula)\s*[:：]\s*/i, '').replace(internalLocationTail, '').trim();
      while (internalTitleSuffix.test(title)) title = title.replace(internalTitleSuffix, '').trim();
      return safe(title) ? title : '';
    }
    if (/[/\\]/.test(line)) return '';
    return line.split(/(?<=[。！？；])/).filter(part => safe(part.trim())).join('').trim();
  }).filter(Boolean).join(mode === 'body' ? '\n' : ' ');
}

function evidenceCopy(entry: EvidenceItemView) {
  const title = evidenceText(entry.title, 'title', entry.id);
  const locator = evidenceText(entry.locator, 'locator', entry.id);
  const excerpt = evidenceText(entry.excerpt, 'body', entry.id);
  return {
    title: title ? [title, locator && !normal(title).includes(normal(locator)) && !normal(locator).includes(normal(title)) ? locator : ''].filter(Boolean).join(' · ')
      : (entry.source_type === 'formula' ? '参考方剂记录' : '经典条文参考'),
    locator,
    excerpt,
    summary: evidenceText(entry.summary, 'body', entry.id) || excerpt,
    content: evidenceText(entry.content, 'body', entry.id),
  };
}

function EvidenceBar({ pack, inference, historical }: { pack?: FinalPack | null; inference?: Inference; historical: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<{ entry: EvidenceItemView; trigger: HTMLElement } | null>(null);
  const id = useId();
  const evidence = pack?.evidence;
  const items = evidence?.items ?? [];
  const refs = unique([...(inference?.knowledge_refs ?? []), ...(inference?.derivation?.basis_refs ?? [])]);
  const linked = new Set(refs);
  const resolved = new Set(items.flatMap(item => [item.id, item.locator, item.title]));
  const entries = items.map(entry => ({ entry, copy: evidenceCopy(entry) })).filter(({ entry, copy }) =>
    linked.has(entry.id) || linked.has(entry.locator ?? '') || linked.has(entry.title ?? '') || copy.summary);
  const legacy = refs.filter(ref => !resolved.has(ref)).map(ref => {
    const [heading, ...citation] = ref.split(/[:：]/);
    const hasReadableHeading = citation.length > 0 && !!evidenceText(heading, 'title');
    const entry: EvidenceItemView = {
      id: `legacy:${ref}`, title: hasReadableHeading ? heading : ref, locator: null,
      summary: hasReadableHeading ? ref : null, excerpt: null, exact_read: false,
      source_type: /^(?:ev-formula[-_]|formula:|CPM_)/i.test(ref) ? 'formula' : 'classic', content_sha256: null,
    };
    return { entry, copy: evidenceCopy(entry) };
  });
  const all = [...entries, ...legacy];
  const chips = all.filter(({ entry }) => entry.source_type !== 'formula').slice(0, 3);
  const reading = selection && (all.find(({ entry }) => entry.id === selection.entry.id) ?? { entry: selection.entry, copy: evidenceCopy(selection.entry) });
  const readableOriginal = reading?.entry.exact_read && (reading.copy.content || reading.copy.excerpt);
  return <section className="p2-card rs-classics" aria-label="对症典籍参考">
    <div className="rs-classic-head">
      <h3>对症典籍参考</h3><span className={`badge ${all.length ? 'badge-accent' : 'badge-neutral'}`}>{all.length} 条参考</span>
      <div className="rs-classic-chips">{chips.map(({ entry, copy }) => <button className="btn rs-classic-chip tcm-formula" key={entry.id} type="button" title={copy.title} onClick={event => setSelection({ entry, trigger: event.currentTarget })}>{copy.title}</button>)}</div>
      <button type="button" className="btn btn-ghost" aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起摘要' : '展开摘要'}</button>
    </div>
    {!all.length && evidence && <div className="rs-classic-status">{(['classic', 'formula'] as const).map(source => sourceStatus[evidence.source_status?.[source]] && <span key={source}>{source === 'classic' ? '典籍' : '方剂'}：{sourceStatus[evidence.source_status[source]]}</span>)}</div>}
    {expanded && <div id={id} className="rs-classic-body">
      {!!all.length && (['classic', 'formula'] as const).map(source => evidence && sourceStatus[evidence.source_status?.[source]] && <p key={source}>{source === 'classic' ? '典籍' : '方剂'}：{sourceStatus[evidence.source_status[source]]}</p>)}
      {all.length ? all.map(({ entry, copy }) => <button type="button" key={entry.id} className="btn p2-evidence-trigger" onClick={event => setSelection({ entry, trigger: event.currentTarget })}>
        <strong>{copy.title}</strong><span>{copy.summary || '暂无法核对原文'}</span>
      </button>) : <p>{historical ? '本轮未保存可读的典籍条目。' : '当前暂无可读条目。'}</p>}
    </div>}
    {selection && reading && <ReadingModal title={reading.copy.title} trigger={selection.trigger} onClose={() => setSelection(null)}>
      <section className="rs-detail-field" data-testid="p2-evidence-reading" aria-label="原文参考">
        <p>{reading.entry.source_type === 'formula' ? '方剂库参考' : '典籍参考'} · {reading.copy.locator || '未附来源位置'}</p>
        {readableOriginal ? <><h4>{reading.copy.content && reading.copy.content === normalizeEvidence(reading.entry.content) ? '条文原文' : '已核验节选'}</h4><p>{readableOriginal}</p></> : <p>暂无法核对原文</p>}
        <button type="button" className="btn" onClick={() => setSelection(null)}>返回参考列表</button>
      </section>
    </ReadingModal>}
  </section>;
}

const classicalBooks = new Set(['伤寒论', '金匮要略', '温病条辨', '温热论', '温疫论', '外台秘要', '千金要方', '备急千金要方', '千金翼方', '太平惠民和剂局方', '小儿药证直诀', '脾胃论', '丹溪心法', '医宗金鉴']);
const isClassicalSource = (source: string) => classicalBooks.has(source.match(/^《([^》]+)》/)?.[1] ?? source.split(/[\s·：:卷篇第]/)[0]);
const modernSources = /临证医案医方|现代成方|医院经验方|现代经验方/;

function formulaSourceLabel(inference: Inference, evidence: EvidenceItemView[]) {
  const derivation = inference.derivation;
  const path = derivation?.path;
  if (path === 'modern' || path === 'modern_reference') return '现代成方参考';
  if (path === 'inferred') return '因机制宜拟方';
  if (path !== 'cited' && path !== 'modified') return '';

  const refs = derivation?.basis_refs ?? [];
  const linked = evidence.filter(entry => refs.some(ref => ref === entry.id || ref === entry.title || ref === entry.locator));
  const formulaSources = linked.filter(entry => entry.source_type === 'formula' && entry.exact_read)
    .map(entry => evidenceText(entry.content?.match(/^出处[：:]\s*(.+)$/m)?.[1], 'title'));
  const sources = [evidenceText(derivation?.base_formula, 'title'), ...refs.map(ref => evidenceText(ref, 'title')),
    ...linked.filter(entry => entry.source_type === 'classic' && entry.exact_read).map(entry => evidenceText(entry.title, 'title')), ...formulaSources];
  if (sources.some(source => modernSources.test(source))) return '现代成方参考';
  const hasClassicalSource = formulaSources.length ? formulaSources.every(isClassicalSource) : sources.some(isClassicalSource);
  return hasClassicalSource ? (path === 'cited' ? '经方原方' : '经方化裁') : '参考方剂';
}

export function mergeDecoctionMethods(herbs: NonNullable<Inference['herbs']>) {
  const groups = new Map<string, { herbName: string; method: string }[]>();
  for (const herb of herbs) {
    const method = read(herb.decoction_method);
    const cleaned = method.replace(/先煎结束后|先煎后(?:入|下|加)/g, '');
    const tags = unique(cleaned.match(/先煎|后下|包煎|冲服|烊化|另煎|另炖/g) ?? []).filter(
      tag => tag !== '先煎' || !/同煎|共煎|常规|后加入/.test(method),
    );
    const herbName = read(herb.name) || read(herb.herb) || '药味未注明';
    for (const tag of tags) {
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag)!.push({ herbName, method });
    }
  }
  return [...groups].map(([tag, group]) => {
    const herbNames = unique(group.map(item => item.herbName));
    const namesPattern = [...herbNames].sort((a, b) => b.length - a.length)
      .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\function Formula({ inference, evidence }: { inference: Inference; evidence: EvidenceItemView[] }) {')).join('|');
    const references = new RegExp(`(?:与|同|和)(?:${namesPattern})(?:[、与同和](?:${namesPattern}))*(?:同|共|一起)?`, 'g');
    const leadingTag = new RegExp(`^(?:${tag}[：:，,\\s]*)+`);
    const items = group.map(item => ({ ...item, cleanDetail: item.method.replace(references, '')
      .replace(leadingTag, '').replace(/^[，,；;、\s]+|[，,；;、\s]+$/g, '') }));
    const durations = items.map(item => unique(item.cleanDetail.match(/\d+(?:[—\-~至]\d+)?\s*(?:分钟|小时|ml|mL|毫升)/g) ?? []));
    const conflicting = durations.some((values, index) => durations.some((other, otherIndex) =>
      index !== otherIndex && values.some(value => other.some(candidate => candidate !== value))));
    if (conflicting) return `${tag}：${items.map(item => `${item.herbName}${item.cleanDetail ? `（${item.cleanDetail}）` : ''}`).join('、')}`;
    const allClauses = unique(items.flatMap(item => item.cleanDetail.split(/[，,；;]+/).map(clause => clause.trim())));
    const clauses = allClauses.filter(clause => !allClauses.some(other => other !== clause && other.includes(clause)));
    return `${tag}：${herbNames.join('、')}${clauses.length ? `（${clauses.join('，')}）` : ''}`;
  });
}

function Formula({ inference, evidence }: { inference: Inference; evidence: EvidenceItemView[] }) {
  const herbs = inference.herbs ?? [];
  const path = formulaSourceLabel(inference, evidence);
  const hasFormula = inference.plan_action !== 'maintain_or_no_new' && hasCurrentFormula(inference);
  const methods = mergeDecoctionMethods(herbs);
  const currentHerbs = herbs.flatMap(herb => [read(herb.name), read(herb.herb)]);
  const instructions = read(inference.decoction_instructions);
  const pace = read(inference.dose_rationale);
  const paceKey = normal(pace);
  const showPace = !!paceKey && !normal(instructions).includes(paceKey);
  return <section className="p2-card" aria-label="AI 推荐方剂（参考）">
    <div className="rs-title-row"><h3>AI 推荐方剂（参考）</h3>{hasFormula && <div className="rs-title-meta"><strong className="tcm-formula" title={read(inference.prescription_name) || undefined}>{read(inference.prescription_name) || '方名未注明'}</strong>{path && <span className="badge tcm-formula">{path}</span>}<span className="badge badge-neutral">{herbs.length} 味</span></div>}</div>
    {hasFormula ? <><HerbTable herbs={herbs} /><div className="rs-decoction">
      <h4>建议剂数与煎服顺序</h4>
      <div className="rs-decoction-body">
        <div className="rs-dose"><span className="t-meta">建议剂数</span><strong className="tcm-syndrome">{suggestedDoseLabel(inference)}</strong></div>
        <div className="rs-methods">
          {methods.length > 0 && <div className="rs-title-meta">{methods.map(method => <span className="badge tcm-process" key={method}>{method}</span>)}</div>}
          {decoctionParagraphs(instructions || '煎服说明未明确').map((paragraph, index) => <p key={index}>{index === 0 && <strong className="tcm-process">煎服与分次：</strong>}{highlightDecoctionText(paragraph, currentHerbs)}</p>)}
          {showPace && <p className="t-meta rs-dose-rationale">{highlightDecoctionText(pace, currentHerbs)}</p>}
        </div>
      </div>
    </div></> : <p>{read(inference.branch_rationale) || noCurrentFormulaMessage}</p>}
  </section>;
}

function CpmCards({ pack, inference }: { pack?: FinalPack | null; inference: Inference }) {
  const [selection, setSelection] = useState<{ product: CPMAlternativeItem; trigger: HTMLElement } | null>(null);
  const status = pack?.cpm_status ?? inference.cpm_status;
  const products = status === 'blocked' ? [] : pack?.cpm_alternatives ?? inference.cpm_alternatives ?? [];
  const empty = status === 'blocked' ? '本次中成药参考因安全原因未展示。' : status === 'empty' ? '本次分析明确无中成药备选。' : status === 'pending' || status === 'matching' ? '正在匹配标准库参考…' : '本次分析暂无中成药参考结果。';
  return <section className="p2-card rs-cpm" aria-label="中成药应急参考">
    <div className="rs-title-row"><h3>中成药应急参考</h3>{!!products.length && <span className="badge badge-accent">库内收录 {products.length} 项</span>}</div>
    {!!products.length ? <div className={`rs-cpm-grid rs-cpm-grid--${products.length === 1 ? 'single' : 'multiple'}`} data-testid="prescription-cpm-alternatives">{products.map((product, index) => {
      const composition = product.composition_herbs?.filter(Boolean) ?? [];
      const ingredients = composition.length ? composition : product.overlap_herbs ?? [];
      return <article className="rs-cpm-card" key={`${product.product_id || product.product_name}:${index}`}>
        <div className="rs-cpm-heading">
          <strong className="tcm-formula">{product.product_name}</strong>{product.form && <span className="badge badge-neutral">{product.form}</span>}
          <span className="rs-cpm-source t-meta">标准出处：{product.source || '未记录'}</span>
        </div>
        <button className="btn btn-sm" type="button" data-testid="cpm-detail-btn" onClick={event => setSelection({ product, trigger: event.currentTarget })}>查看详情</button>
        <p className="rs-cpm-composition">{ingredients.length ? <>{composition.length ? '主要组成：' : '共有药味：'}<span className="tcm-herb">{ingredients.join('、')}</span></> : '组成摘要未记录'}</p>
      </article>;
    })}</div> : <p role="status" data-testid={status === 'blocked' || status === 'empty' ? 'prescription-cpm-alternatives' : undefined}>{empty}</p>}
    {status !== 'blocked' && selection && <CpmDetailModal product={selection.product} trigger={selection.trigger} onClose={() => setSelection(null)} />}
  </section>;
}

const auditLabels = new Map([
  ['dose_unit', '剂量与单位'], ['compatibility', '配伍'], ['toxicity', '安全性'], ['citation', '依据核对'],
  ['internal_conflict', '内容一致性'], ['fact_conflict', '事实一致性'], ['missing_condition', '适用条件'],
  ['reasoning_summary', '辨证说明'], ['suggested_doses', '建议剂数'], ['dose_rationale', '剂数依据'], ['processing', '饮片炮制'],
  ['prescription_name', '参考方剂'], ['decoction_instructions', '煎服说明'], ['syndrome', '辨证方向'],
]);
const auditPointer = /(?<![\/\\:\p{L}\d_])`?\/(?:herbs\/\d+\/(?:processing|dose_gram|dose_original)|reasoning_summary|suggested_doses|dose_rationale|prescription_name|decoction_instructions|syndrome)(?![\w~/.-])`?/giu;
const auditReferences = /(?:facts|candidate|rules)\s*[:：]\s*[^\s，。；！？、）)】]+|\b(?:ev-|KB_|CPM_|chunk_|qc-)[\w-]+/gi;

function cleanEvidenceText(value: unknown, mode: 'prose' | 'label' | 'reference' = 'prose') {
  const text = normalizeEvidence(value);
  if (mode === 'reference') return evidenceText(text, 'locator');
  if (mode === 'label') {
    if (/^\/(?:inference\/)?herbs\/\d+\/processing$/i.test(text)) return read(text);
    return auditLabels.get(text.replace(/^\//, '').toLowerCase()) ?? evidenceText(text, 'locator');
  }
  return text.split(/(?<=[。！？；\n])/).map(sentence => {
    const copy = sentence.replace(auditReferences, '')
      .replace(auditPointer, pointer => {
        const path = pointer.replace(/`/g, '').toLowerCase();
        return auditLabels.get(path.slice(1)) ?? formatReviewText(path);
      })
      .replace(/(?<=\d)\s*(mg|kg|g|mL)\b/g, (_, unit: string) => ({ mg: '毫克', kg: '千克', g: '克', mL: '毫升' })[unit] ?? unit)
      .trim();
    if (/[/\\]|[{}"'=<>]|\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/i.test(copy)) return '';
    const plain = formatReviewText(copy);
    return han.test(plain) && readingCharacters.test(plain.replace(/(?<=\d)[.%](?=\d|$)/g, '')) ? plain : '';
  }).filter(Boolean).join('');
}

function AuditList({ values }: { values: string[] }) {
  const lines = values.filter(Boolean);
  return lines.length > 0 && <ul>{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>;
}

function ReviewSummary({ review, retry, riskNotes, status, hideSummary, highlightSafetyText, children }: { review?: Review | null; retry?: RetryRequest | null; riskNotes: string[]; status: string; hideSummary: boolean; highlightSafetyText: (text: string) => ReactNode; children?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const returnToToggle = useRef(false);
  useLayoutEffect(() => {
    if (expanded || !returnToToggle.current) return;
    returnToToggle.current = false;
    const button = toggle.current;
    button?.focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: 'nearest', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth' });
  }, [expanded]);
  const band = review?.band && bands[review.band];
  const issues = review?.issues ?? [];
  const max = 4;
  const points: { text: string; key: string; hard: boolean }[] = [];
  const candidates = [
    { value: review?.readable_opinions?.[0] ?? (review?.opinion && formatReviewText(review.opinion)), hard: false },
    ...issues.filter(issue => issue.severity === 'hard').map(issue => ({ value: issue.description, hard: true })),
    ...[
      ...riskNotes, ...(review?.readable_opinions?.slice(1) ?? []), ...(retry?.retry_reasons ?? []), ...(retry?.correction_requests ?? []), ...(retry?.objections ?? []),
      ...(review?.readable_opinions?.length ? [] : review?.objections ?? []), ...(review?.unresolved_conflicts ?? []), review?.modern_note,
    ].map(value => ({ value, hard: false })),
  ];
  for (const { value, hard } of candidates) {
    for (const sentence of read(value).split(/(?<=[。！？；])/)) {
      const text = sentence.trim();
      const key = normal(text);
      if (!key || /方剂组成第\s*\d+\s*味|未提供本地确定性|未列清|契约异常/.test(text)) continue;
      const duplicate = points.find(point => point.key === key || (key.length > 8 && (point.key.includes(key) || key.includes(point.key))));
      if (duplicate) {
        if (hard) duplicate.hard = true;
      } else if (points.length < max) points.push({ text, key, hard });
    }
  }
  const seen = new Set<string>();
  const auditText = (value: unknown) => cleanEvidenceText(value).split(/(?<=[。！？；\n])/).filter(sentence => {
    const key = normal(sentence.trim());
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join('').trim();
  const opinion = expanded ? auditText(review?.opinion) : '';
  const readableOpinions = expanded ? (review?.readable_opinions ?? []).map(auditText).filter(Boolean) : [];
  const classicalNote = expanded ? auditText(review?.classical_note) : '';
  const modernNote = expanded ? auditText(review?.modern_note) : '';
  const auditIssues = expanded ? issues.map(issue => ({
    target: cleanEvidenceText(issue.target, 'label'),
    detail: [auditText(issue.description), auditText(issue.correction_request)].filter(Boolean).join(' '),
    sources: unique((issue.basis_refs ?? []).map(ref => cleanEvidenceText(ref, 'reference'))),
  })).filter(({ target, detail, sources }) => target || detail || sources.length) : [];
  const unchecked = expanded ? (review?.unchecked ?? []).map(item => {
    const dimension = cleanEvidenceText(item.dimension, 'label');
    const reason = auditText(item.reason);
    return [dimension, reason].filter(Boolean).join('：');
  }).filter(Boolean) : [];
  const followUpGroups = expanded ? [
    ['未核验项目', unchecked],
    ['质控异议', (review?.objections ?? []).map(auditText).filter(Boolean)],
    ['待厘清矛盾', (review?.unresolved_conflicts ?? []).map(auditText).filter(Boolean)],
    ['重推依据', [...(retry?.retry_reasons ?? []), ...(retry?.objections ?? []), ...(retry?.correction_requests ?? [])].map(auditText).filter(Boolean)],
  ] as const : [];
  const confidence = expanded ? auditText(review?.confidence_display) : '';
  const challenge = expanded ? cleanEvidenceText(review?.challenge) : '';
  const challengeReply = expanded ? cleanEvidenceText(review?.challenge_reply?.rationale) : '';
  const challengeReason = expanded ? cleanEvidenceText(review?.challenge_result_reason) : '';
  return <section className="p2-card p2-review" data-testid="p2-review" aria-label="安全与复核要点">
    <div className="rs-title-row"><h3>安全与复核要点</h3>{band && <span className={`badge ${band[1]}`} data-testid="review-band-badge">{band[0]}</span>}</div>
    <div data-testid="review-opinion-section"><div data-testid="review-opinion-card">
      {!hideSummary && (points.length ? <ul className="rs-safety-list">{points.map(({ text, key, hard }, index) => {
        const hasRiskTerms = riskPattern.test(text);
        return <li key={key} className={`rs-safety-item--${hard || hasRiskTerms ? 'risk' : 'routine'}`} data-testid={index === 0 ? 'review-opinion-text' : undefined}>
          {hard && !hasRiskTerms ? <span className="tcm-term tcm-risk">{highlightSafetyText(text)}</span> : highlightSafetyText(text)}
        </li>;
      })}</ul> : <p data-testid="review-opinion-text">{review ? '未记录审核意见' : status}</p>)}
    </div></div>
    {children}
    {review && <><button ref={toggle} type="button" className="btn btn-ghost" data-testid="review-details-toggle" aria-controls={id} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起完整核查记录' : '查看完整核查记录'}</button>
      {expanded && <div id={id} className="rs-audit">
        {(opinion || readableOpinions.length > 0 || classicalNote || modernNote || confidence) && <div className="rs-audit-group">
          {(opinion || readableOpinions.length > 0) && <p><strong>复核意见：</strong>{highlightSafetyText([opinion, ...readableOpinions].filter(Boolean).join(' '))}</p>}
          {classicalNote && <p><strong>经方：</strong><span data-testid="review-classical-note">{highlightSafetyText(classicalNote)}</span></p>}
          {modernNote && <p><strong>现代约束：</strong><span data-testid="review-modern-note">{highlightSafetyText(modernNote)}</span></p>}
          {confidence && <p>{confidence}</p>}
        </div>}
        {auditIssues.length > 0 && <section className="rs-audit-group"><h4>逐项核查</h4>
          <ul className="rs-audit-issues">{auditIssues.map(({ target, detail, sources }, index) => <li key={index}>
            {target && <><strong>{target}</strong>{detail ? '：' : ''}</>}{highlightSafetyText(detail)}
            {sources.length > 0 && <p className="rs-audit-refs">参考：{sources.map((source, index) => <span key={source}>{index > 0 && '、'}{source}</span>)}</p>}
          </li>)}</ul>
        </section>}
        {followUpGroups.some(([, lines]) => lines.length) && <div className="rs-audit-group">
          {followUpGroups.filter(([, lines]) => lines.length).map(([label, lines]) => <section className="rs-audit-inline" key={label}><h4>{label}</h4><p>{lines.join(' ')}</p></section>)}
        </div>}
        {review.challenge && <section className="rs-audit-group" data-testid="review-challenge-box"><h4>系统代替你追问：该建议为何成立</h4>{challenge && <p>{challenge}</p>}
          <p>{review.challenge_status === 'pending' ? '正在请求推理席回应' : review.challenge_reply ? '已收到推理席答辩' : '反问未完成'}</p>
          {review.challenge_reply && <div className="rs-audit-group" data-testid="challenge-reply-content"><p>推理席答辩立场：{review.challenge_reply.stance === 'maintain' ? '维持当前候选' : review.challenge_reply.stance === 'narrow' ? '建议收窄范围' : '无法维持当前建议'}</p>{challengeReply && <p>{highlightSafetyText(challengeReply)}</p>}<AuditList values={(review.challenge_reply.proposed_changes ?? []).map(value => cleanEvidenceText(value))} /></div>}
          {review.challenge_result && <p data-testid="challenge-result-badge">{challengeResults[review.challenge_result] ?? '依据待核验'}</p>}
          {review.challenge_result && review.challenge_result !== 'supported' && <p>{highlightSafetyText(challengeReason || '该答辩未提供可核验依据')}；风险等级不因此降低。</p>}
        </section>}
        <button type="button" className="btn rs-audit-collapse" data-testid="review-details-collapse-bottom" aria-controls={id} onClick={() => {
          returnToToggle.current = true;
          setExpanded(false);
        }}>收起完整核查记录 <span aria-hidden="true">▴</span></button>
      </div>}
    </>}
  </section>;
}

export default function ResultFlow({ pack, review, historical, blocked, reviewStatus, pendingReview, retry, riskDialogOpen, retryActions, supplementary }: {
  pack?: FinalPack | null; review?: Review | null; historical: boolean; blocked: boolean; reviewStatus: string; pendingReview?: boolean;
  retry?: RetryRequest | null; riskDialogOpen?: boolean; retryActions?: ReactNode; supplementary?: ReactNode;
}) {
  const inference = pack?.inference;
  const timing = pack?.timing ?? pack?.analysis_run;
  const timingLabel = [timing?.reasoning_duration_ms != null ? `推理 ${(timing.reasoning_duration_ms / 1000).toFixed(1)}s` : '', timing?.review_duration_ms != null ? `复核 ${(timing.review_duration_ms / 1000).toFixed(1)}s` : ''].filter(Boolean).join(' · ');
  const pathogenesis = read(inference?.pathogenesis ?? inference?.['病机']);
  const treatment = read(inference?.treatment_principle ?? inference?.['治法']);
  const narrative = read(inference?.differentiation_narrative);
  const derivation = inference?.derivation;
  const syndrome = read(inference?.syndrome);
  const baseFormula = read(derivation?.base_formula);
  const currentHerbs = (inference?.herbs ?? []).flatMap(herb => [read(herb.name), read(herb.herb)]).filter(name => han.test(name));
  const highlightSafetyText = safetyHighlighter([read(inference?.prescription_name), baseFormula], currentHerbs);
  const highlightSyndromeSection = highlightTerms([['risk', riskTerms], ['syndrome', [syndrome, ...syndromeAnchors]], ['formula', [read(inference?.prescription_name), ...TCM_FORMULAS]], ['process', ['遍身微汗', '微汗', '温服', '先煎', '后下']]], true);
  const highlightNarrative = highlightTerms([
    ['risk', riskTerms], ['syndrome', [syndrome]], ['formula', [read(inference?.prescription_name), baseFormula, ...TCM_FORMULAS]],
    ['herb', [...currentHerbs, ...TCM_HERBS]], ['process', processTerms],
  ], true);
  const changes = unique([...(derivation?.change_summary ?? []), derivation?.rationale ?? ''].map(read)).filter(text => !normal(narrative).includes(normal(text)));
  const changeItems = changes.flatMap(change => change.split(/[；;]+/).map(item => item.trim()).filter(Boolean));
  const factSource = pack?.fact_source === 'ledger' ? '已归档核对记录' : pack?.fact_source === 'dialogue_only' ? '仅对话陈述（未核对既往病程）' : '';
  return <>
    {timingLabel && <span className="badge badge-neutral" aria-label="分项耗时">{timingLabel}</span>}
    {!blocked && <EvidenceBar pack={pack} inference={inference} historical={historical} />}
    {!blocked && inference && <div data-testid="p2-results" className="rs-results">
      <section className="p2-card" aria-label="辨证定性"><div className="rs-title-row"><h3>辨证定性</h3><span className="badge badge-neutral">{review?.band ? bands[review.band]?.[0] : reviewStatus}</span></div>
        <div className="rs-syndrome tcm-syndrome">{syndrome || '证型未明确'}</div>{factSource && <p className="t-meta">事实来源：{factSource}</p>}
        {pendingReview && <p role="status">建议已生成，正在独立复核</p>}
        <details className="rs-dx-details">
          <summary className="rs-dx-summary">
            <span>核心病机与确立治法</span>
            <span className="rs-dx-summary-hint">展开理法详解</span>
          </summary>
          <dl className="rs-dx-grid"><div><dt>核心病机</dt><dd>{highlightSyndromeSection(pathogenesis || unavailable)}</dd></div><div><dt>确立治法</dt><dd>{highlightSyndromeSection(treatment || unavailable)}</dd></div></dl>
        </details>
      </section>
      <Formula inference={inference} evidence={pack?.evidence?.items ?? []} />
      <section className="p2-card" aria-label="辨证方解与化裁考量"><div className="rs-title-row"><h3>辨证方解与化裁考量</h3></div>
        {(baseFormula || changeItems.length > 0) && <div className="rs-derivation">{baseFormula && <div className="rs-derivation-base"><strong>底方基准：</strong><span className="tcm-formula">{baseFormula}</span></div>}{changeItems.length > 0 && <div className="rs-derivation-changes"><strong>加减要点：</strong><ul className="rs-derivation-list">{changeItems.map((item, index) => <li key={index}>{highlightNarrative(item)}</li>)}</ul></div>}</div>}
        <div className="rs-narrative">{narrativeParagraphs(narrative || unavailable).map((paragraph, index) => <p key={index}>{highlightNarrative(paragraph)}</p>)}</div>
      </section>
      <CpmCards pack={pack} inference={inference} />
    </div>}
    {(review || inference || blocked) && <ReviewSummary highlightSafetyText={highlightSafetyText} review={review} status={reviewStatus} retry={retry} riskNotes={blocked || (pack?.cpm_status ?? inference?.cpm_status) === 'blocked' ? [] : (pack?.cpm_alternatives ?? inference?.cpm_alternatives ?? []).flatMap(product => product.risk_notes ?? [])} hideSummary={!!riskDialogOpen}>{retryActions}</ReviewSummary>}
    {supplementary}
  </>;
}
