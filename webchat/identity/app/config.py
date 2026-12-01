import os
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Settings:
    database_url: str
    jwt_secret: str
    service_jwt_secret: str
    jwt_issuer: str = "webchat-identity"
    token_ttl_seconds: int = 3600
    google_oauth_enabled: bool = False
    auto_create_tables: bool = True


def get_settings() -> Settings:
    return Settings(
        database_url=os.getenv(
            "DATABASE_URL",
            "sqlite+aiosqlite:///./identity.db",
        ),
        jwt_secret=os.getenv("JWT_SECRET", "dev-webchat-jwt-secret-change-me-32chars"),
        service_jwt_secret=os.getenv(
            "SERVICE_JWT_SECRET",
            "dev-webchat-service-jwt-secret-change-me",
        ),
        jwt_issuer=os.getenv("JWT_ISSUER", "webchat-identity"),
        token_ttl_seconds=int(os.getenv("TOKEN_TTL_SECONDS", "3600")),
        google_oauth_enabled=os.getenv("GOOGLE_OAUTH_ENABLED", "false").lower() == "true",
        auto_create_tables=os.getenv("AUTO_CREATE_TABLES", "true").lower() == "true",
    )
