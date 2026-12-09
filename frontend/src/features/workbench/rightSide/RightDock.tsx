import { Archive, Leaf, PanelRight, PanelRightOpen, ShieldAlert, Sparkles } from 'lucide-react';
import { useWorkbenchStore } from '../../../store/useWorkbenchStore';

function RightDockSlot({ testid, label, onClick, selected, disabled, danger, children }: {
  testid: string; label: string; onClick: () => void; selected?: boolean; disabled?: boolean;
  danger?: boolean; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testid}
      title={label}
      aria-label={label}
      aria-current={selected ? 'page' : undefined}
      data-danger={danger || undefined}
      disabled={disabled}
      onClick={onClick}
      className="wb-dock-slot"
    >
      {children}
    </button>
  );
}

type State = ReturnType<typeof useWorkbenchStore.getState>;

export function RightDock({ railIconBarPx, rightPanelTab, hasInference, phase, setRightPanelTab, canReadHistory, consultEnabled, showHard, decisionStatus }: {
  railIconBarPx: number;
  rightPanelTab: State['rightPanelTab'];
  hasInference: boolean;
  phase: State['phase'];
  setRightPanelTab: State['setRightPanelTab'];
  canReadHistory: boolean;
  consultEnabled: boolean;
  showHard: boolean;
  decisionStatus: string;
}) {
  return (
    <aside
      data-testid="right-icon-bar"
      data-right-icon-bar-px={railIconBarPx}
      role="navigation"
      aria-label="右栏分析工具坞"
      style={{
        width: `${railIconBarPx}px`,
        height: '100%',
        backgroundColor: 'var(--bg-panel)',
        borderLeft: '0.5px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 'var(--s-1)',
        paddingTop: 'var(--s-2)',
        paddingBottom: 'var(--s-2)',
        userSelect: 'none',
      }}
    >
      <RightDockSlot
        testid="right-expand"
        label="展开右栏"
        onClick={() => useWorkbenchStore.getState().setRightPanelOpen(true)}
      >
        <PanelRightOpen size={18} />
      </RightDockSlot>
      <RightDockSlot
        testid="dock-prescription"
        label="AI 方剂建议"
        selected={rightPanelTab === 'prescription' && (hasInference || phase === 'running' || phase === 'awaiting' || phase === 'closed')}
        onClick={() => {
          setRightPanelTab('prescription');
          useWorkbenchStore.getState().setRightPanelOpen(true);
        }}
      >
        <PanelRight size={18} />
      </RightDockSlot>
      <RightDockSlot
        testid="dock-consult"
        label={canReadHistory ? '回看本轮 AI 讨论' : consultEnabled ? '与 AI 研析化裁' : '推演完成后可与 AI 研析化裁'}
        selected={rightPanelTab === 'consult'}
        disabled={!canReadHistory && !consultEnabled}
        onClick={() => {
          if (canReadHistory || consultEnabled) {
            setRightPanelTab('consult');
            useWorkbenchStore.getState().setRightPanelOpen(true);
          }
        }}
      >
        <Sparkles size={18} />
      </RightDockSlot>
      {(showHard || phase === 'running' || phase === 'awaiting' || phase === 'closed') && (
        <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 'var(--s-1)' }}>
          <RightDockSlot
            testid="dock-right-status"
            label={decisionStatus}
            danger={showHard}
            selected={phase === 'awaiting'}
            onClick={() => useWorkbenchStore.getState().setRightPanelOpen(true)}
          >
            {showHard ? <ShieldAlert size={18} /> : phase === 'closed' ? <Archive size={18} /> : <Leaf size={18} />}
          </RightDockSlot>
        </div>
      )}
    </aside>
  );
}
