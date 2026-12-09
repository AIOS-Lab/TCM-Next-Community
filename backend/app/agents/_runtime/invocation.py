import json
import time
import uuid
from typing import Any, Dict, List, Literal, Optional, Type

from pydantic import BaseModel, Field, model_validator, field_validator

from app.agents.llm_client import ILLMClient
from app.agents.provider_adapter import ProviderAdapter
from app.core.context_assembler import context_assembler
from app.core.workbench_observability import record_call
from app.domain.enums import ConfidenceDisplay, Decision

import sys


def _rt(name, default):
    """Resolve facade patch seams without importing the facade."""
    facade = sys.modules.get("app.agents.agent_runtime")
    return getattr(facade, name, default) if facade is not None else default


def _run_agent_call(
    *,
    role: str,
    scenario: str,
    action: str,
    attempt: int,
    schema_model: Type[BaseModel],
    schema_id: str,
    model_kind: str,
    client: Optional[ILLMClient],
    invocation_id: Optional[str] = None,
    run_id: Optional[str] = None,
    channel: str = "",
    input_refs: Optional[List[Dict[str, Any]]] = None,
    provider_timeout_ms: Optional[int] = None,
    prompt_bundle: Any = None,
    **assemble_kwargs: Any,
) -> Dict[str, Any]:
    """统一的 v2 调用入口：装配 → 完整渲染 → 调用 → 回填 manifest。

    这里是所有业务 runtime 的唯一收口（本工程SPEC §4.1）：
    - 模板路径由 bundle 决定，六层一次性渲染；
    - 输出 Schema 只在 user 数据块出现一次，不再由各 extra 重复注入；
    - manifest 由服务端在真实调用前后回填，模型不得自行填写。
    """
    from app.core.prompt_bundle import load_bundle
    from app.core.prompt_manifest import build_manifest, finalize_manifest

    inv = invocation_id or f"inv-{uuid.uuid4().hex[:12]}"
    output_schema = {"schema_id": schema_id, "json_schema": schema_model.model_json_schema()}

    envelope, route = _rt("context_assembler", context_assembler).assemble_v2(
        role=role, scenario=scenario, action=action, attempt=attempt,
        invocation_id=inv, channel=channel, output_schema=output_schema,
        bundle=prompt_bundle,
        **assemble_kwargs,
    )
    system_text, user_text = envelope.render_messages()

    snapshot = prompt_bundle if prompt_bundle is not None else load_bundle()
    evidence = assemble_kwargs.get("evidence") or {}
    manifest = build_manifest(
        snapshot,
        invocation_id=inv,
        run_id=run_id or inv,
        role=role,
        scenario=scenario,
        action=action,
        attempt=attempt,
        schema_id=route.schema_id,
        template_keys=route.template_keys,
        fact_projection_version=envelope.fact_projection_version,
        input_refs=input_refs,
        retrieval_status=str(evidence.get("status") or "not_requested"),
        excluded_context=[{"reason": r} for r in envelope.excluded_context],
    )

    cli = client or ProviderAdapter()
    timeout = provider_timeout_ms / 1000.0 if provider_timeout_ms else None
    if scenario == "free_chat":
        from app.core.config_manager import config_manager
        free_timeout = config_manager.config.engineering_thresholds.get("free_dialogue_provider_timeout_ms", 60000) / 1000.0
        timeout = min(timeout, free_timeout) if timeout else free_timeout

    t0 = time.time()
    err_cat = None
    try:
        result = cli.complete(
            system_text, user_text, response_model=schema_model,
            model_kind=model_kind, invocation_id=inv, timeout=timeout,
        )
    except Exception as exc:
        duration_ms = (time.time() - t0) * 1000.0
        err_cat = type(exc).__name__
        record_call(
            seat=role,
            action=action,
            duration_ms=duration_ms,
            command_id=assemble_kwargs.get("command_id"),
            generation_id=inv,
            provider=getattr(cli, "provider_name", None),
            model=getattr(cli, "model_name", None),
            error_category=err_cat,
            scenario=scenario,
        )
        raise

    duration_ms = (time.time() - t0) * 1000.0
    finalize_manifest(
        manifest,
        system_text=system_text,
        user_text=user_text,
        provider=getattr(cli, "provider_name", None),
        model=result.model,
        usage=result.usage or None,
    )
    record_call(
        seat=role,
        action=action,
        duration_ms=duration_ms,
        command_id=assemble_kwargs.get("command_id"),
        generation_id=inv,
        provider=getattr(cli, "provider_name", None),
        model=result.model,
        usage=result.usage or None,
        error_category=None,
        scenario=scenario,
    )

    data = result.data.model_dump()
    if action == "consult":
        # SPEC §6.4：边界状态只由服务端校验后填写，模型自填一律丢弃。
        data["boundary_status"] = ""
    data["invocation_id"] = inv
    data["prompt_manifest"] = manifest
    if role == "reasoning_agent" and action in ("reasoning", "retry_reasoning", "adjustment"):
        from app.core.provenance import validate_provenance
        data["provenance"] = validate_provenance(data, evidence)
    return data
