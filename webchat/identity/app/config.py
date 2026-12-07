import os
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Settings:
    database_url: str
    jwt_secret: str
    service_jwt_secret: str
    jwt_issuer: str = "webchat-identity"
    token_ttl_seconds: int = 3600
    refresh_token_ttl_seconds: int = 604_800
    refresh_token_pepper: str = ""
    google_oauth_enabled: bool = False
    auto_create_tables: bool = True
    db_pool_size: int = 10
    db_max_overflow: int = 20
    db_pool_recycle: int = 1800
    db_command_timeout: int = 10
    redis_url: str = ""
    outbox_poll_interval_seconds: float = 0.5


def get_settings() -> Settings:
    jwt_secret = os.getenv("JWT_SECRET", "dev-webchat-jwt-secret-change-me-32chars")
    return Settings(
        database_url=os.getenv(
            "DATABASE_URL",
            "sqlite+aiosqlite:///./identity.db",
        ),
        jwt_secret=jwt_secret,
        service_jwt_secret=os.getenv(
            "SERVICE_JWT_SECRET",
            "dev-webchat-service-jwt-secret-change-me",
        ),
        jwt_issuer=os.getenv("JWT_ISSUER", "webchat-identity"),
        token_ttl_seconds=int(os.getenv("TOKEN_TTL_SECONDS", "3600")),
        refresh_token_ttl_seconds=int(os.getenv("REFRESH_TOKEN_TTL_SECONDS", "604800")),
        refresh_token_pepper=os.getenv("REFRESH_TOKEN_PEPPER", jwt_secret),
        google_oauth_enabled=os.getenv("GOOGLE_OAUTH_ENABLED", "false").lower() == "true",
        auto_create_tables=os.getenv("AUTO_CREATE_TABLES", "true").lower() == "true",
        db_pool_size=int(os.getenv("DB_POOL_SIZE", "10")),
        db_max_overflow=int(os.getenv("DB_MAX_OVERFLOW", "20")),
        db_pool_recycle=int(os.getenv("DB_POOL_RECYCLE", "1800")),
        db_command_timeout=int(os.getenv("DB_COMMAND_TIMEOUT", "10")),
        redis_url=os.getenv("REDIS_URL", "").strip(),
        outbox_poll_interval_seconds=float(os.getenv("OUTBOX_POLL_INTERVAL_SECONDS", "0.5")),
    )
