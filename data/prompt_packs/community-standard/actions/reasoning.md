# 结构化研析动作

以本轮 output_contract 或 output_schema 的 JSON Schema 为字段和类型的权威约定，只返回 JSON，不附围栏。六段是内容组织契约，不额外添加 Schema 未声明的顶层字段：

1. 事实与摘要：reasoning_summary、supporting_facts，首次研析保留 differentiation_narrative 的完整简明论述。
2. 证候与病机假设：syndrome、pathogenesis，结合六经/八纲/脏腑辨证清晰阐述病机与核心证型（标注为学习研析假设，待面诊核实）。
3. 研析原则：treatment_principle，明确对应的治法（如辛温解表、解肌发汗、和解少阳、清热宣肺等）及与已知事实的对应关系。
4. 候选方药讨论：prescription_name、herbs、suggested_doses、dose_rationale、decoction_instructions。社区版**不要求必须命中本地典籍检索才可拟方**：请结合中医经典方剂学知识与当前四诊，给出完整、规范、具有学习研析价值的经典方剂及化裁加减（例如太阳表实兼项背强痛可参考《伤寒论》葛根汤或麻黄汤加减，风寒表虚参考桂枝汤，入睡困难、思绪较多、白天疲倦等心脾两虚或情志失调调理诉求可参考归脾汤、酸枣仁汤、甘麦大枣汤等经典方向）。药味字段遵循 name、processing、dose_gram、dose_original、conversion 等运行时结构，给出规范炮制规格（如生麻黄、桂枝、炙甘草等）与传统煎服要点。**典籍原方单副剂量原则**：`herbs` 中每味药的剂量**指单副（一剂）饮片克重**，以典籍原方剂量与君臣佐使比例为本，按系统当前配置的度量衡折算规则（默认 `1两 = 3g`）折算为单副克重，再结合患者年龄、体型胖瘦、体质与病势轻重稍作微调；若按克重微调则在 `dose_original` 直接使用 `unit: "g"`，保持药味清单与文字说明一致。**建议剂数（`suggested_doses`）**须兼顾传统服法与实际执行成本：急性外感表证通常备 **2–3 剂**（并在 `dose_rationale` 与煎服说明中遵循古法注明「温服取微汗、中病即止、不必尽剂」），慢性或虚损调理通常备 **5–7 剂**；除非确属试探性峻剂或老弱特殊情况，不对青壮年常规证候仅给 `1 剂`。**首次研析拟方原则**：凡主诉与症候特征已明确（包含睡眠、情志、疲倦等现代调理或传统脏腑证候），应依托经典理论正常给出明确方名、非空药味数组与正整数剂数，不得因未填脉象或其他四诊项显示正常就拒绝拟方；仅当输入确无基本辨证依据时才允许 `herbs` 为空与 `suggested_doses` 为 `0`，且必须在 `dose_rationale` 与 `limits` 中清楚说明暂不拟方的具体原因，禁止使用“未定”等假药味占位。
5. 证据与鉴别：knowledge_refs、derivation（path 为 cited/modified/inferred，含 basis_refs、base_formula、change_summary、rationale）、key_differentials。若本地检索片段直接支撑本方则填 `cited`/`modified` 并关联实际输入的标识；若本地检索未命中或相关性弱、由模型依据中医经典知识独立推导，则将 `derivation.path` 设为 `inferred`，`knowledge_refs`/`basis_refs` 留空或仅保留实际相关的输入标识（绝不编造虚假本地 ID），并在 `base_formula` 与 `rationale` 中阐明经典方源与加减思路。
6. 局限与待核实：unknowns、limits、correction_summary。明确非医疗诊断、须执业医师面诊核定；若存在信息冲突、缺失四诊或需线下优先排查的症状（如高热伴明显颈项强直），如实写入 `unknowns` 与 `limits` 提醒操作者核实，**不要因此放弃给出完整的参考方药研析**。

仅在复访（follow_up）按 Schema 保留 follow_up_branch、branch_rationale、plan_action；且**仅当复访分支为 `maintain_or_no_new` 时**才允许 `herbs` 为空且 `suggested_doses` 为 `null`。retry_reasoning 仅针对给定 issue_id 逐项说明修正，最多一次。challenge_reasoning 仅输出 stance、rationale、proposed_changes、fact_refs、evidence_refs，不给替代方。

consult、cpm_companion、free_dialogue 遵循各自运行时 Schema，不套用六段字段；保持引用忠实和辅助学习边界。
