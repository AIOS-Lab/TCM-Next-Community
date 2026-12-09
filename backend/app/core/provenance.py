"""core.provenance

推理侧证据来源核验与三路径降级（本工程SPEC §7.2 / ADR-007 D3）。

三路径：
- cited（有据）：必须有真实可定位且支持该项声称的 basis_refs；
- modified（化裁）：必须有明确基础方 base_formula 及变更摘要；
- inferred（推断）：允许无库内匹配，但如实自述为理论推断，不伪造经典条文。

降级逻辑：
- 声称 cited 但引用在已提供证据中不存在或不可用，有效路径降为 inferred，
  并记录 knowledge_gap=True。**绝不因引用缺失抹去整个候选方案**；
- 声称 modified 但未提供基础方，降为 inferred 并保留其化裁自述；
- 真实可定位引用核验通过，有效路径维持 cited。
"""

from __future__ import annotations

from typing import Any, Dict, List, Mapping, Optional


def validate_provenance(
    candidate: Mapping[str, Any],
    evidence: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """对候选方案的推导路径与引用进行真实性核验与必要降级。

    返回结构严格满足 SPEC §7.2：
    {
      "claimed_path": str,
      "effective_path": str,
      "reference_checks": [{ref, status: verified|not_found|unavailable|mismatch, reason}],
      "knowledge_gap": bool,
    }
    """
    derivation = candidate.get("derivation") or {}
    if isinstance(derivation, dict):
        claimed_path = str(derivation.get("path") or "inferred").lower()
        basis_refs = list(derivation.get("basis_refs") or [])
        base_formula = derivation.get("base_formula")
    else:
        claimed_path = "inferred"
        basis_refs = []
        base_formula = None

    if claimed_path not in ("cited", "modified", "inferred"):
        claimed_path = "inferred"

    ev = evidence or {}
    ev_status = str(ev.get("status") or "not_requested")
    ev_items = list(ev.get("items") or [])

    # 建立输入证据的精确查找表（支持 id 与 uri 两种标识）
    available_refs: Dict[str, Dict[str, Any]] = {}
    for item in ev_items:
        if isinstance(item, dict):
            if item.get("uri"):
                available_refs[str(item["uri"])] = item
            if item.get("id"):
                available_refs[str(item["id"])] = item

    reference_checks: List[Dict[str, str]] = []
    all_refs_verified = True

    if not basis_refs and claimed_path == "cited":
        all_refs_verified = False

    for ref in basis_refs:
        ref_str = str(ref).strip()
        if not ref_str:
            continue
        if ev_status == "failure":
            status = "unavailable"
            reason = f"知识检索服务异常，引用 [{ref_str}] 当前不可核验"
            all_refs_verified = False
        elif ref_str not in available_refs:
            status = "not_found"
            reason = f"引用 [{ref_str}] 在本次已提供证据中不存在"
            all_refs_verified = False
        else:
            status = "verified"
            reason = f"引用 [{ref_str}] 在已提供证据中已验证存在"
        reference_checks.append({"ref": ref_str, "status": status, "reason": reason})

    # 三路径有效判定与降级
    knowledge_gap = False
    effective_path = claimed_path

    if claimed_path == "cited":
        if basis_refs and all_refs_verified:
            effective_path = "cited"
            knowledge_gap = False
        else:
            # 依据不足或无法核验：降为 inferred，但保留候选自述（SPEC §7.2）
            effective_path = "inferred"
            knowledge_gap = True
    elif claimed_path == "modified":
        if base_formula and str(base_formula).strip():
            effective_path = "modified"
            knowledge_gap = False
        else:
            effective_path = "inferred"
            knowledge_gap = True
    else:  # inferred
        effective_path = "inferred"
        knowledge_gap = False

    return {
        "claimed_path": claimed_path,
        "effective_path": effective_path,
        "reference_checks": reference_checks,
        "knowledge_gap": knowledge_gap,
    }
