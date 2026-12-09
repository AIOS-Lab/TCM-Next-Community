"""app.core.cpm_companion_service

异步伴生成药推演服务（CPM Companion Service）：
- 架构设计（2026-10-23 Master 裁定）：
  主方推演完成并审验通过后，立即上屏展示（毫秒不延误）；
  利用操作者审视、阅读主方方案的生理时间窗口（15~30 秒），
  在后台异步启动伴生 Agent 动作（cpm_companion.v1）；
- 伴生 Agent 以确凿主方（方名、治法、证型、君臣药味）为纯净上下文，
  结合 7,505 药典库召回的候选证据，推导出高度契合的中成药平替建议；
- 推演完成后通过 SSE 事件 `cpm_alternatives_ready` 渐进式通知前端平滑展开，
  并原子持久化写入草稿，长程病程完整闭环。
"""

import asyncio
import logging
import threading
import time
from typing import Any, Dict, List, Optional

from app.chatcore.cpm_catalog import cpm_catalog_adapter
from app.core.agent_gateway import agent_gateway
from app.core.model_routes import ModelOperationSnapshot
from app.core.consult_service import _scan_executable_content, draft_lock
from app.storage import fact_ledger_store
from app.storage.fact_ledger_store import DraftReadError

logger = logging.getLogger("tcm.cpm_companion")


def _scan_cpm_companion_safety(data: Dict[str, Any]) -> List[str]:
    """对伴生 Agent 产出的所有展示与持久化文本字段执行可执行处方扫描（P1-3 复核修正）。

    扫描对象：
    - condition_understood
    - clinical_analysis
    - alternatives 列表中每项的 product_name, efficacy_match, usage_spec, avoid_if
    如果夹带饮片克重（如北沙参15克）、煎服法（如水煎服）、剂数等非法处方内容，返回违规列表。
    """
    violations: List[str] = []
    for field in ("condition_understood", "clinical_analysis"):
        text = str(data.get(field) or "").strip()
        hits = _scan_executable_content(text)
        if hits:
            violations.append(f"字段 {field} 违规: {'、'.join(hits)}")

    for idx, item in enumerate(data.get("alternatives") or [], start=1):
        if not isinstance(item, dict):
            continue
        for key in ("product_name", "efficacy_match", "usage_spec"):
            text = str(item.get(key) or "").strip()
            hits = _scan_executable_content(text)
            if hits:
                violations.append(f"第 {idx} 项候选 {key} 违规: {'、'.join(hits)}")
        for avoid in item.get("avoid_if") or []:
            hits = _scan_executable_content(str(avoid))
            if hits:
                violations.append(f"第 {idx} 项候选 avoid_if 违规: {'、'.join(hits)}")

    return violations


