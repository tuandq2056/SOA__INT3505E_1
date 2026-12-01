import os
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Settings:
    database_url: str
    jwt_secret: str
    service_jwt_secret: str
    identity_base_url: str
    jwt_issuer: str = "webchat-identity"
    auto_create_tables: bool = True


def get_settings() -> Settings:
    return Settings(
        database_url=os.getenv(
            "DATABASE_URL",
            "sqlite+aiosqlite:///./social.db",
        ),
        jwt_secret=os.getenv("JWT_SECRET", "dev-webchat-jwt-secret-change-me-32chars"),
        service_jwt_secret=os.getenv(
            "SERVICE_JWT_SECRET",
            "dev-webchat-service-jwt-secret-change-me",
        ),
        identity_base_url=os.getenv("IDENTITY_BASE_URL", "http://identity:8001"),
        jwt_issuer=os.getenv("JWT_ISSUER", "webchat-identity"),
        auto_create_tables=os.getenv("AUTO_CREATE_TABLES", "true").lower() == "true",
    )
