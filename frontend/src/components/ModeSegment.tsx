export default function ModeSegment({ mode }: { mode: 'workbench' | 'chat' }) {
  return (
    <nav className="mode-segment" aria-label="工作模式">
      <a href="/workbench" aria-current={mode === 'workbench' ? 'page' : undefined}>辨证工作台</a>
      <a href="/chatcore" data-testid="goto-chatcore-btn" aria-current={mode === 'chat' ? 'page' : undefined}>自由对话</a>
    </nav>
  );
}
