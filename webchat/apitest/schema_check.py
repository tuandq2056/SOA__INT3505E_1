#!/usr/bin/env python3
"""Validate live Gateway -> Identity responses against webchat/contracts/openapi.yaml.

Enforces OpenAPI component schemas (`required`, `properties`, `enum`, `format`,
and `additionalProperties: false`), X-Request-ID echo, and hashed refresh/revoke flows
strictly within the Identity microservice boundary.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

import yaml

CONTRACTS_PATH = Path(__file__).resolve().parents[1] / "contracts" / "openapi.yaml"
BASE_URL = os.environ.get("BASE_URL", "http://127.0.0.1:8080").rstrip("/")


def load_schemas() -> dict[str, Any]:
    with CONTRACTS_PATH.open(encoding="utf-8") as fh:
        spec = yaml.safe_load(fh)
    return spec["components"]["schemas"]


def resolve_schema(schema: dict[str, Any], schemas: dict[str, Any]) -> dict[str, Any]:
    while "$ref" in schema:
        ref = schema["$ref"]
        prefix = "#/components/schemas/"
        if not ref.startswith(prefix):
            raise ValueError(f"Unsupported $ref target: {ref}")
        schema = schemas[ref[len(prefix) :]]
    return schema


def check_format(value: str, fmt: str | None, path: str) -> list[str]:
    if fmt == "uuid":
        try:
            uuid.UUID(value)
        except ValueError:
            return [f"{path}: expected UUID, got {value!r}"]
    elif fmt == "date-time":
        try:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return [f"{path}: expected RFC 3339 date-time, got {value!r}"]
    return []


def matches_type(value: Any, expected: str) -> bool:
    if expected == "null":
        return value is None
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected == "string":
        return isinstance(value, str)
    if expected == "array":
        return isinstance(value, list)
    if expected == "object":
        return isinstance(value, dict)
    return True


def validate_value(
    value: Any, schema: dict[str, Any], schemas: dict[str, Any], path: str = "$"
) -> list[str]:
    schema = resolve_schema(schema, schemas)

    if "oneOf" in schema:
        branch_errors: list[list[str]] = []
        matches = 0
        for option in schema["oneOf"]:
            errs = validate_value(value, option, schemas, path)
            if not errs:
                matches += 1
            else:
                branch_errors.append(errs)
        if matches == 1:
            return []
        return [f"{path}: expected exactly 1 oneOf match, got {matches} ({branch_errors[:2]})"]

    if "anyOf" in schema:
        for option in schema["anyOf"]:
            if not validate_value(value, option, schemas, path):
                return []
        return [f"{path}: matched none of anyOf branches"]

    if "allOf" in schema:
        errs: list[str] = []
        for sub in schema["allOf"]:
            errs.extend(validate_value(value, sub, schemas, path))
        return errs

    schema_type = schema.get("type")
    if schema_type is not None:
        allowed = [schema_type] if isinstance(schema_type, str) else list(schema_type)
        if not any(matches_type(value, t) for t in allowed):
            return [f"{path}: expected type {allowed}, got {type(value).__name__} ({value!r})"]

    if value is None:
        return []

    if "enum" in schema and value not in schema["enum"]:
        return [f"{path}: value {value!r} not in enum {schema['enum']}"]

    if isinstance(value, str):
        return check_format(value, schema.get("format"), path)

    errors: list[str] = []
    if isinstance(value, list) and "items" in schema:
        for idx, item in enumerate(value):
            errors.extend(validate_value(item, schema["items"], schemas, f"{path}[{idx}]"))
        return errors

    if isinstance(value, dict):
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in value:
                errors.append(f"{path}: missing required property {req!r}")
        if schema.get("additionalProperties") is False:
            extra = set(value.keys()) - set(props.keys())
            if extra:
                errors.append(f"{path}: unexpected properties {sorted(extra)} (additionalProperties=false)")
        for key, prop_schema in props.items():
            if key in value:
                errors.extend(validate_value(value[key], prop_schema, schemas, f"{path}.{key}"))

    return errors


def request_json(
    method: str,
    path: str,
    *,
    body: dict[str, Any] | None = None,
    token: str | None = None,
    request_id: str | None = None,
) -> tuple[int, dict[str, str], Any]:
    headers: dict[str, str] = {}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if request_id:
        headers["X-Request-ID"] = request_id

    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, hdrs, json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        hdrs = {k.lower(): v for k, v in exc.headers.items()}
        return exc.code, hdrs, json.loads(raw) if raw else None


def assert_schema(
    name: str,
    status: int,
    expected_status: int,
    payload: Any,
    schema_name: str,
    schemas: dict[str, Any],
) -> None:
    if status != expected_status:
        raise AssertionError(f"{name}: expected status {expected_status}, got {status} ({payload})")
    errs = validate_value(payload, {"$ref": f"#/components/schemas/{schema_name}"}, schemas, name)
    if errs:
        raise AssertionError(f"{name} failed schema {schema_name}:\n- " + "\n- ".join(errs))


def main() -> int:
    schemas = load_schemas()
    tag = str(int(time.time() * 1000))[-6:]

    # 1. Identity 401 ErrorResponse + X-Request-ID propagation through Gateway
    rid = str(uuid.uuid4())
    status, hdrs, body = request_json("GET", "/api/v1/users/me", request_id=rid)
    assert_schema("identity-401", status, 401, body, "ErrorResponse", schemas)
    assert hdrs.get("x-request-id") == rid, f"header X-Request-ID={hdrs.get('x-request-id')} != {rid}"
    assert body["request_id"] == rid, f"body request_id={body['request_id']} != {rid}"

    # 2. Identity register, login, lookup, refresh rotation, logout & revoke
    u1 = {"username": f"sch_a_{tag}", "password": "SchemaPass123!"}
    s1, _, p1 = request_json("POST", "/api/v1/auth/register", body=u1)
    assert_schema("register", s1, 201, p1, "PublicUser", schemas)

    sl1, _, tok1 = request_json("POST", "/api/v1/auth/login", body=u1)
    assert_schema("login", sl1, 200, tok1, "TokenResponse", schemas)
    assert tok1.get("refresh_token"), "login should issue refresh_token"

    t1 = tok1["access_token"]
    sme, _, pme = request_json("GET", "/api/v1/users/me", token=t1)
    assert_schema("users-me", sme, 200, pme, "PublicUser", schemas)

    slk, _, plk = request_json("GET", f"/api/v1/users/by-username/{u1['username']}", token=t1)
    assert_schema("lookup-user", slk, 200, plk, "PublicUser", schemas)

    sref, _, tok2 = request_json(
        "POST", "/api/v1/auth/refresh", body={"refresh_token": tok1["refresh_token"]}
    )
    assert_schema("refresh", sref, 200, tok2, "TokenResponse", schemas)
    assert tok2["refresh_token"] != tok1["refresh_token"]

    sreuse, _, reuse_err = request_json(
        "POST", "/api/v1/auth/refresh", body={"refresh_token": tok1["refresh_token"]}
    )
    assert_schema("refresh-reuse", sreuse, 401, reuse_err, "ErrorResponse", schemas)

    # New session + logout + revoke
    _, _, tok3 = request_json("POST", "/api/v1/auth/login", body=u1)
    slo, _, _ = request_json(
        "POST", "/api/v1/auth/logout", body={"refresh_token": tok3["refresh_token"]}
    )
    assert slo == 204, f"logout expected 204, got {slo}"

    _, _, tok4 = request_json("POST", "/api/v1/auth/login", body=u1)
    srev, _, rev = request_json(
        "POST",
        "/api/v1/auth/revoke",
        body={"revoke_all": True},
        token=tok4["access_token"],
    )
    assert_schema("revoke", srev, 200, rev, "RevokeResponse", schemas)
    assert rev["revoked"] >= 1

    print("Strict OpenAPI schema check passed for Gateway -> Identity!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
