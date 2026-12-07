"""Outbound event broker adapters (Redis Pub/Sub + Noop fallback)."""

from __future__ import annotations


class NoopEventBroker:
    """Fallback broker used when REDIS_URL is not configured (e.g. unit tests)."""

    async def publish(self, channel: str, message: str) -> None:
        return None

    async def close(self) -> None:
        return None


class RedisEventBroker:
    """Async Redis Pub/Sub broker adapter using lazy import for offline unit safety."""

    def __init__(self, redis_url: str) -> None:
        import redis.asyncio as aioredis

        self._client = aioredis.from_url(redis_url, decode_responses=True)

    async def publish(self, channel: str, message: str) -> None:
        await self._client.publish(channel, message)

    async def close(self) -> None:
        await self._client.aclose()
