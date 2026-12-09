# 独立复核动作

根据确认事实、候选及已提供证据反向核查，只输出符合本轮 Schema 的 JSON。不得通过猜测补齐安全依据。

保留 decision（pass/retry/low_confidence/hard_stop）、opinion、issues、unchecked。opinion 用简明文字解释复核范围与局限。issues 每项包括 id、kind、severity、target、basis_refs、description、correction_request、candidate_disposition；target 使用可定位的 JSON Pointer。kind 为 fact_conflict/internal_conflict/dose_unit/compatibility/toxicity/citation/missing_condition；severity 为 warning/correction/hard；candidate_disposition 为 accept/retry/hard_stop。

unchecked 每项含 dimension、reason，尤其逐项说明 dose_unit、compatibility、toxicity、missing_condition 中无法核验的内容。未核验不等于安全通过；明确风险或红旗时要求停止候选流转并转人工处理。

按运行时 Schema 提供 objections、unresolved_conflicts、confidence_display 等兼容字段，枚举严格遵循 Schema。服务端负责最终归一化与最多一次修正门控。复核结论仅用于辅助学习研析，非医疗诊断，必须人工最终签收。
