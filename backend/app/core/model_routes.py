from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Dict, Mapping, Optional
import uuid

from app.core.config_manager import AppConfig, ConfigValidationError, ProviderItem


@dataclass(frozen=True)
class ResolvedModelRoute:
    route_id: str
    provider_id: str
    model_id: str
    model_name: str
    reasoning_effort: Optional[str]
    timeout_ms: int

    def public_metadata(self) -> Dict[str, Any]:
        return {
            "route_id": self.route_id,
            "provider_id": self.provider_id,
            "model_id": self.model_id,
            "requested_model": self.model_name,
            "timeout_ms": self.timeout_ms,
        }


@dataclass(frozen=True)
class ModelOperationSnapshot:
    operation_id: str
    runtime_revision: Optional[str]
    prompt_bundle_version: str
    routes: Mapping[str, ResolvedModelRoute]
    connections: Mapping[str, ProviderItem]
    weights_and_measures: Mapping[str, Any] = field(default_factory=lambda: MappingProxyType({}))
    traditional_units: Mapping[str, Any] = field(default_factory=lambda: MappingProxyType({}))
    prompt_pair_id: Optional[str] = None
    prompt_bundle: Any = None

    def public_metadata(self) -> Dict[str, Any]:
        return {
            "operation_id": self.operation_id,
            "runtime_revision": self.runtime_revision,
            "prompt_bundle_version": self.prompt_bundle_version,
            "prompt_pair_id": self.prompt_pair_id,
            "traditional_units_version": self.traditional_units.get("version"),
            "routes": {key: route.public_metadata() for key, route in self.routes.items()},
            "provider_connection_refs": {
                provider_id: {"api_base": provider.api_base}
                for provider_id, provider in self.connections.items()
            },
        }


def _freeze(value: Any) -> Any:
    if isinstance(value, dict):
        return MappingProxyType({key: _freeze(item) for key, item in value.items()})
    if isinstance(value, list):
        return tuple(_freeze(item) for item in value)
    return value


def thaw_unit_rules(value: Any) -> Any:
    """Return detached, ordinary JSON-shaped data from an operation snapshot."""
    if isinstance(value, Mapping):
        return {key: thaw_unit_rules(item) for key, item in value.items()}
    if isinstance(value, tuple):
        return [thaw_unit_rules(item) for item in value]
    return value


def _legacy_route(config: AppConfig, route_id: str) -> ResolvedModelRoute:
    provider_id = {
        "intake": config.agents.ui_provider,
        "reasoning": config.agents.reasoning_provider,
        "review": config.agents.review_provider,
    }[route_id]
    provider = config.providers.get(provider_id)
    if provider is None:
        raise ConfigValidationError("runtime", f"agents.{route_id}_provider", "供应商不存在")
    model_name = provider.model_reasoner if route_id == "reasoning" else provider.model_chat
    if not model_name:
        raise ConfigValidationError("runtime", f"providers.{provider_id}", "legacy 模型字段为空")
    return ResolvedModelRoute(
        route_id=route_id,
        provider_id=provider_id,
        model_id="legacy_reasoner" if route_id == "reasoning" else "legacy_chat",
        model_name=model_name,
        reasoning_effort=provider.reasoning_effort,
        timeout_ms=240000,
    )


def create_operation_snapshot(
    config: AppConfig,
    *,
    runtime_revision: Optional[str],
    prompt_bundle_version: str,
    operation_id: Optional[str] = None,
    prompt_pair_id: Optional[str] = None,
    prompt_bundle: Any = None,
) -> ModelOperationSnapshot:
    routes: Dict[str, ResolvedModelRoute] = {}
    connections: Dict[str, ProviderItem] = {}
    for route_id in ("intake", "reasoning", "review"):
        if config.agents.routes is None:
            route = _legacy_route(config, route_id)
            provider = config.providers[route.provider_id]
        else:
            binding = config.agents.routes[route_id]
            provider = config.providers[binding.provider_id]
            model = provider.models[binding.model_id]
            route = ResolvedModelRoute(
                route_id=route_id,
                provider_id=binding.provider_id,
                model_id=binding.model_id,
                model_name=model.name,
                reasoning_effort=model.reasoning_effort,
                timeout_ms=binding.timeout_ms,
            )
        routes[route_id] = route
        connections[route.provider_id] = provider.model_copy(deep=True)
    return ModelOperationSnapshot(
        operation_id=operation_id or str(uuid.uuid4()),
        runtime_revision=runtime_revision,
        prompt_bundle_version=prompt_bundle_version,
        routes=MappingProxyType(routes),
        connections=MappingProxyType(connections),
        weights_and_measures=_freeze(config.weights_and_measures.model_dump(mode="python")),
        traditional_units=_freeze(config.traditional_units.model_dump(mode="python")),
        prompt_pair_id=prompt_pair_id,
        prompt_bundle=prompt_bundle,
    )