def _run_companion_task_sync(
    session,
    inference: Dict[str, Any],
    facts: Dict[str, Any],
    generation_id: str,
    operation_snapshot: Optional[ModelOperationSnapshot] = None,
) -> None:
    """在后台独立线程中同步执行伴生推演（不阻塞主事件循环）。"""
    try:
        # 1. 检查代次是否已被撤销或换代
        if getattr(session, "generation_id", None) != generation_id:
            logger.info("伴生 Agent 放弃：当前会话代次已变更")
            return

        # 2. 从 7,505 药典库快速召回候选条目作为证据素材
        candidates = cpm_catalog_adapter.retrieve_candidate_evidence(inference, limit=8)
        raw_options = []
        if candidates:
            evidence_bundle = cpm_catalog_adapter.format_cpm_evidence_bundle(candidates)

            # 3. 有候选证据才调用伴生 Agent
            scenario = getattr(session, "encounter_type", None) or "first_visit"
            data = agent_gateway.run_cpm_companion(
                facts=facts,
                current_plan=inference,
                scenario=scenario,
                evidence=evidence_bundle,
                operation_snapshot=operation_snapshot,
            )
            raw_options = data.get("alternatives")
            if not isinstance(raw_options, list):
                logger.warning("伴生 Agent 放弃：成药选项不是有效列表")
                return
        elif not cpm_catalog_adapter.total_count:
            logger.warning("伴生 Agent 放弃：中成药证据目录无可读数据")
            return

        # 4. 再次检查代次：推演期间操作者可能进行了调整改方
        if getattr(session, "generation_id", None) != generation_id:
            logger.info("伴生 Agent 结果丢弃：推演期间方案已换代")
            return

        if not raw_options:
            if not (session.profile_id and session.episode_id):
                return
            with draft_lock(session.profile_id, session.episode_id):
                if getattr(session, "generation_id", None) != generation_id:
                    logger.info("伴生 Agent 放弃提交空结果：session 代次已变")
                    return
                draft = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)
                if not draft or draft.get("generation_id") != generation_id:
                    logger.info("伴生 Agent 放弃提交空结果：草稿不存在或代次不符")
                    return
                empty_fields = {"cpm_status": "empty", "cpm_alternatives": []}
                fact_ledger_store.save_pending_draft(session.profile_id, session.episode_id, {**draft, **empty_fields})
                if isinstance(getattr(session, "last_result", None), dict):
                    session.last_result.update(empty_fields)
                session.broadcast_event("cpm_alternatives_ready", {
                    "generation_id": generation_id,
                    "status": "empty",
                    **empty_fields,
                    "message": "当前主方辨证暂无对应非处方中成药规格推荐",
                })
                logger.info("伴生 Agent 已提交空结果：%s", "无推荐选项" if candidates else "无候选证据")
            return

        # 5. 处方安全守卫扫描（2026-10-25 商业级鲁棒性与三态化）：
        # 严防 Agent 产物中夹带饮片克重与煎服法；单项违规安全剔除，全量违规广播 blocked 状态
        safe_options = []
        item_violations = []
        for idx, item in enumerate(raw_options, start=1):
            if not isinstance(item, dict):
                continue
            item_hits = []
            for key in ("product_name", "efficacy_match", "usage_spec"):
                h = _scan_executable_content(str(item.get(key) or ""))
                if h:
                    item_hits.extend(h)
            for avoid in item.get("avoid_if") or []:
                h = _scan_executable_content(str(avoid))
                if h:
                    item_hits.extend(h)
            if item_hits:
                item_violations.append(f"第 {idx} 项候选（{item.get('product_name')}）涉处方违规: {'、'.join(item_hits)}")
            else:
                safe_options.append(item)

        header_violations = []
        for field in ("condition_understood", "clinical_analysis"):
            h = _scan_executable_content(str(data.get(field) or ""))
            if h:
                header_violations.append(f"字段 {field} 违规: {'、'.join(h)}")

        # 若顶层分析违规或全部候选均涉违规，进行明确阻断并通知前端，杜绝静默消失
        if header_violations or not safe_options:
            all_vios = header_violations + item_violations
            logger.warning("伴生 Agent 产物被处方安全守卫全量拦截: %s", "；".join(all_vios))
            blocked_msg = "本次中成药参考因安全原因未展示。"
            payload = {
                "generation_id": generation_id,
                "status": "blocked",
                "cpm_alternatives": [],
                "cpm_status": "blocked",
                "cpm_blocked_reason": blocked_msg,
                "violations": all_vios,
            }
            if session.profile_id and session.episode_id:
                with draft_lock(session.profile_id, session.episode_id):
                    draft = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)
                    if getattr(session, "generation_id", None) != generation_id or not draft or draft.get("generation_id") != generation_id:
                        return
                    blocked_fields = {key: payload[key] for key in ("cpm_status", "cpm_alternatives", "cpm_blocked_reason")}
                    fact_ledger_store.save_pending_draft(session.profile_id, session.episode_id, {**draft, **blocked_fields})
                    if isinstance(getattr(session, "last_result", None), dict):
                        session.last_result.update(blocked_fields)
                    session.broadcast_event("cpm_alternatives_ready", payload)
            return

        if item_violations:
            logger.info("伴生 Agent 产物部分项涉违规，已安全剔除 %d 项，保留 %d 项合规候选", len(item_violations), len(safe_options))
        raw_options = safe_options

        # 6. 经过药典权威核验（对齐证据等级与共有药味）
        verified_options = cpm_catalog_adapter.verify_dosage_form_options(
            raw_options,
            current_formula_herbs=inference.get("herbs") or [],
        )

        for option in verified_options:
            option.pop("composition_herbs", None)
            if option.get("evidence_status") == "kb_verified":
                record = cpm_catalog_adapter.get_by_name(str(option.get("product_name") or ""))
                if record is not None:
                    option["composition_herbs"] = list((record.get("composition_herbs") or [])[:8])

        condition_understood = str(data.get("condition_understood") or "")
        clinical_analysis = str(data.get("clinical_analysis") or "")

        # 7. 原子提交与广播阶段（P1-2 修正：持有草稿锁与代次 CAS）
        # 彻底杜绝在推演期间方案换代导致的旧代次结果污染当前会话内存或写错草稿
        if session.profile_id and session.episode_id:
            with draft_lock(session.profile_id, session.episode_id):
                # 锁内第一道 CAS：检查 session 当前代次
                if getattr(session, "generation_id", None) != generation_id:
                    logger.info("伴生 Agent 放弃提交：session 代次已变 (%s != %s)", getattr(session, "generation_id", None), generation_id)
                    return

                # 锁内第二道 CAS：读取草稿（带微量重试防极短 IO 延时）
                draft = None
                for _ in range(4):
                    draft = fact_ledger_store.get_pending_draft(session.profile_id, session.episode_id)
                    if draft:
                        break
                    time.sleep(0.05)

                if not draft or draft.get("generation_id") != generation_id:
                    logger.info("伴生 Agent 放弃提交：草稿不存在或代次不符")
                    return

                # 校验通过，原子持久化草稿
                draft["cpm_alternatives"] = verified_options
                draft["cpm_status"] = "ready"
                draft["cpm_analysis"] = {
                    "condition_understood": condition_understood,
                    "clinical_analysis": clinical_analysis,
                }
                fact_ledger_store.save_pending_draft(session.profile_id, session.episode_id, draft)

                # 锁内原子更新当前 session 内存态
                if not getattr(session, "last_result", None) or not isinstance(session.last_result, dict):
                    session.last_result = {}
                session.last_result["cpm_alternatives"] = verified_options
                session.last_result["cpm_status"] = "ready"

                # 锁内广播 SSE 事件
                payload = {
                    "generation_id": generation_id,
                    "status": "ready",
                    "cpm_status": "ready",
                    "cpm_alternatives": verified_options,
                    "condition_understood": condition_understood,
                    "clinical_analysis": clinical_analysis,
                }
                session.broadcast_event("cpm_alternatives_ready", payload)
                logger.info("伴生推演已成功原子提交并广播 (generation: %s, 条数: %d)", generation_id, len(verified_options))
        else:
            # 极少数无 profile/episode 测试会话降级
            if getattr(session, "generation_id", None) == generation_id:
                if getattr(session, "last_result", None) and isinstance(session.last_result, dict):
                    session.last_result["cpm_alternatives"] = verified_options
                    session.last_result["cpm_status"] = "ready"
                payload = {
                    "generation_id": generation_id,
                    "status": "ready",
                    "cpm_status": "ready",
                    "cpm_alternatives": verified_options,
                    "condition_understood": condition_understood,
                    "clinical_analysis": clinical_analysis,
                }
                session.broadcast_event("cpm_alternatives_ready", payload)

    except DraftReadError as e:
        # P3 §2.4 唯一例外：伴生是 Advisory，草稿读不出状态即放弃本次伴生，
        # 不写 cpm_status、不广播伴生终态、不产生 HTTP 错误码。
        logger.warning("伴生 Agent 放弃：草稿状态不可读（%s）", e.code)
        return
    except Exception as e:
        logger.warning("伴生 Agent 异步推演异常退出: %s", e)


def trigger_async_cpm_companion(
    session,
    inference: Dict[str, Any],
    facts: Dict[str, Any],
    generation_id: str,
    operation_snapshot: Optional[ModelOperationSnapshot] = None,
) -> None:
    """入口：在主方广播后启动后台线程执行伴生成药推演。"""
    t = threading.Thread(
        target=_run_companion_task_sync,
        args=(session, inference, facts, generation_id, operation_snapshot),
        daemon=True,
        name=f"cpm-companion-{generation_id[:8]}",
    )
    t.start()
