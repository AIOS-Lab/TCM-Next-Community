import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import HerbTable from './HerbTable';

it('只显示一次克重，省略没有内容的炮制与折算说明', () => {
  const { container } = render(<HerbTable herbs={[{ name: '麻黄', dose_original: { raw_quantity_text: '3 g', value: 3, unit: 'g' }, dose_gram: 3 }]} />);
  expect(screen.getByText('3g')).toBeTruthy();
  expect(container.textContent).not.toMatch(/3 g|炮制未明确|折算依据未明确|\[object Object\]/);
});


afterEach(cleanup);

it('将不同长度的药味、饮片炮制、用途和剂量放在共用的四列表头下', () => {
  const pairing = '调和诸药，并兼顾本轮辨证所需的配伍考量；这段较长的用途应完整保留。';
  render(<HerbTable herbs={[
    { name: '甘草', processing: '蜜炙', role: pairing, dose_gram: 3 },
    { name: '川牛膝', processing: 'legacy_unknown', role: '引药下行', dose_gram: 6 },
    { name: '法制半夏', processing: '规格未注明', role: '和胃', dose_gram: 9 },
  ]} />);
  expect(screen.getAllByRole('table')).toHaveLength(1);
  const [header, first, second, third] = within(screen.getByRole('table')).getAllByRole('row');
  expect(within(header).getAllByRole('columnheader').map(node => node.textContent)).toEqual(['药味', '饮片炮制', '配伍用途', '剂量']);
  expect(within(first).getAllByRole('cell').map(node => node.textContent)).toEqual(['甘草', '蜜炙', pairing, '3g']);
  expect(first.querySelector('strong.tcm-herb')?.textContent).toBe('甘草');
  expect(first.querySelector('.rx-processing.tcm-process')?.textContent).toBe('蜜炙');
  expect(within(second).getAllByRole('cell').map(node => node.textContent)).toEqual(['川牛膝', '—', '引药下行', '6g']);
  expect(within(third).getAllByRole('cell').map(node => node.textContent)).toEqual(['法制半夏', '—', '和胃', '9g']);
  expect(screen.getByRole('table').textContent).not.toMatch(/legacy_unknown|规格未注明/);
});
