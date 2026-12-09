"""storage 模块公共导出（A.1 纠偏版）"""

from app.storage.interfaces import (
    IKnowledgeEngine,
    IInteractionAssetStore,
    IFactLedgerStore,
    IOperatorProfileStore,
    RetrievalResult,
)
from app.storage.local_document_store import (
    LocalSQLiteClient,
    StorageError,
    StorageInvalidRequest,
    StoragePermissionDenied,
    StorageUnavailable,
    ResourceAlreadyExists,
    ResourceNotFound,
    local_document_client,
)
from app.storage.local_document_store import (
    LocalURIBuilder,
    InvalidIdentifierError,
    local_uri,
    validate_id,
)
from app.storage.fact_ledger_store import (
    DraftReadError,
    FactLedgerStore,
    PersistenceFailureError,
    draft_read_error_body,
    fact_ledger_store,
)
from app.storage.interaction_store import (
    InteractionAssetStore,
    interaction_asset_store,
)
from app.storage.profile_store import (
    OperatorProfileStore,
    SEED_PROFILES,
    operator_profile_store,
)
from app.storage.knowledge_engine import (
    KnowledgeEngine,
    knowledge_engine,
)
from app.storage.feedback_note_store import (
    FeedbackNoteStore,
    ContentConflictError,
    NoteLimitExceededError,
)

feedback_note_store = FeedbackNoteStore()

__all__ = [
    "IKnowledgeEngine",
    "IInteractionAssetStore",
    "IFactLedgerStore",
    "IOperatorProfileStore",
    "RetrievalResult",
    "LocalSQLiteClient",
    "StorageError",
    "StorageInvalidRequest",
    "StoragePermissionDenied",
    "StorageUnavailable",
    "ResourceAlreadyExists",
    "ResourceNotFound",
    "local_document_client",
    "LocalURIBuilder",
    "InvalidIdentifierError",
    "local_uri",
    "validate_id",
    "FactLedgerStore",
    "PersistenceFailureError",
    "DraftReadError",
    "draft_read_error_body",
    "fact_ledger_store",
    "InteractionAssetStore",
    "interaction_asset_store",
    "OperatorProfileStore",
    "SEED_PROFILES",
    "operator_profile_store",
    "KnowledgeEngine",
    "knowledge_engine",
    "FeedbackNoteStore",
    "feedback_note_store",
    "ContentConflictError",
    "NoteLimitExceededError",
]

from app.storage.sqlite_db import SQLiteDatabase, get_default_db, reset_default_db
from app.storage.sqlite_stores import (SQLiteOperatorProfileStore, SQLiteFactLedgerStore, SQLiteInteractionAssetStore, operator_profile_store, fact_ledger_store, interaction_asset_store)
from app.storage.local_document_store import extract_profile_id
OperatorProfileStore = SQLiteOperatorProfileStore
FactLedgerStore = SQLiteFactLedgerStore
InteractionAssetStore = SQLiteInteractionAssetStore
__all__ += ["SQLiteDatabase", "get_default_db", "reset_default_db", "SQLiteOperatorProfileStore", "SQLiteFactLedgerStore", "SQLiteInteractionAssetStore", "extract_profile_id"]
