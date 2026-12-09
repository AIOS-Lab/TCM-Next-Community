import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import CommunityDisclaimerModal, { DISCLAIMER_KEY, hasAcceptedDisclaimer } from './CommunityDisclaimerModal';
import { apiPost, PROFILE_QUOTA_MESSAGE, profileQuotaMessage } from '../lib/client';
import { sampleRequest } from '../api/feedback';

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('社区版首次启动确认', () => {
  it('未确认时展示阻断弹窗，必须勾选后才能进入', () => {
    const accepted = vi.fn();
    render(<CommunityDisclaimerModal onAccepted={accepted} />);
    expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true');
    const button = screen.getByRole('button', { name: '我已知情，直接进入工作台' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(accepted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    expect(localStorage.getItem(DISCLAIMER_KEY)).toBe('accepted');
    expect(accepted).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('再次渲染不再弹出', () => {
    localStorage.setItem(DISCLAIMER_KEY, 'accepted');
    render(<CommunityDisclaimerModal />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('存储不可访问时安全展示并允许本次确认', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('unavailable'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('unavailable'); });
    expect(hasAcceptedDisclaimer()).toBe(false);
    render(<CommunityDisclaimerModal />);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '我已知情，直接进入工作台' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
import { toEditableConfig } from './SettingsModal/configContract';

describe('配置视图空字段兜底', () => {
  it('config_public 为空对象时补齐 server 与 agents 默认结构不崩溃', () => {
    const cfg = toEditableConfig({
      schema_version: 'sample_config_view.v1',
      version: 1,
      saved_revision: null,
      runtime_revision: null,
      config_public: {} as any,
      credentials: {},
      component_revisions: { models: null, openviking: null },
      pending_restart: [],
      startup_mode: 'normal',
      errors: [],
    });
    expect(cfg.server.port).toBe(18000);
    expect(cfg.agents.ui_provider).toBeTruthy();
    expect(cfg.providers).toEqual({});
  });
});

describe('档案配额错误', () => {
  it.each([{ code: 'PROFILE_QUOTA_EXCEEDED' }, { detail: { code: 'PROFILE_QUOTA_EXCEEDED' } }, { error: { code: 'PROFILE_QUOTA_EXCEEDED' } }])('解析409配额响应 %j', body => {
    expect(profileQuotaMessage(409, body)).toBe(PROFILE_QUOTA_MESSAGE);
    expect(profileQuotaMessage(500, body)).toBeNull();
  });
  it('其他409不误报为配额', () => expect(profileQuotaMessage(409, { code: 'version_conflict' })).toBeNull());
  it('建档请求向界面传递中文提示', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'PROFILE_QUOTA_EXCEEDED' }), { status: 409 })));
    await expect(sampleRequest('/profiles', {}, 'POST')).rejects.toMatchObject({ message: PROFILE_QUOTA_MESSAGE, status: 409 });
    await expect(apiPost('/profiles', {})).rejects.toThrow(PROFILE_QUOTA_MESSAGE);
  });
});
