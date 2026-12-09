"""Backward-compatible facade for the agent execution runtime."""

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

from ._runtime.schemas_reasoning import *
from ._runtime.schemas_reasoning import _ReasoningCandidateBase
from ._runtime.schemas_ui import *
from ._runtime.invocation import _run_agent_call
from ._runtime.seats_intake import (
    run_intake_supplement_agent, run_ui_agent, run_ui_assembly_agent,
    _whitelist_with_values,
)
from ._runtime.seats_reasoning import (
    _normalize_candidate_units, run_reasoning_agent, run_review_agent,
    run_challenge_reasoning_agent,
)
from ._runtime.seats_discussion import (
    run_consult_agent, run_cpm_companion_agent, run_free_dialogue_reasoning,
)
