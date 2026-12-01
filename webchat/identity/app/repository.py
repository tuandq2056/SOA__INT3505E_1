"""Compatibility module exporting the SQLAlchemy user repository adapter."""

from app.adapters.outbound.postgres_repository import PostgresUserRepository

UserRepository = PostgresUserRepository

__all__ = ["PostgresUserRepository", "UserRepository"]
