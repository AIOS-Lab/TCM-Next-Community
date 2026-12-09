export type FactValueKind = 'enum' | 'multi_enum' | 'text' | 'none';

export interface FactField {
  key: string;
  label: string;
  kind: FactValueKind;
  options?: string[];
  colors?: string[];
  normal?: string;
  child?: { trigger: string; field: FactField };
}

export interface FactGroup {
  key: string;
  label: string;
  fields: FactField[];
}

const field = (key: string, label: string, kind: FactValueKind, options?: string[], normal?: string): FactField =>
  ({ key: `四诊.${key}`, label, kind, options, normal });
const multi = (key: string, label: string, options: string[], normal?: string) => field(key, label, 'multi_enum', options, normal);
const linked = (parent: FactField, trigger: string, child: FactField): FactField => ({ ...parent, child: { trigger, field: child } });
const normalMulti = (key: string, label: string, normal: string, options: string[]) => multi(key, label, [normal, ...options], normal);

export const TONGUE_FIELDS = [
  { ...field('望诊.舌象.舌质.颜色', '舌质颜色', 'enum', ['淡白', '淡红(正常)', '红', '绛红', '紫暗'], '淡红(正常)'), colors: ['#e8c8c5', '#d98d8b', '#c84b4b', '#8c2329', '#6b4768'] },
  normalMulti('望诊.舌象.舌质.形态', '舌质形态', '正常', ['胖大', '边有齿痕', '瘦薄', '裂纹', '瘀斑瘀点']),
  { ...field('望诊.舌象.舌苔.颜色', '舌苔颜色', 'enum', ['白苔', '黄苔', '灰黑苔', '无苔/光剥']), colors: ['#e8eceb', '#d8b65c', '#555b5e', '#d99a98'] },
  normalMulti('望诊.舌象.舌苔.质地', '舌苔质地', '薄润(正常)', ['厚苔', '腻苔', '干燥少津', '水滑', '剥落']),
];

export const SLEEP = linked(normalMulti('问诊.睡眠', '睡眠', '睡眠正常', ['难以入睡', '浅睡易醒', '多梦', '定时易醒', '嗜睡难醒']),
  '定时易醒', multi('问诊.睡眠.易醒时段', '固定醒来时段（子午流注）', ['23:00-1:00(子时·胆)', '1:00-3:00(丑时·肝)', '3:00-5:00(寅时·肺)', '5:00-7:00(卯时·大肠)', '其他固定时间']));
export const APPETITE = normalMulti('问诊.饮食', '胃口', '胃口正常', ['不想吃/纳呆', '吃一点就胀', '易饿/善饥', '恶心反胃', '偏嗜冷热或某味']);
export const STOOL = normalMulti('问诊.大便', '大便', '每日成形黄软(正常)', ['偏干/秘结', '数日一行', '偏稀溏', '水样便', '黏腻不爽/粘马桶', '气味恶臭', '偏黑或夹未消化物']);
export const URINE = linked(normalMulti('问诊.小便', '小便', '淡黄通畅(正常)', ['清长如水', '深黄/偏赤', '尿频', '夜尿多', '排尿不畅/涩痛']),
  '夜尿多', field('问诊.小便.夜尿频次', '夜尿频次', 'enum', ['每夜1-2次', '每夜3次及以上']));
