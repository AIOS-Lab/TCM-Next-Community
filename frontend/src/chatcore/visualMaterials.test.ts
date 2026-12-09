import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
function readStylesheet(file: string): string {
  return readFileSync(file, 'utf8').replace(
    /^@import "(\.[^"]+)";\r?\n?/gm,
    (_statement, relativePath: string) => readStylesheet(resolve(dirname(file), relativePath)),
  );
}

import { describe, expect, it } from 'vitest';

const chat = readStylesheet('src/chatcore/chatcore.css');
const settings = readFileSync('src/components/SettingsModal/SettingsModal.css', 'utf8');
const app = readStylesheet('src/styles/app.css');
const rule = (css: string, selector: string) => css.slice(css.indexOf(`${selector} {`)).split('}')[0];

describe('UI-3 共享材质契约', () => {
  it('操作者使用轻底微晕，助手与生成物使用静止实底卡片', () => {
    expect(rule(chat, '.chatcore-msg-bubble.operator')).toContain('background: var(--accent-soft)');
    expect(rule(chat, '.chatcore-msg-bubble.operator')).toContain('color: var(--text)');
    for (const selector of ['.chatcore-msg-bubble.assistant', '.chatcore-card']) {
      const card = rule(chat, selector);
      expect(card).toContain('background: var(--surface) var(--bg-panel)');
      expect(card).toContain('box-shadow: var(--shadow-card), var(--rim)');
      expect(chat).not.toContain(`${selector}:hover`);
    }
  });

  it('主按钮与输入框聚焦复用全站材质', () => {
    for (const selector of ['.chatcore-new-chat-main-btn', '.chatcore-send-btn']) {
      expect(rule(chat, selector)).toContain('background: var(--btn-primary-bg)');
      expect(rule(chat, selector)).toContain('box-shadow: var(--btn-primary-shadow)');
    }
    expect(rule(chat, '.chatcore-input-box:focus-within')).toContain('box-shadow: var(--focus-ring), var(--shadow-card)');
  });

  it('自由对话和设置毛玻璃均有实底回退及减少动效规则', () => {
    for (const css of [chat, settings]) {
      expect(css).toContain('@supports (backdrop-filter: blur(14px))');
      expect(css).toContain('backdrop-filter: var(--glass-blur)');
      expect(css).toContain('@media (prefers-reduced-motion: reduce)');
      expect(css).toContain('transition: none !important');
      expect(css).toContain('transform: none !important');
    }
    for (const selector of ['.chatcore-topbar', '.chatcore-session-dropdown', '.mention-suggest-popover']) {
      expect(rule(chat, selector)).toContain('background: var(--bg-panel)');
    }
  });

  it('设置导航与单选胶囊不再使用实心选中色', () => {
    for (const selector of ['.settings-tab-btn.active', '.settings-radio-pill.active']) {
      const selected = rule(settings, selector);
      expect(selected).toContain('background: var(--accent-soft)');
      expect(selected).toContain('box-shadow: var(--accent-glow-ring), var(--rim)');
      expect(selected).not.toContain('--accent-solid');
    }
    expect(rule(settings, '.settings-modal-body')).toContain('background-color: var(--bg-panel)');
  });

  it('首次向导的步骤选中态与内部信息实底保持局部作用域', () => {
    expect(app).toContain('.sample-panel[aria-label="首次使用向导"] nav .btn[aria-pressed="true"] { background: var(--accent-soft)');
    expect(app).toContain('.sample-panel[aria-label="首次使用向导"] > :is(p, h3, label, aside) { background: var(--bg-panel)');
  });
});
