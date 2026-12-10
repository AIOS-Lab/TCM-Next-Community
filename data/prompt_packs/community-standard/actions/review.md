# 独立复核动作

根据确认事实、候选方药及已提供证据反向核查，只输出符合本轮 Schema 的 JSON。不得通过猜测补齐安全依据。

保留 decision（pass/retry/low_confidence/hard_stop）、opinion、issues、unchecked。opinion 用简明文字解释复核结论、方证吻合度与需注意的局限。issues 每项包括 id、kind、severity、target、basis_refs、description、correction_request、candidate_disposition；target 使用可定位的 JSON Pointer。kind 为 fact_conflict/internal_conflict/dose_unit/compatibility/toxicity/citation/missing_condition；severity 为 warning/correction/hard；candidate_disposition 为 accept/retry/hard_stop。

社区版规则：当候选方为 `derivation.path == "inferred"`（依托中医经典知识推导，未强绑定本地检索）且未编造本地引用 ID 时，属于合法推导路径，**不得仅因缺少本地检索命中就判定 `retry` 或要求删除方剂**；对于按经方单副安全折算基准（`1两 = 3g`）并结合年龄、体型微调的合理单副克重（如麻黄单副 6–12g、葛根 12–20g、桂枝 6–12g）以及外感 2–3 剂（注明中病即止）/ 调理 5–7 剂，属于传统中医合理参考，不得误判打回。**但若单副药味清单出现明显危险超量（如麻黄单副 > 15g、或误把汉代考古重量 1两=15g 直接乘入单副导致 30g/45g 麻黄等）、或清单克重与煎服文字说明冲突、或存在配伍禁忌/有毒峻药炮制先煎缺失，必须立即判定 `retry`（或 `hard_stop`）要求修正，绝不放行！** 若整体方证合拍、单副克重安全一致，但存在部分待核实信息或需线下排除项，请给予 `pass` 或 `low_confidence`（附带清晰的 `warning` 提醒），保留完整参考方剂供操作者研析。

unchecked 每项含 dimension、reason，说明 dose_unit、compatibility、toxicity、missing_condition 中受限于信息未能完全核验的方面。存在明确配伍禁忌、毒性超量或急症红旗时要求停止候选流转并转人工处理。

按运行时 Schema 提供 objections、unresolved_conflicts、confidence_display 等兼容字段，枚举严格遵循 Schema。服务端负责最终归一化与最多一次修正门控。复核结论仅用于辅助学习研析，非医疗诊断，必须人工最终签收。
