import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import RightSide from './RightSide';
import { useChatCoreStore } from './store';

describe('RightSide 证据展示投影', () => {
  it('隐藏控制符但保留可回查定位，不把展示投影当原始哈希', () => {
    useChatCoreStore.setState({
      artifacts: [
        {
          artifact_type: 'classic_reference',
          artifact_id: 'art-projection',
          evidence_ref: 'ev-classic-001',
          title: '金匮要略',
          locator: { source_file: 'example.txt', section: '胸痹心痛短气病脉证并治', start_offset: 10, end_offset: 42 },
          source_ref: 'catalog://classic/example',
          content: '\\x甘草干姜茯苓白术汤方\\x 主之。',
          content_hash: 'a'.repeat(64),
          verification: 'verified',
        },
      ],
    });
    render(<RightSide />);
    const card = screen.getByTestId('artifact-card-classic');
    expect(screen.getByTestId('classic-display-projection').textContent).not.toContain('\\x');
    expect(card.textContent).toContain('原文已核对');
    expect(card.textContent).not.toContain('偏移 10:42');
    expect(screen.queryByText(/字符范围：10:42/)).toBeNull();
    expect(card.textContent).not.toContain('ev-classic-001');
    expect(screen.getByText('参考资料说明')).toBeTruthy();
    expect(card.textContent).not.toContain('服务端核验通过');
    expect(screen.getByText(/来源：金匮要略/)).toBeTruthy();
  });
});
