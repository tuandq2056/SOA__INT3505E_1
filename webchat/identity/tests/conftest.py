"""pytest configuration for identity service tests."""
import pytest


@pytest.fixture(scope="session")
def anyio_backend():
    return "asyncio"
import pytest


@pytest.fixture(scope="session")
def anyio_backend():
    return "asyncio"

