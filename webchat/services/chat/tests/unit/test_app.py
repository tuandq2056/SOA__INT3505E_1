from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

from fastapi.testclient import TestClient

from app.main import create_app


def test_readiness_uses_store_from_factory_instance():
    for _ in range(2):
        app = create_app()
        pool = AsyncMock()
        app.state.store = SimpleNamespace(pool=pool)
        assert TestClient(app).get("/health/ready").json() == {"status": "ready"}
        pool.fetchval.assert_awaited_once()


def test_unhandled_http_error_returns_traceable_json(caplog):
    app = create_app()
    app.state.store = SimpleNamespace(pool=AsyncMock())
    app.state.store.pool.fetchval.side_effect = RuntimeError("internal details")
    response = TestClient(app, raise_server_exceptions=False).get("/health/ready")
    assert response.status_code == 500
    body = response.json()
    assert body["error"] == {"code": "INTERNAL_ERROR", "message": "Internal server error."}
    assert str(UUID(body["request_id"])) in caplog.text
