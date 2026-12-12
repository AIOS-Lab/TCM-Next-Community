"""Remove contact information from a model-bound copy."""

import re

_CONTACT_KEYS = {"phone", "phonenumber", "mobile", "telephone", "手机号", "联系电话"}
_IDENTITY_NAME_KEYS = {"patientname", "profilename", "姓名"}
_PROFILE_CONTAINERS = {"profile", "profile_snapshot", "profile_context", "patient_profile"}
_MOBILE = re.compile(r"(?<![0-9])(?:0|\+?86[ ()-]*)?1[3-9](?:[ ()-]*[0-9]){9}(?![0-9])")


def _is_contact_key(key):
    return re.sub(r"[_ -]", "", key.casefold()) in _CONTACT_KEYS


def _is_redacted_key(key, parent_key=None):
    normalized = re.sub(r"[_ -]", "", str(key).casefold())
    if normalized in _CONTACT_KEYS or normalized in _IDENTITY_NAME_KEYS:
        return True
    if normalized == "name" and parent_key in _PROFILE_CONTAINERS:
        return True
    return False


def _contact_numbers(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if _is_contact_key(key) and isinstance(item, str):
                digits = re.sub(r"[^0-9]", "", item)
                if digits:
                    yield digits
            else:
                yield from _contact_numbers(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _contact_numbers(item)


def redact_model_contacts(value):
    patterns = [_MOBILE]
    patterns.extend(
        re.compile(r"(?<![0-9])" + r"[ ()-]*".join(digits) + r"(?![0-9])")
        for digits in sorted(set(_contact_numbers(value)), key=lambda item: (-len(item), item))
    )

    def redact(item, parent_key=None):
        if isinstance(item, dict):
            return {
                redact(key): redact(child, key)
                for key, child in item.items()
                if not _is_redacted_key(key, parent_key)
            }
        if isinstance(item, (list, tuple)):
            return [redact(child, parent_key) for child in item]
        if isinstance(item, str):
            for pattern in patterns:
                item = pattern.sub("[联系方式已遮蔽]", item)
        return item

    return redact(value)
