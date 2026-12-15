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
    google_client_id: str = ""
    google_client_secret: str = ""
    google_redirect_uri: str = "http://127.0.0.1:5173/auth/google/callback"
    google_cookie_secure: bool = True
    auto_create_tables: bool = True
    db_pool_size: int = 10
    db_max_overflow: int = 20
    db_pool_recycle: int = 1800
    db_command_timeout: int = 10
    redis_url: str = ""
    outbox_poll_interval_seconds: float = 0.5
    environment: str = "development"
    login_max_attempts: int = 8
    login_window_seconds: int = 60


_WEAK_SECRET_MARKERS = ("dev-webchat", "change-me", "secret")


def validate_production_secrets(settings: Settings) -> None:
    """Fail fast on startup if production is configured with weak or dev JWT secrets."""
    if settings.environment.lower() != "production":
        return
    for name, value in (
        ("JWT_SECRET", settings.jwt_secret),
        ("SERVICE_JWT_SECRET", settings.service_jwt_secret),
    ):
        lowered = value.lower()
        if len(value) < 32 or any(marker in lowered for marker in _WEAK_SECRET_MARKERS):
            raise ValueError(f"{name} must be a strong >=32-char secret in production")
    if settings.jwt_secret == settings.service_jwt_secret:
        raise ValueError("JWT_SECRET and SERVICE_JWT_SECRET must be distinct in production")


def get_settings() -> Settings:
    jwt_secret = os.getenv("JWT_SECRET", "dev-webchat-jwt-secret-change-me-32chars")
    environment = os.getenv("IDENTITY_ENV", os.getenv("ENV", "development")).strip()
    raw_cookie_secure = os.getenv("GOOGLE_COOKIE_SECURE")
    google_cookie_secure = (
        environment.lower() == "production"
        if raw_cookie_secure is None or raw_cookie_secure.strip() == ""
        else raw_cookie_secure.strip().lower() == "true"
    )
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
        google_client_id=os.getenv("GOOGLE_CLIENT_ID", "").strip(),
        google_client_secret=os.getenv("GOOGLE_CLIENT_SECRET", "").strip(),
        environment=environment,
        google_redirect_uri=os.getenv(
            "GOOGLE_REDIRECT_URI",
            "http://127.0.0.1:5173/auth/google/callback",
        ).strip(),
        google_cookie_secure=google_cookie_secure,
        auto_create_tables=os.getenv("AUTO_CREATE_TABLES", "true").lower() == "true",
        db_pool_size=int(os.getenv("DB_POOL_SIZE", "10")),
        db_max_overflow=int(os.getenv("DB_MAX_OVERFLOW", "20")),
        db_pool_recycle=int(os.getenv("DB_POOL_RECYCLE", "1800")),
        db_command_timeout=int(os.getenv("DB_COMMAND_TIMEOUT", "10")),
        redis_url=os.getenv("REDIS_URL", "").strip(),
        outbox_poll_interval_seconds=float(os.getenv("OUTBOX_POLL_INTERVAL_SECONDS", "0.5")),
        login_max_attempts=int(os.getenv("LOGIN_RATE_LIMIT_MAX", "8")),
        login_window_seconds=int(os.getenv("LOGIN_RATE_LIMIT_WINDOW_SECONDS", "60")),
    )
