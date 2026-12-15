import os
from dataclasses import dataclass, field

_WEAK_SECRET_MARKERS = ("dev-webchat", "change-me", "secret")


@dataclass(frozen=True, slots=True)
class Settings:
    database_url: str
    jwt_secret: str = field(repr=False)
    service_jwt_secret: str = field(repr=False)
    refresh_token_pepper: str = field(repr=False)
    jwt_issuer: str = "webchat-identity"
    token_ttl_seconds: int = 3600
    refresh_token_ttl_seconds: int = 604_800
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
    environment: str = "production"
    login_max_attempts: int = 8
    login_window_seconds: int = 60

    def __post_init__(self) -> None:
        if self.environment not in {"production", "development", "test"}:
            raise ValueError("IDENTITY_ENV must be production, development or test")
        keys = {
            "JWT_SECRET": self.jwt_secret,
            "SERVICE_JWT_SECRET": self.service_jwt_secret,
            "REFRESH_TOKEN_PEPPER": self.refresh_token_pepper,
        }
        for name, value in keys.items():
            if not value.strip():
                raise ValueError(f"{name} is required")
            if (
                value != value.strip()
                or len(value) < 32
                or len(set(value)) == 1
                or any(marker in value.lower() for marker in _WEAK_SECRET_MARKERS)
            ):
                raise ValueError(f"{name} must be a strong random key of at least 32 characters")
        if len(set(keys.values())) != len(keys):
            raise ValueError("JWT_SECRET, SERVICE_JWT_SECRET and REFRESH_TOKEN_PEPPER must differ")


def get_settings() -> Settings:
    environment = os.getenv(
        "IDENTITY_ENV", os.getenv("ENVIRONMENT", os.getenv("ENV", "production"))
    ).strip().lower()
    raw_cookie_secure = os.getenv("GOOGLE_COOKIE_SECURE")
    google_cookie_secure = (
        environment == "production"
        if raw_cookie_secure is None or raw_cookie_secure.strip() == ""
        else raw_cookie_secure.strip().lower() == "true"
    )
    return Settings(
        database_url=os.getenv(
            "DATABASE_URL",
            "sqlite+aiosqlite:///./identity.db",
        ),
        jwt_secret=os.getenv("JWT_SECRET", ""),
        service_jwt_secret=os.getenv("SERVICE_JWT_SECRET", ""),
        refresh_token_pepper=os.getenv("REFRESH_TOKEN_PEPPER", ""),
        jwt_issuer=os.getenv("JWT_ISSUER", "webchat-identity"),
        token_ttl_seconds=int(os.getenv("TOKEN_TTL_SECONDS", "3600")),
        refresh_token_ttl_seconds=int(os.getenv("REFRESH_TOKEN_TTL_SECONDS", "604800")),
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
