import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator


def _validate_id(value: str) -> str:
    if ".." in value:
        raise ValueError("ID 不允许包含 ..")
    return value


def _validate_uuid(value: str) -> str:
    UUID(value)
    return value


Id = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5._-]*$"), AfterValidator(_validate_id)]


NonEmptyString = Annotated[str, Field(min_length=1)]


Sha256 = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


Time = Annotated[StrictInt, Field(ge=0)]


Version = Annotated[StrictInt, Field(ge=1)]


CommandId = Annotated[str, Field(pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"), AfterValidator(_validate_uuid)]


class FeedbackContractModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def _unique_strings(values: List[str]) -> List[str]:
    if len(values) != len(set(values)):
        raise ValueError("数组元素不得重复")
    return values


_DateText = Annotated[str, Field(pattern=r"^\d{4}-\d{2}-\d{2}$")]
