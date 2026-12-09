import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator

from .execution_models import CandidateModel, ExecutionModel, FollowUpBaselineModel, MessageModel, SourceEpisodeRevisionModel
from .primitives import CommandId, FeedbackContractModel, Id, NonEmptyString, Sha256, Time, Version

class FeedbackNoteModel(FeedbackContractModel):
    """v1 全字段保留；v2 只追加连续分析增量，不替换旧真源。"""

    schema_version: Literal["feedback_note.v1", "feedback_note.v2"]
    feedback_id: Id
    profile_id: Id
    source_episode_id: Optional[Id]
    target_episode_id: Optional[Id]
    messages: List[MessageModel]
    candidate_changes: List[CandidateModel]
    execution_report: Optional[ExecutionModel]
    operator_completed_at: Time
    supersedes_id: Optional[Id]
    feedback_session_id: Optional[Id] = None
    baseline: Optional[FollowUpBaselineModel] = None
    time_events: List["OperatorTimeEventModel"] = []
    collection_answers: List["FollowUpAnswerModel"] = []
    final_review: Optional[Dict[str, JsonValue]] = None
    session_version: Optional[Version] = None
    frozen_snapshot_id: Optional[Id] = None

    @model_validator(mode="after")
    def validate_v2_increment(self):
        if self.schema_version == "feedback_note.v2":
            if self.feedback_session_id is None or self.baseline is None:
                raise ValueError("v2 注记必须绑定会话与基准")
        return self


class FeedbackNoteIndexEntryModel(FeedbackContractModel):
    schema_version: Literal["feedback_note_index_entry.v1"]
    profile_id: Id
    feedback_id: Id
    note_ref: NonEmptyString
    note_sha256: Sha256
    operator_completed_at: Time


class FrozenInputRefModel(FeedbackContractModel):
    input_snapshot_id: Id
    confirmation_receipt_id: Id
    fact_envelope_hash: Sha256


class FollowUpAdmissionModel(FeedbackContractModel):
    """复诊正式接诊的持久受理存根（创建后不可变）。"""

    schema_version: Literal["follow_up_admission.v1"]
    command_id: CommandId
    session_id: Id
    profile_id: Id
    episode_id: Id
    workflow_id: Id
    frozen_input_ref: FrozenInputRefModel
    source_revision: Optional[SourceEpisodeRevisionModel] = None
    request_hash: Sha256
    created_at: Version
    status: Literal["admitted"]


class EpisodeClaimModel(FeedbackContractModel):
    """(profile_id, episode_id) 的唯一占用声明（创建后不可变）。"""

    schema_version: Literal["episode_claim.v1"]
    profile_id: Id
    episode_id: Id
    workflow_id: Id
    session_id: Id
    command_id: CommandId
    created_at: Version


class SummaryModel(FeedbackContractModel):
    text: str
    summary_version: Time
    generated_at: Time
