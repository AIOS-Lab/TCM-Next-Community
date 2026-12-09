import asyncio
import json
import time
import uuid
from copy import deepcopy
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Dict, Optional

from app.core.agent_gateway import ModelSeatFailure, agent_gateway
from app.core.config_manager import config_manager
from app.core.intake_capture import CaptureValidationError, build_capture_projection, compute_intake_digest, validate_capture
from app.core.context_assembler import (
    FOUR_DIAGNOSIS_TASK_TYPES,
    context_assembler,
    normalize_negative_fact,
    normalize_unknown_fact,
)
from app.core.ledger_writer import ledger_writer
from app.core.preflight import CONTEXT_REALITY, preflight_gate
from app.core.workbench_navigation import MenuValidationError, load_navigation_assets, resolve_menu_path
from app.core.workbench_observability import record_call
from app.write_lock import serialized_write
from app.core.analysis_runs import analysis_runs, evidence_view, inference_view, review_view, now_ms
from hashlib import sha256
from app.domain import (
    ChannelType,
    CommandRequest,
    CommandStatus,
    ConfigVersions,
    Decision,
    EncounterState,
)
from app.domain.command import CommandResponse
from app.domain.facts import FactStatus, project_facts
from app.storage import knowledge_engine

import sys
from importlib import import_module

def _if_attr(name, default=None):
    facade = sys.modules.get("app.core.intake_flow")
    if facade is not None and hasattr(facade, name):
        return getattr(facade, name)
    module = _SYMBOL_MODULES.get(name)
    if module is not None:
        return getattr(import_module("app.core._intake." + module), name)
    return default

_SYMBOL_MODULES = {'_ledger_fact_statuses': 'input_projection', '_config_versions_from': 'input_projection', 'config_versions_from_bundle': 'input_projection', '_InputRejection': 'input_projection', '_snapshot_facts': 'input_projection', '_rejected': 'input_projection', '_review_request_payload': 'input_projection', '_frozen_terms': 'input_projection', 'IntakeReviewContinuation': 'input_projection', '_run_event': 'run_events', '_run_lost': 'run_events', '_run_write': 'run_events', '_run_failure': 'run_events', '_review_state_changed': 'review_actions', 'continue_intake_review': 'review_actions', 'execute_analysis_action': 'review_actions', 'publish_reviewed_intake': 'publication', '_publish_intake_candidate': 'publication', '_check_prescription_safety': 'publication', '_prescription_herb_names': 'publication', '_hard_stop': 'publication', '_V2_INPUT_SCHEMA': 'input_projection', '_V3_INPUT_SCHEMA': 'input_projection', '_ALLOWED_INPUT_STATUSES': 'input_projection', '_FOLLOW_UP_REFERENCE_SCHEMAS': 'input_projection', '_FOLLOW_UP_REFERENCE_MODEL_FIELDS': 'input_projection', '_REVIEW_STATES': 'input_projection'}

def _run_event(session, key, event, payload, **updates):
    if key is None:
        return True

    def emit():
        envelope = analysis_runs.record_event(key, event, payload, **updates)
        if envelope is not None:
            session.broadcast_event(event, envelope)
        return envelope is not None

    accepted, emitted = analysis_runs.commit_if_current(key, emit)
    return accepted and emitted


def _run_lost(session, cmd, key):
    result = _if_attr('_review_state_changed')(session, cmd)
    if key is not None:
        snapshot = analysis_runs.snapshot_for(key)
        if snapshot and snapshot['cancelled']:
            result.data = {'analysis_run': snapshot, 'restore': snapshot['restore']}
    return result


def _run_write(key, mutation):
    return analysis_runs.commit_if_current(key, mutation) if key is not None else (True, mutation())


def _run_failure(session, key, stage, code, retry):
    if key is None:
        return
    restore = analysis_runs.restore_ref(key)
    failure = dict(stage=stage, code=code, retry=retry, restore=restore,
                   preserved_reasoning=stage == 'review')
    _if_attr('_run_event')(session, key, 'run_failed', failure, state=f'failed_{stage}', failure=failure, restore=restore)


