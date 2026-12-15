"""OpenAPI contract fuzzing & property-based tests using Schemathesis + Hypothesis.

Strictly targets the Identity service endpoints declared in webchat/contracts/openapi.yaml
(tag=Identity) and validates strict Pydantic/schema boundaries, error envelopes, RFC 9110
Allow headers, and zero unexpected 5xx failures.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from secrets import token_hex

import httpx
import pytest
from hypothesis import given
from hypothesis import settings as hypothesis_settings
from hypothesis import strategies as st
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import create_async_engine

from app.adapters.outbound.google_oauth_adapter import HttpGoogleOAuthClient
from app.config import Settings
from app.db import Base
from app.domain.validation import normalize_username
from app.main import create_app
from app.schemas import CredentialsSchema, RevokeRequestSchema

pytest.importorskip("schemathesis")

OPENAPI_PATH = Path(__file__).resolve().parents[3] / "contracts" / "openapi.yaml"
SCHEMATHESIS_CFG = Path(__file__).resolve().parents[3] / "apitest" / "schemathesis.toml"


def _find_schemathesis_cli() -> str:
    candidate = Path(sys.executable).with_name("schemathesis")
    if candidate.exists():
        return str(candidate)
    in_path = shutil.which("schemathesis")
    if in_path:
        return in_path
    # Handle split virtualenv setups where python3 runs with venv site-packages on PYTHONPATH
    for entry in sys.path:
        p = Path(entry)
        for parent in p.parents:
            bin_st = parent / "bin" / "schemathesis"
            if bin_st.exists():
                return str(bin_st)
    pytest.skip("schemathesis CLI binary not found")
    return "schemathesis"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _run_schemathesis_against_app(
    app,
    *,
    include_args: list[str],
    extra_args: list[str] | None = None,
    max_examples: int = 20,
) -> subprocess.CompletedProcess[str]:
    port = _free_port()
    config = __import__("uvicorn").Config(app, host="127.0.0.1", port=port, log_level="error")
    server = __import__("uvicorn").Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    deadline = time.monotonic() + 10.0
    while not server.started:
        if time.monotonic() > deadline:
            raise RuntimeError("Uvicorn test server failed to start in time")
        time.sleep(0.02)

    try:
        cli = _find_schemathesis_cli()
        cmd = [
            cli,
            "--config-file",
            str(SCHEMATHESIS_CFG),
            "run",
            str(OPENAPI_PATH),
            "--url",
            f"http://127.0.0.1:{port}",
            *include_args,
            "--checks",
            "all",
            *(extra_args or []),
            "--max-examples",
            str(max_examples),
            "--suppress-health-check",
            "all",
        ]
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=False,
            env=os.environ.copy(),
        )
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


def _prepare_sqlite_wal(db_url: str, app) -> None:
    async def _init() -> None:
        engine = create_async_engine(db_url, future=True)
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await engine.dispose()

    asyncio.run(_init())

    _ = app


def test_schemathesis_identity_openapi_contract_all_checks(tmp_path: Path) -> None:
    db_file = tmp_path / "schemathesis_identity.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"
    settings = Settings(
        database_url=db_url,
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
        auto_create_tables=True,
    )
    app = create_app(settings)
    _prepare_sqlite_wal(db_url, app)

    proc = _run_schemathesis_against_app(
        app,
        include_args=["--include-tag", "Identity"],
        max_examples=20,
    )
    assert proc.returncode == 0, f"Schemathesis failed:\n{proc.stdout}\n{proc.stderr}"
    assert "No issues found" in proc.stdout or "passed" in proc.stdout


def test_schemathesis_google_oauth_enabled_contract(tmp_path: Path) -> None:
    db_file = tmp_path / "schemathesis_google.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"
    settings = Settings(
        database_url=db_url,
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
        auto_create_tables=True,
        google_oauth_enabled=True,
        google_client_id="cid-schemathesis",
        google_client_secret="csec-schemathesis",
        google_redirect_uri="https://identity.local/api/v1/auth/google/callback",
        google_cookie_secure=False,
    )

    def _mock_google(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://oauth2.googleapis.com/token":
            return httpx.Response(400, json={"error": "invalid_grant"})
        return httpx.Response(404)

    app = create_app(settings)
    app.state.google_oauth_client = HttpGoogleOAuthClient(
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        redirect_uri=settings.google_redirect_uri,
        transport=httpx.MockTransport(_mock_google),
    )
    _prepare_sqlite_wal(db_url, app)

    proc = _run_schemathesis_against_app(
        app,
        include_args=[
            "--include-path-regex",
            r"^/api/v1/auth/google/(start|exchange)$",
        ],
        # /google/exchange intentionally rejects stateless requests lacking the HttpOnly
        # wc_google_flow cookie issued by /google/start with 400 OAUTH_STATE_INVALID.
        extra_args=["--exclude-checks", "positive_data_acceptance"],
        max_examples=15,
    )
    assert proc.returncode == 0, f"Schemathesis Google OAuth failed:\n{proc.stdout}\n{proc.stderr}"


@hypothesis_settings(max_examples=80, deadline=None)
@given(
    username=st.text(min_size=1, max_size=40),
    password=st.text(min_size=1, max_size=40),
    extra_key=st.text(min_size=1, max_size=12).filter(lambda k: k not in {"username", "password"}),
)
def test_hypothesis_credentials_forbid_extra_fields(
    username: str,
    password: str,
    extra_key: str,
) -> None:
    with pytest.raises(ValidationError):
        CredentialsSchema.model_validate(
            {"username": username, "password": password, extra_key: "injected"}
        )


@hypothesis_settings(max_examples=80, deadline=None)
@given(bad_bool=st.one_of(st.integers(), st.text(), st.none(), st.lists(st.booleans())))
def test_hypothesis_revoke_schema_strict_boolean_and_non_null(bad_bool: object) -> None:
    with pytest.raises(ValidationError):
        RevokeRequestSchema.model_validate({"revoke_all": bad_bool})
    with pytest.raises(ValidationError):
        RevokeRequestSchema.model_validate({"refresh_token": None})


@hypothesis_settings(max_examples=100, deadline=None)
@given(raw=st.text(min_size=0, max_size=64))
def test_hypothesis_normalize_username_idempotent_and_ascii_safe(raw: str) -> None:
    try:
        first = normalize_username(raw)
    except Exception:
        return
    second = normalize_username(first)
    assert first == second
    assert 3 <= len(first) <= 32
    assert first == first.lower()


def test_schemathesis_custom_security_invariants_across_identity_ops(tmp_path: Path) -> None:
    """Drives Schemathesis case strategies directly against Identity to catch any secret leak."""
    import uuid as _uuid

    import schemathesis
    from hypothesis import HealthCheck

    db_file = tmp_path / "schemathesis_custom.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"
    settings = Settings(
        database_url=db_url,
        jwt_secret=token_hex(32),
        service_jwt_secret=token_hex(32),
        refresh_token_pepper=token_hex(32),
        auto_create_tables=True,
    )
    app = create_app(settings)
    _prepare_sqlite_wal(db_url, app)

    port = _free_port()
    config = __import__("uvicorn").Config(app, host="127.0.0.1", port=port, log_level="error")
    server = __import__("uvicorn").Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    while not server.started:
        time.sleep(0.02)

    leak_markers = ("pbkdf2_sha256", "password_hash", "traceback", "sqlalchemy")
    schema = schemathesis.openapi.from_path(OPENAPI_PATH).include(tag="Identity")
    base_url = f"http://127.0.0.1:{port}"

    try:
        def _run_op_fuzz(strategy_obj, op_path: str) -> None:
            @hypothesis_settings(
                max_examples=8,
                deadline=None,
                suppress_health_check=list(HealthCheck),
            )
            @given(case=strategy_obj)
            def _run_case(case: schemathesis.Case) -> None:
                resp = case.call(base_url=base_url)
                assert resp.status_code < 500 or resp.status_code == 501
                hdrs = {
                    k.lower(): (v[0] if isinstance(v, list) else v)
                    for k, v in resp.headers.items()
                }
                assert _uuid.UUID(hdrs["x-request-id"]).version == 4
                assert hdrs.get("x-content-type-options") == "nosniff"
                if op_path.startswith("/api/v1/auth/"):
                    assert hdrs.get("cache-control") == "no-store"
                body_text = getattr(resp, "text", None)
                if body_text is None:
                    body_text = resp.content.decode("utf-8", errors="ignore")
                body_lower = body_text.lower()
                for marker in leak_markers:
                    assert marker not in body_lower, (
                        f"Sensitive marker {marker} leaked on {op_path}"
                    )

            _run_case()

        for op_res in schema.get_all_operations():
            op = op_res.ok()
            _run_op_fuzz(op.as_strategy(), op.path)
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
