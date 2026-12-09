"""Unit: a newly created workbench profile starts at version one."""
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app.core.workbench_scope import ensure_scope_container


def test_new_workbench_profile_has_initial_version():
    store = Mock()
    store.get_profile.return_value = None
    store.get_episode.return_value = {"episode_id": "episode-1"}
    session = SimpleNamespace(profile_id="profile-1", episode_id="episode-1")
    command = SimpleNamespace(input={"profile_snapshot": {"name": "测试"}}, command_id="cmd-1")
    with patch("app.core.profile_command_service.ProfileCommandService") as service:
        service.return_value._read.return_value = None
        result = ensure_scope_container(session, command, store)
    saved = store.save_profile.call_args.args[1]
    assert saved["version"] == 1
    assert result["profile"]["version"] == 1
