"""Aggregate the v1 REST/SSE routers and preserve legacy endpoint imports."""

import json
import logging
import os
import time
import uuid
from typing import Any, Dict, Optional, List, Literal
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Query, Request, status
from functools import wraps
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, ValidationError, model_validator
from starlette.concurrency import run_in_threadpool

from app.agents.provider_adapter import test_provider_connection
from app.chatcore.cpm_catalog import cpm_catalog_adapter
from app.core.adjust_service import adjust_service
from app.core.agent_gateway import agent_gateway
from app.core.intake_supplement import SupplementError, SupplementService
from app.core.authorization_service import authorization_service
from app.core.config_manager import AppConfig, ConfigValidationError, config_manager
from app.core.config_generation_engine import config_generation_engine, ConfigGenerationError
from app.core import health_probe
from app.core.clinical_runtime_config import ClinicalConfigError, clinical_runtime_config
from app.core.consult_service import consult_service
from app.core.diagnostics_service import DiagnosticsError, diagnostics_service
from app.core.fact_confirmation_service import fact_confirmation_service
from app.core.maintenance_job_engine import maintenance_job_engine, MaintenanceJobError
from app.core.orchestrator import orchestrator
from app.core.pending_draft_service import pending_draft_service
from app.core.profile_command_service import ProfileCommandService, ProfileCommandError
from app.core.security import is_loopback_host, principal_service
from app.core.setup_service import setup_service, SetupError
from app.core.ui_surface_assembler import ui_surface_assembler
from app.core.workbench_preflight import IntakeSourceError, workbench_preflight
from app.domain import (
    CommandRequest,
    CommandResponse,
    CommandStatus,
    ConfirmRequest,
)
from app.core.workbench_record_service import workbench_record_service
from app.storage import (
    OpenVikingError,
    ResourceNotFound,
    ResourceAlreadyExists,
    openviking_client,
    openviking_uri,
    operator_profile_store,
    FeedbackNoteStore,
    ContentConflictError,
    NoteLimitExceededError,
)
from app.core.feedback_session_manager import (
    feedback_session_manager,
    FeedbackSessionError,
)
from app.core.follow_up_admission import AdmissionConflict, FollowUpAdmissionStore, follow_up_admission_store
from app.storage.feedback_session_store import feedback_session_store
from app.write_lock import SIDECAR_WRITE_LOCK
from app.domain.feedback import (
    canonical_json_rfc8785,
    sha256_hex,
)

from app.core.profile_deletion_service import preview_profile_deletion, profile_deletion_service
from app.domain.feedback import (
    Id, CommandId, Time, FeedbackContractModel, FeedbackSessionModel,
    ExecutionModel, ChiefComplaintBindingModel, OperatorTimeEventDraftModel,
)

# Preserve facade-level singletons and their original one-time wiring.
intake_supplement = SupplementService(agent_gateway, workbench_preflight)
feedback_session_manager._session_store = feedback_session_store
feedback_note_store = FeedbackNoteStore()
logger = logging.getLogger(__name__)

