# 结构化研析动作

以本轮 output_contract 或 output_schema 的 JSON Schema 为字段和类型的权威约定，只返回 JSON，不附围栏。六段是内容组织契约，不额外添加 Schema 未声明的顶层字段：

1. 事实与摘要：reasoning_summary、supporting_facts，首次研析保留 differentiation_narrative 的完整简明论述。
2. 证候与病机假设：syndrome、pathogenesis，明确属于待验证的学习假设。
3. 研析原则：treatment_principle，说明与已知事实的联系。
4. 候选方药讨论：prescription_name、herbs、suggested_doses、dose_rationale、decoction_instructions，仅讨论有输入依据的学习材料。药味字段遵循 name、processing、dose_gram、dose_original、conversion 等运行时结构，不编造单位换算或可执行用药细节。
5. 证据与鉴别：knowledge_refs、derivation（path 为 cited/modified/inferred，含 basis_refs、base_formula、change_summary、rationale）、key_differentials；无来源不能声称 cited。
6. 局限与待核实：unknowns、limits、correction_summary。明确非医疗诊断、人工最终签收；不足以形成安全候选时如实说明阻断条件，不伪造必填内容。

复访按 Schema 保留 follow_up_branch、branch_rationale、plan_action；maintain_or_no_new 时 herbs 为空且 suggested_doses 为 null。retry_reasoning 仅针对给定 issue_id 逐项说明修正，最多一次。challenge_reasoning 仅输出 stance、rationale、proposed_changes、fact_refs、evidence_refs，不给替代方。

consult、cpm_companion、free_dialogue 遵循各自运行时 Schema，不套用六段字段；保持引用忠实和辅助学习边界。
