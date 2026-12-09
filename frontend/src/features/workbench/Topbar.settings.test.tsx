import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Topbar from './Topbar';
import SettingsModal from '../../components/SettingsModal/SettingsModal';
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import * as client from '../../lib/client';

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function TestShell() {
  const isSettingsOpen = useWorkbenchStore((s) => s.isSettingsOpen);
  const closeSettings = useWorkbenchStore((s) => s.closeSettings);
  return (
    <QueryClientProvider client={queryClient}>
      <Topbar />
      <SettingsModal isOpen={isSettingsOpen} onClose={closeSettings} />
    </QueryClientProvider>
  );
}

describe('工作台 Topbar 与 SettingsModal 双端点挂载集成测试', () => {
  beforeEach(() => {
    useWorkbenchStore.setState({ isSettingsOpen: false });
    vi.spyOn(client, 'apiGet').mockImplementation((path: string) => {
      if (path === '/system/config') {
        return Promise.resolve({
          schema_version: 'sample_config_view.v1',
          version: 1,
          saved_revision: '11111111-1111-4111-8111-111111111111',
          runtime_revision: '22222222-2222-4222-8222-222222222222',
          component_revisions: { models: '33333333-3333-4333-8333-333333333333', openviking: '44444444-4444-4444-8444-444444444444' },
          pending_restart: [],
          config_public: {
            app_name: 'TCM-Next',
            version: '1.0.0',
            server: { host: '127.0.0.1', port: 18000, port_range: '18000-19000' },
            openviking: { host: '127.0.0.1', port: 1934, account: 'tcm-next', user: 'operator', shared_namespace: 'viking://resources/tcm-next', user_namespace: 'viking://user/operator/resources/tcm-next', timeout_ms: 5000, calibration_status: 'uncalibrated' },
            providers: {
              cpa: { model_chat: 'gemini-3.8-flash-high', model_reasoner: 'gemini-3.8-flash-high', api_base: 'https://api.example.com/v1' },
            },
            agents: { mode: 'provider', ui_provider: 'cpa', reasoning_provider: 'cpa', review_provider: 'cpa' },
            weights_and_measures: { liang_to_gram: 15.0, qian_to_gram: 3.0, standard: 'shanghan_lun_han_dynasty' },
          },
          credentials: { cpa: { configured: true } },
          startup_mode: 'normal',
          errors: [],
        });
      }
      if (path === '/system/health') {
        return Promise.resolve({
          schema_version: 'sample_health.v1',
          server_instance_id: '55555555-5555-4555-8555-555555555555',
          startup_mode: 'normal',
          checked_at: 1793440000000,
          components: {
            sidecar: { status: 'ready', reason_code: null, repair_action: null },
            ov_health: { status: 'ready', reason_code: null, repair_action: null },
            ov_ready: { status: 'ready', reason_code: null, repair_action: null },
            fts: { status: 'ready', reason_code: null, repair_action: null },
            formula: { status: 'ready', reason_code: null, repair_action: null },
            cpm: { status: 'ready', reason_code: null, repair_action: null },
            safety: { status: 'ready', reason_code: null, repair_action: null },
            providers: { status: 'ready', reason_code: null, repair_action: null },
            business: { status: 'ready', reason_code: null, repair_action: null },
          },
          saved_revision: '11111111-1111-4111-8111-111111111111',
          runtime_revision: '22222222-2222-4222-8222-222222222222',
          pending_restart: [],
          provider_checks: {},
          data_revision: 0,
        });
      }
      return Promise.resolve({});
  });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('点击 Topbar 中的设置按钮能够打开设置弹窗，并可通过取消关闭', async () => {
    render(<TestShell />);

    const settingsBtn = screen.getByTestId('workbench-settings-btn');
    expect(settingsBtn).toBeDefined();

    expect(useWorkbenchStore.getState().isSettingsOpen).toBe(false);
    fireEvent.click(settingsBtn);

    expect(useWorkbenchStore.getState().isSettingsOpen).toBe(true);
    await waitFor(() => {
      expect(screen.getByText('设置与支持')).toBeDefined();
    });

    const closeBtn = screen.getByText('关闭');
    fireEvent.click(closeBtn);
    expect(useWorkbenchStore.getState().isSettingsOpen).toBe(false);
  });
});
