// 右栏「与 AI 交流」面板（R3-5 §6.2；2026-09-21 SPEC §5 / §6 升级）。
//
// 产出边界（定案 D-2）：本面板只承载**当前病程专属就地辨析**，不产出独立可执行方剂；
// 研讨不构成独立方剂来源，不新增审核通道，也不推进分析状态机；
// 交流本身不得修改当前方剂——只有操作者明确确认「根据交流调整方剂」才触发新推理。
//
// 界面纪律：
// - 未推演时由父组件置灰入口，本面板不渲染空壳对话；
// - 失败如实：模型席位失败、校验失败、急症阻断、语境不明均显式说明，绝不伪造成回复；
// - 迟到响应按 workflow + 推演代次守卫**整体丢弃**（不部分合并，2026-09-21 SPEC §5.4）。
import { useWorkbenchStore } from '../../store/useWorkbenchStore';
import type { DiscussionProps } from './consult/factLayers';
import { RoundReadonlyConsult } from './consult/RoundReadonlyConsult';
import { FormalConsultPanel } from './consult/FormalConsultPanel';

export { readableAnalysisText } from './consult/formatting';

export default function ConsultPanel(props: DiscussionProps | { mode?: 'formal' }) {
  const profileId = useWorkbenchStore(state => state.profileId);
  const episodeId = useWorkbenchStore(state => state.episodeId);
  if (props.mode === 'round-readonly') return <RoundReadonlyConsult key={JSON.stringify([profileId, episodeId, props.scope.key])} {...props} />;
  if (props.mode === 'history') return <RoundReadonlyConsult key={JSON.stringify(props.target)} {...props} />;
  return <FormalConsultPanel />;
}
