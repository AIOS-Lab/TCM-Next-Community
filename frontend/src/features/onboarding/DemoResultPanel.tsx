import { demoCase } from './demoCase';

export default function DemoResultPanel() {
  return <section aria-label="离线演示研析结果" style={{ padding: 20, overflow: 'auto', minHeight: 0 }}>
    <h2>六段式三代理研析</h2>
    <p>离线静态演示 · 原文研习 · 非医疗诊断</p>
    {demoCase.sections.map(([title, text]) => <section key={title}><h3>{title}</h3><p>{text}</p></section>)}
    <small>来源：《伤寒论》公版原文。采集、推理与独立复核均为预置展示。</small>
  </section>;
}
