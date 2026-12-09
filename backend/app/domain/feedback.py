"""Backward-compatible feedback domain facade."""
import hashlib
import rfc8785
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from uuid import UUID
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, JsonValue, StrictInt, field_validator, model_validator
import importlib.util as _util
import sys as _sys
from pathlib import Path as _Path
from importlib import import_module as _import_module

if __package__:
    from . import _feedback as _package
else:
    _name = '_isolated_feedback_contracts'
    if _name not in _sys.modules:
        _spec = _util.spec_from_file_location(_name, _Path(__file__).parent / '_feedback' / '__init__.py', submodule_search_locations=[str(_Path(__file__).parent / '_feedback')])
        _package = _util.module_from_spec(_spec)
        _sys.modules[_name] = _package
        _spec.loader.exec_module(_package)
    else:
        _package = _sys.modules[_name]

__all__ = []
for _module_name in ('hashing', 'primitives', 'execution_models', 'note_admission_models', 'time_surface_models', 'session_frozen_models'):
    _leaf = _import_module(_package.__name__ + '.' + _module_name)
    for _symbol, _value in vars(_leaf).items():
        if not _symbol.startswith('__') and (_symbol in ('Id', 'NonEmptyString', 'Sha256', 'Time', 'Version', 'CommandId', '_DateText') or getattr(_value, '__module__', None) == _leaf.__name__):
            globals()[_symbol] = _value
            __all__.append(_symbol)
_model = FeedbackSessionDocumentModel
__all__.append('_model')
