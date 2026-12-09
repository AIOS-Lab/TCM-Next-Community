import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SettingsModal from './SettingsModal';
import * as client from '../../lib/client';

const publicConfig = {
  app_name: 'TCM-Next',
  version: '1.0.0',
  server: { host: '127.0.0.1', port: 18000, port_range: '18000-19000' },
  openviking: {
    host: '127.0.0.1',
    port: 1934,
    account: 'tcm-next',
    user: 'operator',
    shared_namespace: 'viking://resources/tcm-next',
    user_namespace: 'viking://user/operator/resources/tcm-next',
    timeout_ms: 5000,
    calibration_status: 'uncalibrated',
  },
  providers: {
    cpa: {
      model_chat: 'gemini-3.8-flash-high',
      model_reasoner: 'gemini-3.8-flash-high',
      api_base: 'https://api.example.com/v1',
    },
    deepseek: {
      model_chat: 'deepseek-chat',
      model_reasoner: 'deepseek-reasoner',
      api_base: 'https://api.deepseek.com/v1',
    },
  },
  agents: {
    mode: 'provider' as const,
    ui_provider: 'cpa',
    reasoning_provider: 'cpa',
    review_provider: 'cpa',
  },
  weights_and_measures: {
    liang_to_gram: 15.0,
    qian_to_gram: 3.0,
    standard: 'shanghan_lun_han_dynasty',
  },
};

const mockConfigView = {
  schema_version: 'sample_config_view.v1' as const,
  version: 1,
  saved_revision: '11111111-1111-4111-8111-111111111111',
  runtime_revision: '22222222-2222-4222-8222-222222222222',
  component_revisions: {
    models: '33333333-3333-4333-8333-333333333333',
    openviking: '44444444-4444-4444-8444-444444444444',
  },
  pending_restart: [] as string[],
  runtime_unit_rules: { weights_and_measures: publicConfig.weights_and_measures, traditional_units_version: 'runtime-v1' },
  config_public: publicConfig,
  credentials: { cpa: { configured: true }, deepseek: { configured: true } },
  startup_mode: 'normal' as const,
  errors: [],
};

const mockCapabilities = {
  schema_version: 'sample_capabilities.v1' as const,
  authorization: {
    state: 'not_configured' as const,
    source: 'none' as const,
    fixture_id: null,
    valid_until_ms: null,
  },
  features: [
    { feature_id: 'analysis' as const, entitled: false, runtime: 'ready' as const, preference: 'not_applicable' as const, available: false, reason_code: 'feature_not_entitled' },
    { feature_id: 'knowledge' as const, entitled: false, runtime: 'ready' as const, preference: 'not_applicable' as const, available: false, reason_code: 'feature_not_entitled' },
  ],
  safety: { mandatory: true, checks_loaded: true },
  checked_at: 1793440000000,
};

const mockHealth = {
  schema_version: 'sample_health.v1' as const,
  server_instance_id: '55555555-5555-4555-8555-555555555555',
  startup_mode: 'normal' as const,
  checked_at: 1793440000000,
  components: {
    sidecar: { status: 'ready' as const, reason_code: null, repair_action: null },
    ov_health: { status: 'ready' as const, reason_code: null, repair_action: null },
    ov_ready: { status: 'ready' as const, reason_code: null, repair_action: null },
    fts: { status: 'ready' as const, reason_code: null, repair_action: null },
    formula: { status: 'ready' as const, reason_code: null, repair_action: null },
    cpm: { status: 'ready' as const, reason_code: null, repair_action: null },
    safety: { status: 'ready' as const, reason_code: null, repair_action: null },
    providers: { status: 'ready' as const, reason_code: null, repair_action: null },
    business: { status: 'ready' as const, reason_code: null, repair_action: null },
  },
  saved_revision: '11111111-1111-4111-8111-111111111111',
  runtime_revision: '22222222-2222-4222-8222-222222222222',
  pending_restart: [] as string[],
  provider_checks: {},
  data_revision: 0,
};

