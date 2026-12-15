from dataclasses import replace
from secrets import token_hex

import pytest

from app.adapters.outbound.security_adapter import JwtTokenAdapter
from app.config import get_settings
from app.main import create_app

KEYS = ("JWT_SECRET", "SERVICE_JWT_SECRET", "REFRESH_TOKEN_PEPPER")


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch):
    for name in ("IDENTITY_ENV", "ENVIRONMENT", "ENV", "GOOGLE_COOKIE_SECURE"):
        monkeypatch.delenv(name, raising=False)
    for name in KEYS:
        monkeypatch.setenv(name, token_hex(32))


def test_defaults_to_production():
    settings = get_settings()
    assert settings.environment == "production"
    assert settings.google_cookie_secure
    for value in (settings.jwt_secret, settings.service_jwt_secret, settings.refresh_token_pepper):
        assert value not in repr(settings)


def test_environment_aliases_and_precedence(monkeypatch):
    monkeypatch.setenv("ENV", "test")
    assert get_settings().environment == "test"
    monkeypatch.setenv("ENVIRONMENT", "PRODUCTION")
    assert get_settings().environment == "production"
    monkeypatch.setenv("IDENTITY_ENV", " development ")
    assert get_settings().environment == "development"


@pytest.mark.parametrize("mode", ["", " ", "prodution"])
def test_invalid_environment_stops_startup(monkeypatch, mode):
    monkeypatch.setenv("IDENTITY_ENV", mode)
    with pytest.raises(ValueError, match="IDENTITY_ENV"):
        create_app()


@pytest.mark.parametrize("key", KEYS)
@pytest.mark.parametrize("mode", ["production", "development", "test"])
def test_required_secrets_in_every_environment(monkeypatch, key, mode):
    monkeypatch.setenv("IDENTITY_ENV", mode)
    monkeypatch.delenv(key)
    with pytest.raises(ValueError, match=key):
        create_app()


@pytest.mark.parametrize("key", KEYS)
@pytest.mark.parametrize("value", ["", " " * 32, "x" * 64, "too-short", "change-me" * 5])
def test_weak_secrets_stop_startup(monkeypatch, key, value):
    monkeypatch.setenv("IDENTITY_ENV", "development")
    monkeypatch.setenv(key, value)
    with pytest.raises(ValueError, match=key) as error:
        create_app()
    if value:
        assert value not in str(error.value)


@pytest.mark.parametrize("key", ["jwt_secret", "service_jwt_secret"])
def test_pepper_cannot_reuse_signing_keys(key):
    settings = get_settings()
    with pytest.raises(ValueError, match="must differ"):
        replace(settings, refresh_token_pepper=getattr(settings, key))


def test_refresh_hash_is_independent_of_jwt_key():
    settings = get_settings()
    original = JwtTokenAdapter(settings).hash_refresh_token("token")
    rotated = replace(settings, jwt_secret=token_hex(32))
    assert JwtTokenAdapter(rotated).hash_refresh_token("token") == original
    rotated = replace(settings, refresh_token_pepper=token_hex(32))
    assert JwtTokenAdapter(rotated).hash_refresh_token("token") != original
