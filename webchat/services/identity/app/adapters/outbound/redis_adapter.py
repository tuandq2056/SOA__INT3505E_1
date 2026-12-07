"""Outbound Redis & in-memory adapters for event broker, JWT revocation, and login throttling."""

from __future__ import annotations

import logging
import time

_redis_sec_logger = logging.getLogger("identity.security_store")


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

        self._client = aioredis.from_url(
            redis_url,
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=2.0,
            health_check_interval=10,
        )

    async def publish(self, channel: str, message: str) -> None:
        await self._client.publish(channel, message)

    async def close(self) -> None:
        await self._client.aclose()


class InMemorySessionRevocationStore:
    """Process-local JWT revocation store used in tests or as Redis fallback."""

    def __init__(self) -> None:
        self._jti_exp: dict[str, float] = {}
        self._user_cutoff_ms: dict[str, tuple[int, float]] = {}

    def _prune(self, now: float) -> None:
        expired_jtis = [k for k, exp in self._jti_exp.items() if exp <= now]
        for k in expired_jtis:
            del self._jti_exp[k]
        expired_users = [k for k, (_, exp) in self._user_cutoff_ms.items() if exp <= now]
        for k in expired_users:
            del self._user_cutoff_ms[k]

    async def revoke_jti(self, jti: str, ttl_seconds: int) -> None:
        now = time.monotonic()
        self._prune(now)
        self._jti_exp[jti] = now + max(1, ttl_seconds)

    async def revoke_user_before(self, user_id: str, cutoff_ms: int, ttl_seconds: int) -> None:
        now = time.monotonic()
        self._prune(now)
        prev = self._user_cutoff_ms.get(user_id)
        effective_cutoff = max(cutoff_ms, prev[0]) if prev else cutoff_ms
        self._user_cutoff_ms[user_id] = (effective_cutoff, now + max(1, ttl_seconds))

    async def is_revoked(self, *, user_id: str, jti: str | None, iat_ms: int | None) -> bool:
        now = time.monotonic()
        self._prune(now)
        if jti and jti in self._jti_exp:
            return True
        cutoff_entry = self._user_cutoff_ms.get(user_id)
        if cutoff_entry is not None:
            cutoff_ms, _ = cutoff_entry
            if iat_ms is None or iat_ms <= cutoff_ms:
                return True
        return False


class RedisSessionRevocationStore:
    """Distributed Redis JWT revocation store backed by process-local fallback on outages."""

    def __init__(self, redis_url: str) -> None:
        import redis.asyncio as aioredis

        self._client = aioredis.from_url(
            redis_url,
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=2.0,
            health_check_interval=10,
        )
        self._fallback = InMemorySessionRevocationStore()

    async def revoke_jti(self, jti: str, ttl_seconds: int) -> None:
        ttl = max(1, ttl_seconds)
        await self._fallback.revoke_jti(jti, ttl)
        try:
            await self._client.setex(f"identity:revoked_jti:{jti}", ttl, "1")
        except Exception as exc:
            _redis_sec_logger.warning("Redis revoke_jti failed (using local fallback): %s", exc)

    async def revoke_user_before(self, user_id: str, cutoff_ms: int, ttl_seconds: int) -> None:
        ttl = max(1, ttl_seconds)
        await self._fallback.revoke_user_before(user_id, cutoff_ms, ttl)
        try:
            await self._client.setex(
                f"identity:revoked_before_ms:{user_id}", ttl, str(cutoff_ms)
            )
        except Exception as exc:
            _redis_sec_logger.warning(
                "Redis revoke_user_before failed (using local fallback): %s", exc
            )

    async def is_revoked(self, *, user_id: str, jti: str | None, iat_ms: int | None) -> bool:
        if await self._fallback.is_revoked(user_id=user_id, jti=jti, iat_ms=iat_ms):
            return True
        try:
            if jti and await self._client.exists(f"identity:revoked_jti:{jti}"):
                return True
            raw_cutoff = await self._client.get(f"identity:revoked_before_ms:{user_id}")
            if raw_cutoff is not None:
                cutoff_ms = int(raw_cutoff)
                if iat_ms is None or iat_ms <= cutoff_ms:
                    return True
        except Exception as exc:
            _redis_sec_logger.warning("Redis is_revoked check skipped: %s", exc)
        return False

    async def close(self) -> None:
        await self._client.aclose()


class InMemoryLoginRateLimiter:
    """Process-local sliding-window failed login limiter."""

    def __init__(self) -> None:
        # key -> (failure_count, blocked_until_monotonic, window_reset_monotonic)
        self._entries: dict[str, tuple[int, float, float]] = {}

    async def check_allowed(self, key: str) -> int | None:
        now = time.monotonic()
        entry = self._entries.get(key)
        if entry is None:
            return None
        count, blocked_until, window_reset = entry
        if blocked_until > now:
            return max(1, int(blocked_until - now))
        if window_reset <= now:
            del self._entries[key]
        return None

    async def record_failure(self, key: str, max_attempts: int, window_seconds: int) -> None:
        now = time.monotonic()
        entry = self._entries.get(key)
        if entry is None or entry[2] <= now:
            count = 1
            window_reset = now + max(1, window_seconds)
            blocked_until = 0.0
        else:
            count = entry[0] + 1
            blocked_until = entry[1]
            window_reset = entry[2]
        if count >= max_attempts:
            blocked_until = now + max(1, window_seconds)
        self._entries[key] = (count, blocked_until, window_reset)

    async def reset(self, key: str) -> None:
        self._entries.pop(key, None)


class RedisLoginRateLimiter:
    """Distributed Redis failed login limiter with local fallback."""

    def __init__(self, redis_url: str) -> None:
        import redis.asyncio as aioredis

        self._client = aioredis.from_url(
            redis_url,
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=2.0,
            health_check_interval=10,
        )
        self._fallback = InMemoryLoginRateLimiter()

    async def check_allowed(self, key: str) -> int | None:
        local_retry = await self._fallback.check_allowed(key)
        if local_retry is not None:
            return local_retry
        try:
            ttl = await self._client.ttl(f"identity:login_block:{key}")
            if isinstance(ttl, int) and ttl > 0:
                return ttl
        except Exception as exc:
            _redis_sec_logger.warning("Redis rate-limit check failed: %s", exc)
        return None

    async def record_failure(self, key: str, max_attempts: int, window_seconds: int) -> None:
        window = max(1, window_seconds)
        await self._fallback.record_failure(key, max_attempts, window)
        try:
            fail_key = f"identity:login_fail:{key}"
            count = await self._client.incr(fail_key)
            if count == 1:
                await self._client.expire(fail_key, window)
            if count >= max_attempts:
                await self._client.setex(f"identity:login_block:{key}", window, "1")
        except Exception as exc:
            _redis_sec_logger.warning("Redis record_failure failed: %s", exc)

    async def reset(self, key: str) -> None:
        await self._fallback.reset(key)
        try:
            await self._client.delete(
                f"identity:login_fail:{key}",
                f"identity:login_block:{key}",
            )
        except Exception as exc:
            _redis_sec_logger.warning("Redis rate-limit reset failed: %s", exc)

    async def close(self) -> None:
        await self._client.aclose()
