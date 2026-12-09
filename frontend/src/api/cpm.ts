import { apiGetChecked } from '../lib/client';
import type { CPMAlternativeItem } from '../types/api';

export interface CpmDetail extends CPMAlternativeItem {
  composition_text: string;
  adverse_reactions: string;
  has_usage_spec: boolean;
}

export async function getCpmDetail(product: Pick<CPMAlternativeItem, 'product_id' | 'product_name'>) {
  const query = new URLSearchParams();
  if (product.product_id?.trim()) query.set('product_id', product.product_id.trim());
  if (product.product_name.trim()) query.set('product_name', product.product_name.trim());
  const response = await apiGetChecked<{ ok: boolean; item?: CpmDetail }>(`/cpm/detail?${query}`);
  if (!response.ok || !response.item?.product_name) throw new Error('标准条目暂不可读取');
  return response.item;
}
