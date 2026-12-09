import { useSyncExternalStore } from 'react';

export const ONBOARDING_KEY = 'tcm_community_onboarding_seen_v1';
let snapshot = { active: false, tour: false, revision: 0 };
const listeners = new Set<() => void>();
function publish(active: boolean, tour: boolean) {
  snapshot = { active, tour, revision: snapshot.revision + 1 };
  listeners.forEach(listener => listener());
}
export function startDemo() { publish(true, true); }
export function finishTour(status: 'done' | 'skipped' = 'skipped') {
  try { localStorage.setItem(ONBOARDING_KEY, status); } catch { /* 本次会话仍可继续。 */ }
  publish(snapshot.active, false);
}
export function exitDemo() {
  if (snapshot.tour) finishTour('skipped');
  publish(false, false);
}
export function useDemoOnboarding() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => snapshot);
}

// 《伤寒论》公版原文；不创建档案、会话或模型请求。
export const demoCase = {
  title: '太阳中风 · 桂枝汤证研习',
  chiefComplaint: '太阳病，头痛，发热，汗出，恶风。',
  observations: [
    ['望诊', '翕翕发热。'], ['闻诊', '鼻鸣干呕。'],
    ['问诊', '啬啬恶寒，淅淅恶风。'], ['切诊', '阳浮而阴弱。'],
  ],
  source: '《伤寒论》辨太阳病脉证并治上：太阳中风，阳浮而阴弱。阳浮者，热自发；阴弱者，汗自出。啬啬恶寒，淅淅恶风，翕翕发热，鼻鸣干呕者，桂枝汤主之。',
  sections: [
    ['一、采集代理 · 原文事实', '太阳病，头痛，发热，汗出，恶风。太阳中风，阳浮而阴弱。'],
    ['二、推理代理 · 证候依据', '阳浮者，热自发；阴弱者，汗自出。'],
    ['三、推理代理 · 方证对应', '啬啬恶寒，淅淅恶风，翕翕发热，鼻鸣干呕者，桂枝汤主之。'],
    ['四、推理代理 · 原方组成', '桂枝三两（去皮），芍药三两，甘草二两（炙），生姜三两（切），大枣十二枚（擘）。'],
    ['五、复核代理 · 独立复核演示', '桂枝本为解肌，若其人脉浮紧，发热汗不出者，不可与之也。常须识此，勿令误也。'],
    ['六、人工最终签收 · 研习边界', '此处仅演示原文证据、方证与独立复核的阅读流程。古方剂量保留原文，不作现代用药换算；未运行 AI，未签收、未归档。'],
  ],
} as const;