export const THIRST = normalMulti('问诊.口渴', '口渴饮水', '正常', ['口渴喜冷饮/冰水', '口渴喜热饮', '口干但不想喝水/喝不下', '不渴少饮', '伴口苦', '伴口黏口甜']);
export const LIMBS = normalMulti('切诊.按诊.手足', '手脚温度', '温热正常', ['手脚冰凉', '仅脚凉(手温)', '手足心发热/烦热', '下肢畏冷']);
export const CHILLS = normalMulti('问诊.寒热', '全身寒热', '寒热正常', ['怕冷/畏寒', '怕风', '发热/身热', '恶寒发热并见', '阵发潮热/午后低热', '上热下寒(上燥下冷)']);
export const SWEAT = normalMulti('问诊.汗出', '出汗', '正常', ['动辄自汗', '夜间盗汗', '几乎无汗', '头/手足局部多汗', '汗出偏黏或带凉意']);
export const ENERGY = normalMulti('问诊.体力精神', '体力精神', '精神充沛(正常)', ['晨起困倦起不来', '易疲劳乏力', '头昏脑胀/难集中', '心烦易怒', '情绪低落/焦虑']);
export const MENSES = linked(normalMulti('问诊.月经', '月经带下', '规律正常', ['周期提前', '周期推后', '经期紊乱', '量少色淡', '量多', '痛经/血块', '白带异常', '已绝经/孕产期']),
  '痛经/血块', multi('问诊.月经.痛经详情', '痛经与血块特征', ['小腹冷痛喜按', '胀痛拒按', '暗红血块多']));
export const MALE_VITALITY = normalMulti('问诊.男性生殖', '精力生殖', '正常', ['性欲减退', '精力/功能偏弱', '遗精/滑精', '阴囊潮湿或冷感']);
export const BODY = normalMulti('望诊.形体', '体型体态', '匀称适中', ['消瘦枯槁', '偏胖松软', '虚胖浮肿', '腹大四肢细']);
export const VOICE = normalMulti('闻诊.语声', '声音气力', '正常', ['声音洪亮有力', '声低气怯/懒言', '声音嘶哑', '爱叹息(太息)', '口气明显']);
export const BREATH = linked(normalMulti('闻诊.呼吸', '呼吸咳喘', '无异常', ['咳嗽无痰(干咳)', '咳嗽有痰', '气喘/呼吸短促', '胸闷气短']),
  '咳嗽有痰', multi('问诊.痰液', '痰液颜色与性状', ['清稀白痰', '黄稠痰', '泡沫痰', '黏稠难咯', '痰中带血丝']));

export const PULSE_KEY = '四诊.切诊.脉象';
export const PULSE_COMPARE = field('切诊.脉象.左右对比', '双手强弱对比', 'enum', ['左明显大于右', '左略大于右', '左右相当', '右略大于左', '右明显大于左']);
export const PULSE_OVERALL = normalMulti('切诊.脉象.整体脉势', '整体神气与脉势', '柔和有神(有胃气)', ['硬急搏指(偏紧/弦硬)', '细弱无力', '尺部空虚无根', '轻按即得(浮)', '重按始得(沉)', '偏慢(迟)', '偏快(数)', '滑利流利(滑)', '涩滞不畅(涩)']);
export const PULSE_POSITIONS = ['左寸', '左关', '左尺', '右寸', '右关', '右尺'].map((part, index) => ({
  ...multi(`切诊.脉象.${part}`, part, ['有力', '浮', '沉', '弦', '滑', '细弱', '空虚无根']), organ: ['心', '肝', '肾', '肺', '脾', '命门'][index],
}));
export const PULSE_TEXT = field('切诊.脉象.原话', '其他脉象补充', 'text');
export const PULSE_FIELDS = [PULSE_COMPARE, PULSE_OVERALL, ...PULSE_POSITIONS, PULSE_TEXT];
export const TEN_QUESTION_ROWS = [[SLEEP, APPETITE, STOOL, URINE, THIRST], [LIMBS, CHILLS, SWEAT, ENERGY]];

const expand = (fields: FactField[]) => fields.flatMap(f => f.child ? [f, f.child.field] : [f]);
export const FOUR_DIAGNOSIS_GROUPS: FactGroup[] = [
  { key: '四诊.望诊', label: '望诊', fields: [...TONGUE_FIELDS, BODY] },
  { key: '四诊.闻诊', label: '闻诊', fields: expand([VOICE, BREATH]) },
  { key: '四诊.问诊', label: '自述与感受', fields: expand([...TEN_QUESTION_ROWS.flat().filter(f => f !== LIMBS), MENSES, MALE_VITALITY]) },
  { key: '四诊.切诊', label: '切诊', fields: [LIMBS, ...PULSE_FIELDS] },
];