describe('SettingsModal 组件契约与交互测试', () => {
  beforeEach(() => {
    vi.spyOn(client, 'apiGet').mockImplementation((path: string) => {
      if (path === '/system/config') return Promise.resolve(mockConfigView);
      if (path === '/system/health') return Promise.resolve(mockHealth);
      if (path === '/system/capabilities') return Promise.resolve(mockCapabilities);
      return Promise.resolve({});
    });
    vi.spyOn(client, 'apiPut').mockResolvedValue({
      result: 'applied',
      config_state: mockConfigView,
    });
    vi.spyOn(client, 'apiPost').mockResolvedValue({
      ok: true,
      provider: 'cpa',
      latency_ms: 120,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('三页签独立切换并保留三席编辑的保存入口', async () => {
    render(<SettingsModal isOpen onClose={vi.fn()} />);
    await screen.findByText('系统执行模式');
    expect(screen.queryByText('三席独立任务绑定')).toBeNull();
    fireEvent.click(screen.getByText('三席协同策略'));
    expect(await screen.findByText('三席独立任务绑定')).toBeTruthy();
    fireEvent.click(screen.getByText('启用三路模型绑定'));
    expect(screen.getByLabelText('业务采集超时毫秒')).toHaveProperty('value', '60000');
    expect(screen.getByText('保存')).toBeTruthy();
    fireEvent.click(screen.getByText('知识库与提示词包'));
    expect(await screen.findByText(/25 条《伤寒金匮》/)).toBeTruthy();
    fireEvent.click(screen.getByText('手动检查更新'));
    await waitFor(() => expect(client.apiPost).toHaveBeenCalledWith('/system/cloud/refresh', {}, 10000));
    fireEvent.click(screen.getByText('AI 模型接入'));
    expect(await screen.findByText('模型服务参数 (BYOK)')).toBeTruthy();
  });

  it('目录无响应时静默使用内置平台，并回填接口与双模型', async () => {
    render(<SettingsModal isOpen onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '选用DeepSeek' }));
    expect(screen.getByLabelText('服务接口地址 (API Base)')).toHaveProperty('value', 'https://api.deepseek.com/v1');
    expect(screen.getByLabelText('对话模型名称 (Chat)')).toHaveProperty('value', 'deepseek-chat');
    expect(screen.getByLabelText('深度思考模型名称 (Reasoner)')).toHaveProperty('value', 'deepseek-reasoner');
    expect(screen.getAllByText('去注册').every(a => a.getAttribute('rel') === 'noopener noreferrer')).toBe(true);
  });

  it('复制动态代配指令包且不含输入的密钥', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<SettingsModal isOpen onClose={vi.fn()} />);
    fireEvent.change(await screen.findByPlaceholderText('请输入供应商密钥凭据'), { target: { value: 'secret-only-local' } });
    fireEvent.click(screen.getByText('一键复制代配指令包'));
    await screen.findByText('已复制');
    const prompt = writeText.mock.calls[0][0];
    expect(prompt).toContain('config/app_config.json');
    expect(prompt).toContain('http://127.0.0.1:18000/api/v1/system/health');
    expect(prompt).toContain('严禁上传或外传密钥');
    expect(prompt).toContain('deepseek-reasoner');
    expect(prompt).not.toContain('secret-only-local');
  });

  it('匿名统计展示本机标识并提交关闭开关', async () => {
    vi.mocked(client.apiGet).mockImplementation(path => Promise.resolve(path === '/system/config' ? mockConfigView : { client_id: 'local-random-id', cloud_enabled: true, telemetry_enabled: true }));
    const patch = vi.spyOn(client, 'apiPatch').mockResolvedValue({ telemetry_enabled: false });
    render(<SettingsModal isOpen onClose={vi.fn()} />);
    fireEvent.click(screen.getByText('工作台偏好'));
    await screen.findByText('local-random-id');
    fireEvent.click(screen.getByRole('switch', { name: '匿名安装与运行统计' }));
    await screen.findByText('已关闭，点击开启');
    expect(patch).toHaveBeenCalledWith('/system/cloud/telemetry', { telemetry_enabled: false }, 10000);
  });

  it('当 isOpen 为 false 时不渲染任何节点', () => {
    const { container } = render(<SettingsModal isOpen={false} onClose={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('区分已保存规则和运行中规则', async () => {
    vi.spyOn(client, 'apiGet').mockRestore();
    vi.spyOn(client, 'apiGet').mockImplementation((path: string) => Promise.resolve(
      path === '/system/config' ? { ...mockConfigView, config_public: { ...publicConfig,
        traditional_units: { version: 'saved-v2', default_action: 'preserve_raw', rules: [] } } }
        : path === '/system/health' ? mockHealth : mockCapabilities,
    ));
    render(<SettingsModal isOpen onClose={vi.fn()} />);
    fireEvent.click(await screen.findByText('AI 模型接入'));
    expect(await screen.findByText(/已保存规则版本：saved-v2/)).toBeTruthy();
    expect(screen.getByText(/当前生效规则版本：runtime-v1/)).toBeTruthy();
  });

  it('当 isOpen 为 true 时展示设置标题并默认进入“AI 模型接入”', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    expect(screen.getByText('设置与支持')).toBeDefined();
    await waitFor(() => {
      expect(screen.getByText('系统执行模式')).toBeDefined();
      expect(screen.getByText('模型服务参数 (BYOK)')).toBeDefined();
    });
  });

  it('提供八个清晰分区，普通偏好与诊断支持分离', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await screen.findByText('系统执行模式');
    for (const label of ['工作台偏好', '当前操作者', '数据与档案', 'AI 模型接入', '三席协同策略', '知识库与提示词包', '诊断与支持', '关于与免责']) {
      expect(screen.getByText(label)).toBeDefined();
    }
  });

  it('支持切换至“AI 模型接入”并展示健康探针', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByText('AI 模型接入'));
    fireEvent.click(screen.getByText('AI 模型接入'));

    await waitFor(() => {
      expect(screen.getByText('核心独立常驻服务监控')).toBeDefined();
      expect(screen.getByText('分析服务')).toBeDefined();
      expect(screen.getByText('知识与档案存储')).toBeDefined();
      expect(screen.getByText('古代度量衡法定折算标准')).toBeDefined();
    });
  });

  it('支持切换至“关于与免责”展示产品定位与免责声明', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByText('关于与免责'));
    fireEvent.click(screen.getByText('关于与免责'));

    await waitFor(() => {
      expect(screen.getByText('系统信息与产品定位')).toBeDefined();
      expect(screen.getByText('传统中医学习与辅助分析系统。')).toBeDefined();
      expect(screen.getByText(/不是医疗诊疗工具.*由操作者自行判断并确认/)).toBeDefined();
    });
  });

  it('工作台偏好复用既有主题、字号与布局能力', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await screen.findByText('系统执行模式');
    fireEvent.click(screen.getByText('工作台偏好'));
    expect(screen.getByText('界面主题')).toBeDefined();
    expect(screen.getByText('全局字号')).toBeDefined();
    expect(screen.getByText('恢复三栏默认布局')).toBeDefined();
  });

  it('数据与档案提供真实的未完成分析清理入口，不伪造批量删除', async () => {
    vi.mocked(client.apiGet).mockImplementation((path: string) => {
      if (path === '/system/config') return Promise.resolve(mockConfigView);
      if (path === '/profiles') return Promise.resolve([]);
      return Promise.resolve({});
    });
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await screen.findByText('系统执行模式');
    fireEvent.click(screen.getByText('数据与档案'));
    expect(await screen.findByText('清理本机未完成分析')).toBeDefined();
    await screen.findByText('暂不可读');
    expect(screen.queryByText('批量删除')).toBeNull();
  });

  it('点击关闭按钮或取消按钮调用 onClose 回调', async () => {
    const onClose = vi.fn();
    render(<SettingsModal isOpen={true} onClose={onClose} />);
    await waitFor(() => screen.getByText('关闭'));
    fireEvent.click(screen.getByText('关闭'));
    expect(onClose).toHaveBeenCalled();
  });

  it('保存成功时展示成功提示（后端返回新 config_state）', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByDisplayValue('https://api.example.com/v1'));

    // 修改一个字段使保存按钮可点击
    fireEvent.change(screen.getByDisplayValue('https://api.example.com/v1'), {
      target: { value: 'https://api.example.com/v2' },
    });
    await waitFor(() => screen.getByText('保存'));
    fireEvent.click(screen.getByText('保存'));

    await waitFor(() => {
      expect(screen.getByText('配置已保存，尚未应用')).toBeDefined();
    });
  });

  it('保存失败（后端 400 校验失败）绝不假报成功，须如实展示错误原因', async () => {
    // 模拟后端 400 校验失败：响应体为 detail 且不含 config/status=ok
    vi.mocked(client.apiPut).mockResolvedValueOnce({
      error_type: 'configuration_validation_failed',
      field: 'providers.cpa.api_base',
      message: '字符串字段不能为空白字符',
    } as unknown as never);

    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByDisplayValue('https://api.example.com/v1'));

    fireEvent.change(screen.getByDisplayValue('https://api.example.com/v1'), {
      target: { value: '   ' },
    });
    await waitFor(() => screen.getByText('保存'));
    fireEvent.click(screen.getByText('保存'));

    await waitFor(() => {
      // 展示业务失败原因，不暴露内部字段路径
      expect(screen.getByText(/保存失败/)).toBeDefined();
      expect(screen.queryByText(/providers\.cpa\.api_base/)).toBeNull();
      expect(screen.getByText(/字符串字段不能为空白字符/)).toBeDefined();
    });
    // 成功提示绝不能出现
    expect(screen.queryByText('系统配置已保存并生效')).toBeNull();
  });

  it('保存请求遵循配置写契约：命令ID、期望代、最小补丁与凭据 keep', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByDisplayValue('https://api.example.com/v1'));

    fireEvent.change(screen.getByDisplayValue('https://api.example.com/v1'), {
      target: { value: 'https://api.example.com/v2' },
    });
    fireEvent.click(screen.getByText('保存'));

    await waitFor(() => expect(vi.mocked(client.apiPut)).toHaveBeenCalled());
    const [path, body] = vi.mocked(client.apiPut).mock.calls[0];
    expect(path).toBe('/system/config');
    const payload = body as Record<string, unknown>;
    expect(payload.expected_revision).toBe('11111111-1111-4111-8111-111111111111');
    expect(payload.apply).toBe(false);
    expect(String(payload.command_id)).toMatch(/^[0-9a-fA-F-]{36}$/);
    const patch = payload.config_patch as Record<string, any>;
    expect(patch.providers.cpa.api_base).toBe('https://api.example.com/v2');
    // 未改动的小节不得提交，避免把无关配置一起换代
    expect(patch.openviking).toBeUndefined();
    expect(patch.agents).toBeUndefined();
    // 未输入新密钥必须是 keep，绝不能把空串当成新密钥写入
    const updates = payload.credential_updates as Record<string, { action: string; value?: string }>;
    expect(updates.cpa.action).toBe('keep');
    expect(updates.cpa.value).toBeUndefined();
  });

  it('输入新密钥时以 set 提交，且密钥不进入 config_patch', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByDisplayValue('https://api.example.com/v1'));

    const keyInput = screen.getByPlaceholderText('请输入供应商密钥凭据');
    fireEvent.change(keyInput, { target: { value: 'sk-new-secret' } });
    fireEvent.click(screen.getByText('保存'));

    await waitFor(() => expect(vi.mocked(client.apiPut)).toHaveBeenCalled());
    const payload = vi.mocked(client.apiPut).mock.calls[0][1] as Record<string, any>;
    expect(payload.credential_updates.cpa.action).toBe('set');
    expect(payload.credential_updates.cpa.value).toBe('sk-new-secret');
    const serialized = JSON.stringify(payload.config_patch);
    expect(serialized).not.toContain('sk-new-secret');
  });

  it('卡密激活真实调用授权端点，成功后刷新能力状态', async () => {
    vi.mocked(client.apiPost).mockResolvedValueOnce({ result: 'registered' });
    vi.mocked(client.apiGet).mockImplementation((path: string) => {
      if (path === '/system/config') return Promise.resolve(mockConfigView);
      if (path === '/system/health') return Promise.resolve(mockHealth);
      if (path === '/system/capabilities') {
        return Promise.resolve({
          ...mockCapabilities,
          authorization: {
            state: 'test_loaded',
            source: 'test_fixture',
            fixture_id: 'fix_tcm_pro_2026',
            valid_until_ms: 1824976480455,
          },
        });
      }
      return Promise.resolve({});
    });

    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByText('关于与免责'));
    fireEvent.click(screen.getByText('关于与免责'));

    const input = await screen.findByPlaceholderText('例如 TCM-B800-DF61-2026');
    fireEvent.change(input, { target: { value: 'TCM-PRO-2026-TEST' } });
    fireEvent.click(screen.getByText('激活兑换'));

    await waitFor(() => {
      expect(vi.mocked(client.apiPost)).toHaveBeenCalledWith(
        '/system/authorization/test-fixture',
        { code: 'TCM-PRO-2026-TEST' },
      );
    });
    await waitFor(() => expect(screen.getByText('授权已登记并生效（本地测试通道）')).toBeDefined());
  });

  it('打开时聚焦关闭按钮，Esc 关闭后把焦点还给触发点', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开设置';
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const { rerender } = render(<SettingsModal isOpen={true} onClose={onClose} />);

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('settings-close')));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<SettingsModal isOpen={false} onClose={onClose} />);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('保存代未生效但没有待重启时，仍提示实际状态', async () => {
    vi.mocked(client.apiGet).mockImplementation((path: string) => {
      if (path === '/system/config') return Promise.resolve({ ...mockConfigView, saved_config_not_effective: true });
      return Promise.resolve({});
    });
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    expect(await screen.findByText(/已保存，但尚未完全生效/)).toBeTruthy();
  });

  it('显示保存代、运行代和 OpenViking 三项只读证据边界', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText(/保存代：11111111/)).toBeDefined();
      expect(screen.getByText(/运行代：22222222/)).toBeDefined();
      expect(screen.getByText('摘要')).toBeDefined();
      expect(screen.getByText('查询规划')).toBeDefined();
      expect(screen.getByText('嵌入')).toBeDefined();
      expect(screen.getAllByText('运行证据：未知').length).toBe(3);
    });
  });

  it('显式三路配置无旧模型字段时可编辑，连接测试必须带 model_id', async () => {
    const explicitPublic = {
      ...publicConfig,
      providers: {
        cpa: {
          api_base: publicConfig.providers.cpa.api_base,
          enabled: true,
          models: { chat_default: { name: 'upstream-chat', reasoning_effort: null } },
        },
      },
      agents: {
        ...publicConfig.agents,
        routes: {
          intake: { provider_id: 'cpa', model_id: 'chat_default', timeout_ms: 240000 },
          reasoning: { provider_id: 'cpa', model_id: 'chat_default', timeout_ms: 240000 },
          review: { provider_id: 'cpa', model_id: 'chat_default', timeout_ms: 240000 },
        },
      },
    };
    vi.mocked(client.apiGet).mockImplementation((path: string) => {
      if (path === '/system/config') return Promise.resolve({ ...mockConfigView, config_public: explicitPublic });
      if (path === '/system/health') return Promise.resolve(mockHealth);
      return Promise.resolve({});
    });
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByDisplayValue('upstream-chat').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText('测试当前服务连通性'));
    await waitFor(() => expect(client.apiPost).toHaveBeenCalledWith(
      '/system/test-provider',
      expect.objectContaining({ provider_name: 'cpa', model_id: 'chat_default' }),
    ));
  });

  it('保存仅生成新代，应用已保存代走独立公开命令', async () => {
    render(<SettingsModal isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => screen.getByDisplayValue('https://api.example.com/v1'));
    fireEvent.change(screen.getByDisplayValue('https://api.example.com/v1'), {
      target: { value: 'https://api.example.com/v2' },
    });
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(client.apiPut).toHaveBeenCalled());
    const payload = vi.mocked(client.apiPut).mock.calls[0][1] as Record<string, unknown>;
    expect(payload.apply).toBe(false);

    fireEvent.click(screen.getByText('应用已保存代'));
    await waitFor(() => expect(client.apiPost).toHaveBeenCalledWith(
      '/system/config/apply',
      { target_revision: mockConfigView.saved_revision },
    ));
  });

  it('校验、保存、应用依次更新保存代与运行代', async () => {
    const saved = { ...mockConfigView, saved_revision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config_public: { ...publicConfig, traditional_units: { version: 'saved-v2', default_action: 'preserve_raw', rules: [] } } };
    const applied = { ...saved, runtime_revision: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', pending_restart: ['openviking'] };
    vi.mocked(client.apiPut).mockResolvedValueOnce({ result: 'saved', config_state: saved });
    vi.mocked(client.apiPost).mockImplementation((path: string) => Promise.resolve(
      path === '/system/config/validate' ? { valid: true, errors: [] } : { result: 'pending_restart', config_state: applied },
    ));
    const errors = vi.spyOn(console, 'error');
    render(<SettingsModal isOpen onClose={vi.fn()} />);
    fireEvent.change(await screen.findByDisplayValue('https://api.example.com/v1'), { target: { value: 'https://api.example.com/v2' } });
    fireEvent.click(screen.getByText('校验'));
    await screen.findByText('配置校验通过，可以保存');
    fireEvent.click(screen.getByText('保存'));
    await screen.findByText('配置已保存，尚未应用');
    expect(screen.getByText(/保存代：aaaaaaaa/)).toBeTruthy();
    expect(screen.getByText(/运行代：22222222/)).toBeTruthy();
    expect(screen.getByText(/已保存规则版本：saved-v2/)).toBeTruthy();
    expect(screen.getByText(/当前生效规则版本：runtime-v1/)).toBeTruthy();
    fireEvent.click(screen.getByText('应用已保存代'));
    await screen.findByText('已应用；需受控重启后生效');
    expect(client.apiPost).toHaveBeenCalledWith('/system/config/apply', { target_revision: saved.saved_revision });
    expect(screen.getByText(/运行代：bbbbbbbb/)).toBeTruthy();
    expect(errors.mock.calls.filter(args => String(args[0]).includes('act('))).toEqual([]);
  });
});
