"""Every test gets its own settings folder: a developer's saved autonomy levels (fleetmind/.local)
never change how a test behaves, and no test writes there."""
import pytest


@pytest.fixture(autouse=True)
def _private_settings(tmp_path_factory, monkeypatch):
    monkeypatch.setenv("FLEETMIND_LOCAL_DIR", str(tmp_path_factory.mktemp("settings")))