const fixedFields = FOUR_DIAGNOSIS_GROUPS.flatMap(group => group.fields);
export const NEGATIVE_VALUES: Record<string, string[]> = Object.fromEntries(
  fixedFields.flatMap(f => f.normal ? [[f.key, [f.normal]]] : []),
);
NEGATIVE_VALUES[CHILLS.key].push('无寒热');
NEGATIVE_VALUES[SWEAT.key].push('汗出如常');
NEGATIVE_VALUES['四诊.问诊.头身'] = ['头身无苦'];

export function statusForValue(key: string, value: string): 'observed' | 'denied' {
  return NEGATIVE_VALUES[key]?.includes(value) ? 'denied' : 'observed';
}

export const DYNAMIC_SUPPLEMENT_SLOTS = ['四诊.问诊.动态补问.1', '四诊.问诊.动态补问.2', '四诊.问诊.动态补问.3', '四诊.问诊.动态补问.4', '四诊.问诊.动态补问.5'];

export function parseDynamicSupplementDisplay(factKey: string, value: string | string[] | null) {
  if (!DYNAMIC_SUPPLEMENT_SLOTS.includes(factKey)) return null;
  const answer = typeof value === 'string' ? value.trim() : '';
  const colon = answer.indexOf('：');
  if (colon < 1) return { topic: '补充追问', answer };
  return { topic: answer.slice(0, colon).trim(), answer: answer.slice(colon + 1).trim() };
}

export function formatFixedFactOption(value: string): string {
  const [label, ...parts] = value.split('.');
  return parts.length ? `${label}（${parts.join('、')}）` : label;
}

const legacyFields = [
  field('望诊.神志', '神色', 'enum'), field('望诊.面色', '面色', 'enum'), field('望诊.姿态', '姿态', 'enum'),
  field('望诊.舌象.舌质', '舌质', 'enum'), field('望诊.舌象.舌苔', '舌苔', 'enum'),
  field('望诊.舌象.舌苔.厚薄', '苔厚薄', 'enum'), field('望诊.舌象.舌苔.润燥', '苔润燥', 'enum'),
  field('望诊.舌象.原话', '舌象原话', 'text'), field('闻诊.咳声', '咳声', 'enum'), field('闻诊.气味', '气味', 'enum'),
  field('问诊.寒热时序', '寒热时序', 'enum'), field('问诊.头身', '头身与疼痛', 'enum'), field('问诊.胸腹', '胸腹', 'enum'),
  field('问诊.二便', '二便', 'enum'), field('问诊.病程.起始', '起病', 'text'), field('问诊.病程.变化', '变化', 'text'),
  field('问诊.病程.既往处置', '既往用药', 'text'), field('问诊.病程.处置后变化', '处置后变化', 'text'),
  field('问诊.诱因', '诱因', 'enum'), field('问诊.咳嗽', '咳嗽', 'enum'), field('问诊.咽喉', '咽喉', 'enum'), field('问诊.鼻塞流涕', '鼻塞流涕', 'enum'),
  field('切诊.脉象', '脉象', 'enum'), field('切诊.脉象.脉位', '脉位', 'enum'), field('切诊.脉象.脉速', '脉速', 'enum'),
  field('切诊.脉象.脉形', '脉形', 'multi_enum'), field('切诊.按诊.腹部', '按诊腹部', 'enum'), field('切诊.按诊.肌肤', '按诊肌肤', 'enum'),
];

const fieldsByKey = new Map<string, FactField>([...fixedFields, ...legacyFields, ...DYNAMIC_SUPPLEMENT_SLOTS.map(key => ({ key, label: '补充追问', kind: 'text' as const }))].map(f => [f.key, f]));
export const fieldFor = (key: string) => fieldsByKey.get(key);
