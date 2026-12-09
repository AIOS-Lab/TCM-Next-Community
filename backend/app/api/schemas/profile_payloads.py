"""Profile and episode command payloads."""

from typing import Annotated, Literal, Optional

from pydantic import Field, model_validator

from app.api.schemas.feedback_payloads import FeedbackCommandPayload
from app.domain.feedback import FeedbackContractModel, Id


class ProfileInputPayload(FeedbackContractModel):
    name: Optional[str] = None
    gender: Literal["male", "female", "unknown"]
    birth_year: Optional[Annotated[int, Field(strict=True)]] = None
    relationship_tag: Optional[str] = None
    age: Optional[Annotated[int, Field(strict=True, ge=0, le=150)]] = None
    phone: Optional[str] = None


class ProfilePatchFieldsPayload(FeedbackContractModel):
    name: Optional[str] = None
    gender: Literal["male", "female", "unknown"] = None
    birth_year: Optional[Annotated[int, Field(strict=True)]] = None
    relationship_tag: Optional[str] = None
    age: Optional[Annotated[int, Field(strict=True, ge=0, le=150)]] = None
    phone: Optional[str] = None

    @model_validator(mode="after")
    def nonempty_patch(self):
        if not self.model_fields_set:
            raise ValueError("profile 不得为空对象")
        return self


class ProfileCreatePayload(FeedbackCommandPayload):
    profile: ProfileInputPayload


class ProfilePatchPayload(FeedbackCommandPayload):
    profile: ProfilePatchFieldsPayload


class EpisodeCreatePayload(FeedbackCommandPayload):
    episode_id: Id
    chief_complaint: Annotated[str, Field(min_length=1)]
    encounter_type: Literal["first_visit", "follow_up"]