# Compatibility exports for callers and tests that patch the facade.
from app.api.routers import intake, system, diagnostics, config, workbench, analysis, profiles, feedback
from app.api.follow_up_command_runtime import (
    _admit_follow_up_locked,
    _ensure_invocation_recorded,
    _fault_pause_after_terminal,
    _follow_up_recovery_identity,
    _follow_up_request_hash,
    _read_completed_follow_up,
    _read_completed_follow_up_locked,
    _reconcile_promoted_from_admission,
    _record_invocation,
)
from app.api.http_helpers import (
    ENTITLEMENT_POLICY_KEY,
    _ENTITLEMENT_POLICIES,
    _HTTP_STATUS,
    _entitlement_policy,
    _gate_model_call,
    _mark_entitlement,
    _respond,
    _respond_assembly,
    _respond_consult,
)
from app.api.routers.analysis import (
    AnalysisCancelPayload,
    _analysis_scope,
    _post_analysis_action,
    _read_round_discussion_record,
    _read_round_discussion_snapshot,
    cancel_analysis_run,
    get_workbench_stream,
    post_analysis_retry_reasoning,
    post_analysis_retry_review,
    post_analysis_review_decision,
    read_analysis_run,
    read_workbench_consult_history,
)
from app.api.routers.config import (
    ProviderTestPayload,
    _mask_config,
    get_system_config,
    post_config_apply,
    post_config_rollback,
    post_config_validate,
    post_test_provider,
    update_system_config,
)
from app.api.routers.diagnostics import (
    get_maintenance_job,
    get_system_diagnostics_preview,
    post_maintenance_restart,
    post_system_diagnostics_export,
)
from app.api.routers.feedback import (
    _feedback_endpoint,
    _feedback_response,
    _verified_feedback_session,
    get_feedback_note,
    get_feedback_session,
    list_feedback_notes,
    post_feedback_answers,
    post_feedback_assemble,
    post_feedback_baseline,
    post_feedback_complete,
    post_feedback_discard,
    post_feedback_execution_report,
    post_feedback_finalize,
    post_feedback_freeze,
    post_feedback_prior_execution,
    post_feedback_scope,
    post_feedback_session_hydrate,
    post_feedback_session_messages,
    post_feedback_sessions,
    post_feedback_time_events,
)
from app.api.routers.intake import (
    get_clinical_runtime,
    get_cpm_detail,
    get_temporal_context,
    post_genui_assemble,
    post_genui_preflight,
    post_genui_supplement,
    post_workbench_warmup,
)
from app.api.routers.profiles import (
    _feedback_error,
    _profile_command,
    create_episode,
    get_batch_delete_status,
    get_episode_history_summary,
    get_episode_selection_reference,
    get_follow_up_reference,
    get_profile_contact,
    get_profile_delete_status,
    list_episodes,
    list_profiles,
    patch_profile,
    post_batch_delete,
    post_batch_delete_preview,
    post_profile,
    post_profile_delete,
    post_profile_delete_preview,
    post_profile_delete_recovery,
)
from app.api.routers.system import (
    create_system_session,
    get_feedback_write_capability,
    get_system_capabilities,
    get_system_health,
    get_system_setup,
    patch_system_preferences,
    patch_system_setup,
    post_authorization_clear,
    post_authorization_test_fixture,
)
from app.api.routers.workbench import (
    AnalysisConfirmRequest,
    _attach_feedback_session,
    get_workbench_draft_inspect,
    post_workbench_adjust,
    post_workbench_analysis_invalidate,
    post_workbench_command,
    post_workbench_confirm,
    post_workbench_consult,
    post_workbench_discard,
    post_workbench_draft_restore,
    post_workbench_draft_save,
    post_workbench_facts_confirm,
    post_workbench_records_delete,
    read_invocation,
    read_workbench_command_status,
)
from app.api.schemas.feedback_payloads import (
    FeedbackAnswerInput,
    FeedbackAnswersPayload,
    FeedbackAssemblePayload,
    FeedbackBaselinePayload,
    FeedbackCommandPayload,
    FeedbackCompletePayload,
    FeedbackCreatePayload,
    FeedbackDenialPayload,
    FeedbackDiscardPayload,
    FeedbackExecutionPayload,
    FeedbackFinalizePayload,
    FeedbackFreezePayload,
    FeedbackFrozenRefPayload,
    FeedbackHydratePayload,
    FeedbackMessagePayload,
    FeedbackPriorExecutionPayload,
    FeedbackRehydrateOriginPayload,
    FeedbackScopePayload,
    FeedbackSelectedPayload,
    FeedbackTimeEventsPayload,
    FixedFactInput,
    PriorExecutionTimePayload,
)
from app.api.schemas.profile_payloads import (
    EpisodeCreatePayload,
    ProfileCreatePayload,
    ProfileInputPayload,
    ProfilePatchFieldsPayload,
    ProfilePatchPayload,
)

consult_service.round_snapshot_reader = _read_round_discussion_snapshot
consult_service.round_scope_reader = _read_round_discussion_record


router = APIRouter()
router.prefix = "/api/v1"
router.include_router(intake.router)
# Warmup belongs to intake but was registered last in the original API.
_warmup_route = router.routes.pop()
router.include_router(system.router)
router.include_router(diagnostics.router)
router.include_router(config.router)
router.include_router(workbench.router)
router.include_router(analysis.router)
router.include_router(profiles.router)
router.include_router(feedback.router)
router.routes.append(_warmup_route)
del _warmup_route
