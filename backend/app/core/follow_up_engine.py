"""core.follow_up_engine

复诊四分支推演与转归审核引擎 (Phase D)：
- 负责精准回读当前病程 (episode) 的前次就诊处方、剂量及确认记录；
- 支持四分支决策：maintain(守方原量), adjust(随证化裁), change(病机转化换方), restart(重辨推梳)；
- 审核席执行前后吻合度复核，阻止矛盾调整或无依据大变。
"""

from typing import Any, Dict, List, Optional
import copy
import logging
import re
from app.core.dose_display import dose_is_placeholder
from app.storage.fact_ledger_store import fact_ledger_store
from app.domain.enums import EventType

logger = logging.getLogger(__name__)


def project_round_index(records: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Build a deterministic legacy projection without mutating records or L3 events.

    Only records with a unique workflow, a positive integer creation timestamp,
    and a valid nonconflicting explicit number can be assigned automatically.
    The returned projection is not durable until an approved store persists it.
    """
    result = [copy.deepcopy(record) for record in records]
    workflows: Dict[str, int] = {}
    numbers: Dict[int, int] = {}
    for record in result:
        workflow = record.get("workflow_id")
        index = record.get("round_index")
        if isinstance(workflow, str) and workflow.strip():
            workflows[workflow] = workflows.get(workflow, 0) + 1
        if type(index) is int and index >= 0:
            numbers[index] = numbers.get(index, 0) + 1
    reserved = set(numbers)
    pending = []
    for record in result:
        workflow = record.get("workflow_id")
        created = record.get("created_at")
        index = record.get("round_index")
        valid_identity = (isinstance(workflow, str) and bool(workflow.strip()) and workflows[workflow] == 1
                          and all(isinstance(record.get(key), str) and bool(record[key].strip())
                                  for key in ("profile_id", "episode_id")))
        valid_time = type(created) is int and created > 0
        valid_index = index is None or (type(index) is int and index >= 0 and numbers[index] == 1)
        record["round_editable"] = bool(valid_identity and valid_time and valid_index)
        if record["round_editable"] and index is None:
            pending.append(record)
    next_index = 1
    for record in sorted(pending, key=lambda item: (item["created_at"], item["workflow_id"])):
        while next_index in reserved:
            next_index += 1
        record["round_index"] = next_index
        reserved.add(next_index)
        next_index += 1
    return result


def round_history_projection(profile_id, episode_id, summary, profile_store, session_store):
    """Backfill public round mappings without modifying episode or ledger records."""
    from app.write_lock import cross_process_lock

    if summary.get("truncated"):
        raise ValueError("历史记录截断，无法安全建立轮次索引")
    docs = session_store.list_by_profile(profile_id)
    sessions = [doc.session for doc in docs if episode_id in
                (doc.session.source_episode_id, doc.session.target_episode_id)]
    entries = summary.get("entries", [])

    def _plan_rows(existing_index):
        rows = copy.deepcopy(existing_index["rounds"]) if existing_index else []
        indexed = {row.get("workflow_id") for row in rows}
        candidates = []
        for session in sessions:
            if session.workflow_id not in indexed:
                candidates.append({"profile_id": profile_id, "episode_id": episode_id,
                    "workflow_id": session.workflow_id, "created_at": session.created_at,
                    "round_index": session.round_index})
        for entry in entries:
            workflow = entry.get("workflow_id")
            if workflow not in indexed and not any(r["workflow_id"] == workflow for r in candidates):
                candidates.append({"profile_id": profile_id, "episode_id": episode_id,
                    "workflow_id": workflow, "created_at": entry.get("created_at"),
                    "round_index": 0 if entry.get("encounter_type") == "first_visit" else entry.get("round_index")})
        seed = [{"profile_id": profile_id, "episode_id": episode_id, **row} for row in rows]
        projected = project_round_index(seed + candidates)
        for record in projected[len(rows):]:
            rows.append({key: record.get(key) for key in ("workflow_id", "round_index", "created_at", "round_editable")})
        return rows

    index = profile_store.read_round_index(profile_id, episode_id)
    rows = _plan_rows(index)
    if index is None or len(rows) != len(index["rounds"]):
        with cross_process_lock():
            index = profile_store.read_round_index(profile_id, episode_id)
            rows = _plan_rows(index)
            if index is None or len(rows) != len(index["rounds"]):
                index = profile_store.write_round_index(profile_id, episode_id, rows)
    by_workflow = {}
    for row in index["rounds"]:
        by_workflow.setdefault(row.get("workflow_id"), []).append(row)
    output = copy.deepcopy(summary)
    output["schema_version"] = "episode_history_summary.v2"
    output["truncated"] = False
    session_by_workflow = {session.workflow_id: session for session in sessions}
    for entry in output.get("entries", []):
        matches = by_workflow.get(entry.get("workflow_id"), [])
        entry["round_index"] = matches[0].get("round_index") if len(matches) == 1 else None
        entry["round_editable"] = False
        entry["round_state"] = "ARCHIVED_READONLY"
        entry["sealed"] = True
        if entry.get("encounter_type") == "follow_up":
            entry["first_visit_snapshot"] = None
            session = session_by_workflow.get(entry.get("workflow_id"))
            if session is not None:
                payload = session.model_dump(mode="json")
                answers = payload.get("collection_answers") or []
                entry["follow_up_snapshot"] = {
                    **(entry.get("follow_up_snapshot") or {}),
                    "execution_report": payload.get("execution_report"),
                    "collection_answers": answers,
                    "fixed_facts": [answer for answer in answers if str(answer.get("question_id", "")).startswith("fixed.")],
                    "last_surface": payload.get("last_surface"),
                }
    output["entries"].sort(key=lambda entry: (entry.get("round_index") is None, entry.get("round_index") or 0, entry["workflow_id"]))
    return output


_CN_NUM = {
    "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
}


def _cn_int(token: Optional[str]) -> Optional[int]:
    if not token:
        return None
    token = str(token).strip()
    if token.isdigit():
        return int(token)
    if token in _CN_NUM:
        return _CN_NUM[token]
    if "十" in token:
        left, _, right = token.partition("十")
        tens = _CN_NUM.get(left, 1) if left else 1
        ones = _CN_NUM.get(right, 0) if right else 0
        return tens * 10 + ones
    return None


def _count(text: Optional[str], pattern: str) -> Optional[int]:
    match = re.search(pattern, text or "")
    return _cn_int(match.group(1)) if match else None


def _daily_formula_doses(text: Optional[str]) -> Optional[int]:
    return _count(text, r"每日\s*([一二两三四五六七八九十\d]+)\s*剂")


def _daily_times(text: Optional[str]) -> Optional[int]:
    return _count(text, r"每日\s*([一二两三四五六七八九十\d]+)\s*次")


def _split_times(text: Optional[str]) -> Optional[int]:
    return _count(text, r"分\s*(?:早晚|早、晚|早|晚)?\s*([一二两三四五六七八九十\d]+)\s*次")


def _explicit_course_days(text: Optional[str]) -> Optional[int]:
    return _count(text, r"(?:疗程|连服|共服|服用)?\s*([一二两三四五六七八九十\d]+)\s*(?:天|日)")


def _positive_int(value) -> Optional[int]:
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _cpm_course_days(item: Dict[str, Any]) -> Optional[int]:
    explicit = _explicit_course_days(item.get("course"))
    if explicit:
        return explicit
    dosage = item.get("dosage")
    return _explicit_course_days(dosage)


def _recommendation_defaults(pdata: Dict[str, Any], form: Optional[str]) -> Dict[str, Any]:
    """把结构化建议换算成复诊入口可直接继承的默认值；缺项保持 None。"""
    cpm = [item for item in (pdata.get("cpm_recommendations") or []) if isinstance(item, dict)]
    first_cpm = cpm[0] if cpm else {}
    if form == "cpm" and first_cpm:
        course_days = _cpm_course_days(first_cpm)
        doses_text = first_cpm.get("course") or first_cpm.get("dosage")
        frequency_text = first_cpm.get("frequency")
        if not frequency_text:
            times = _daily_times(first_cpm.get("dosage"))
            frequency_text = f"每日 {times} 次" if times else None
    else:
        placeholder = dose_is_placeholder(pdata)
        doses = None if placeholder else (
            _positive_int(pdata.get("suggested_doses")) or _positive_int(pdata.get("confirmed_doses"))
        )
        per_day = _daily_formula_doses(pdata.get("decoction_instructions")) or 1
        course_days = (doses + per_day - 1) // per_day if doses else None
        doses_text = f"{doses} 剂" if doses else None
        instructions = pdata.get("decoction_instructions")
        times = _daily_times(instructions) or _split_times(instructions)
        if times:
            frequency_text = f"每日 {times} 次"
        else:
            daily = _daily_formula_doses(instructions)
            frequency_text = f"每日 {daily} 剂" if daily else None
    generated_at = _positive_int(pdata.get("recommendation_generated_at"))
    return {
        "recommendation_generated_at": generated_at,
        "suggested_course_days": course_days,
        "suggested_doses_text": doses_text,
        "suggested_frequency_text": frequency_text,
    }



class FollowUpEngine:
    """复诊业务与证据回读引擎"""

    def __init__(self, store=None, history_service=None):
        self.store = store or fact_ledger_store
        self.history_service = history_service

    def get_last_visit_context(self, profile_id: Optional[str], episode_id: Optional[str],
                               workflow_id: Optional[str] = None) -> Dict[str, Any]:
        """前次就诊证据化基准：follow_up_reference.v2，四态完整、零伪造。

        workflow_id 明确时只认该次分析；不得回落到“最新归档”。
        """
        from app.core.episode_history_service import EpisodeHistoryService

        reference: Dict[str, Any] = {
            "schema_version": "follow_up_reference.v2",
            "profile_id": profile_id, "source_episode_id": episode_id,
            "workflow_id": None, "confirmation_event_id": None, "closure_event_id": None,
            "status": "no_source", "reason": None,
            "accepted_candidate_ref": None, "syndrome": None, "prescription_name": None,
            "herbs": [], "confirmed_doses": None, "prescription": None,
            "cpm_status": "unavailable", "cpm_recommendations": [], "recommendation_form": "unknown",
            "review": {"band": None, "decision": None, "raw_decision": None},
            "archived_with_risk": None, "risk_summary_version": None,
            "risk_ack": None, "risk_ack_text": None, "historical_facts": {},
        }
        if not profile_id or not episode_id:
            return reference

        service = self.history_service or EpisodeHistoryService(ledger_store=self.store)
        summary = service.get_follow_up_history(profile_id, episode_id)

        entries = summary.get("entries") or []
        if workflow_id is not None:
            entries = [entry for entry in entries if entry.get("workflow_id") == workflow_id]
            if not entries:
                reference["status"] = "unavailable"
                reference["reason"] = "workflow_not_found"
                reference["has_history"] = False
                reference["reference_status"] = "unavailable"
                return reference
        if not entries:
            reference["status"] = "unarchived"
            return reference

        # 最近归档无法证明时，不得悄悄跳过它改用更旧的方。
        latest = entries[0]
        presc = latest.get("prescription") or {}
        if presc.get("status") != "verified" or not presc.get("data"):
            reference["status"] = "unavailable"
            reference["reason"] = presc.get("reason", "unproven_link")
            # 兼容键：P4 及以前的消费方与既有自洽审核入口。
            reference["has_history"] = False
            reference["reference_status"] = "unavailable"
            return reference

        pdata = presc["data"]
        if dose_is_placeholder(pdata):
            pdata = {**pdata, "confirmed_doses": None, "suggested_doses": None}
        # 历史事实账本读取同为强依赖：错误必须传播，不得静默当作空历史。
        events = service.get_events_strict(profile_id, episode_id)
        historical_facts: Dict[str, Any] = {}
        for evt in events:
            if (evt.event_type is EventType.FACT_ASSERTED
                    and evt.workflow_id == latest.get("workflow_id")
                    and evt.recorded_at <= latest.get("recorded_at")):
                statuses = evt.payload.get("fact_statuses") or {}
                for key, status in statuses.items():
                    if status != "observed":
                        historical_facts.pop(key, None)
                for field in ("negative_facts", "unknown_facts", "unobserved_declarations"):
                    for key in evt.payload.get(field) or ():
                        historical_facts.pop(key, None)
                historical_facts.update({key: value for key, value in (evt.payload.get("facts") or {}).items()
                                         if statuses.get(key, "observed") == "observed"})
        # ADR-SUP-2026-11-20 §1.2：历史基础键只读兼容投影到 aspect 键。
        # 只影响本次读取送给模型的基准视图，不回写任何不可变历史事件。
        from app.domain import fact_key_registry as _fact_registry
        historical_facts, _legacy_fact_keys = _fact_registry.project_legacy_aspects(historical_facts)
        if _legacy_fact_keys:
            logger.info("[follow-up] 历史事实按 aspect 只读投影：%s", ",".join(sorted(_legacy_fact_keys)))

        raw_review = pdata.get("review")
        review_detail = {
            "band": raw_review.get("band") if isinstance(raw_review, dict) else pdata.get("review_band"),
            "decision": raw_review.get("decision") if isinstance(raw_review, dict) else None,
            "raw_decision": raw_review.get("raw_decision") if isinstance(raw_review, dict) else None,
        }
        cpm_recommendations = copy.deepcopy(pdata.get("cpm_recommendations") or [])
        has_formula = bool(pdata.get("prescription_name") and pdata.get("herbs"))
        recommendation_form = (
            "both" if has_formula and cpm_recommendations else
            "formula" if has_formula else "cpm" if cpm_recommendations else "unknown"
        )
        reference.update({
            "status": "verified",
            "workflow_id": latest.get("workflow_id"),
            "confirmation_event_id": latest.get("confirmation_event_id"),
            "closure_event_id": latest.get("closure_event_id"),
            "accepted_candidate_ref": pdata.get("accepted_candidate_ref"),
            "syndrome": pdata.get("syndrome"),
            "prescription_name": pdata.get("prescription_name"),
            "herbs": pdata.get("herbs") or [],
            "confirmed_doses": pdata.get("confirmed_doses"),
            "prescription": copy.deepcopy(pdata),
            "cpm_status": "available" if cpm_recommendations else "unavailable",
            "cpm_recommendations": cpm_recommendations,
            "recommendation_form": recommendation_form,
            "review": review_detail,
            "archived_with_risk": pdata.get("archived_with_risk"),
            "risk_summary_version": pdata.get("risk_summary_version"),
            "risk_ack": pdata.get("risk_ack"),
            "risk_ack_text": pdata.get("risk_ack_text"),
            "historical_facts": historical_facts,
            # 兼容键：evaluate_follow_up_branch / verify_consistency 与旧消费方。
            "has_history": True,
            "last_syndrome": pdata.get("syndrome"),
            "last_prescription_name": pdata.get("prescription_name"),
            "last_doses": pdata.get("confirmed_doses"),
            "last_herbs": pdata.get("herbs") or [],
            "review_band": pdata.get("review_band"),
        })
        reference.update(_recommendation_defaults(pdata, reference.get("recommendation_form")))
        return reference

    def evaluate_follow_up_branch(
        self,
        current_facts: Dict[str, Any],
        history: Dict[str, Any],
    ) -> Dict[str, Any]:
        """四分支辨证判定规则 (根据转归与症状变化)

        返回:
          - branch: maintain | adjust | change | restart
          - rationale: 调方理由与依据
          - changes: 增删药味或调整说明
        """
        if not history.get("has_history"):
            return {
                "branch": "restart",
                "rationale": "未检索到当前病程前次就诊方药基准，按初诊标准重新辨证。",
                "changes": [],
            }

        # 过滤基准事实字典自身，仅保留临床反馈事实
        eval_facts = {k: v for k, v in current_facts.items() if k != "历史就诊基准"}
        text = " ".join(f"{k}:{v}" for k, v in eval_facts.items())

        # 1. 守方 (maintain): 症减势平，守原方续服
        if any(w in text for w in ["减轻", "好转", "大减", "平稳", "显效", "未变", "守方"]):
            # 排除明确的新发或加重（注意避免“无新发”被误伤）
            has_negative = False
            for bad_word in ["加重", "剧痛", "恶化", "转见", "出现新症"]:
                if bad_word in text:
                    has_negative = True
                    break
            if "新发" in text and "无新发" not in text and "没有新发" not in text:
                has_negative = True

            if not has_negative:
                return {
                    "branch": "maintain",
                    "rationale": f"前服【{history.get('last_prescription_name')}】药中病机，主症向愈，邪未尽除，守原方继服。",
                    "changes": ["原方原量续服"],
                }

        # 2. 随证加减 (adjust): 主证大减但见次症/余邪兼夹
        if any(w in text for w in ["兼见", "口干", "咽痛", "便溏", "胸满", "腹胀", "伴见", "轻度", "化裁"]):
            return {
                "branch": "adjust",
                "rationale": f"主病仍在【{history.get('last_syndrome', '少阳')}】，但夹杂兼见变症，随证化裁加减标药。",
                "changes": ["主方骨架保留", "佐使药微调"],
            }

        # 3. 病机转化 (change): 邪退正虚或传经换方
        if any(w in text for w in ["转为", "传变", "由寒化热", "入里", "正虚", "盗汗", "换方"]):
            return {
                "branch": "change",
                "rationale": "病机已发生传变或转化，前法已不中病机，更易新方以应变局。",
                "changes": ["更选新方"],
            }

        # 4. 重辨 (restart): 病情错杂反复
        return {
            "branch": "restart",
            "rationale": "药后变逆或证情复杂多变，重起四诊全盘梳理辨析。",
            "changes": ["重构病机链条"],
        }

    def verify_consistency(
        self,
        current_facts: Dict[str, Any],
        inference: Dict[str, Any],
        history: Dict[str, Any],
    ) -> List[str]:
        """审核前后变化与处方决策的吻合度 (审核席防呆)"""
        objections = []
        if not history.get("has_history"):
            return objections

        branch = inference.get("follow_up_branch")
        text = " ".join(str(value) for key, value in current_facts.items()
                        if key not in {"历史就诊基准", "实际服药执行", "执行报告绑定来源", "temporal_context"}
                        and not isinstance(value, (dict, list)))
        outcome_text = re.sub(r"(?:没有|并未|未见|未|无|不能判断是否|无法判断是否)(?:明显|继续)?(?:加重|剧烈|无效|加剧)", "", text)

        # 反证拦截 1: 反馈加重恶化，却依然无理由强行守方
        execution = current_facts.get("实际服药执行")
        not_executed = isinstance(execution, dict) and execution.get("state") == "not_executed"
        worsening = any(word in outcome_text for word in ("加重", "剧烈", "加剧"))
        ineffective = "无效" in outcome_text and not not_executed
        if (worsening or ineffective) and branch == "maintain":
            objections.append("本次情况明确反馈加重或无效，推演仍判定为守方，前后逻辑矛盾。")

        # 反证拦截 2: 反馈全愈大减，却判定重换大苦大寒剧烈之方
        if any(w in text for w in ["全愈", "完全消失", "诸症悉除"]) and branch in ["change", "restart"]:
            objections.append("诸症已平，无故重开大方，不合中正平和之道。")

        return objections


follow_up_engine = FollowUpEngine()
