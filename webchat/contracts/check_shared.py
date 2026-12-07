#!/usr/bin/env python3
"""Verify that schemas shared between openapi.yaml and asyncapi.yaml stay consistent.

Checks:
1. Required shared schemas (PublicUser, TextContent, Attachment, Message, ErrorCode)
   exist in `openapi.yaml`.
2. Every external `./openapi.yaml#/components/schemas/<Name>` reference in `asyncapi.yaml`
   resolves to an existing schema in `openapi.yaml`, and both `Message` and `ErrorCode`
   are referenced.
"""

from __future__ import annotations

import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent
REQUIRED_REST_SCHEMAS = ("PublicUser", "TextContent", "Attachment", "Message", "ErrorCode")
REQUIRED_WS_REFS = ("Message", "ErrorCode")
EXT_PREFIX = "./openapi.yaml#/components/schemas/"


def load_yaml(name: str) -> dict:
    with (ROOT / name).open(encoding="utf-8") as handle:
        return yaml.safe_load(handle)


def collect_external_refs(node: object, found: set[str]) -> None:
    if isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str) and ref.startswith(EXT_PREFIX):
            found.add(ref[len(EXT_PREFIX) :])
        for value in node.values():
            collect_external_refs(value, found)
    elif isinstance(node, list):
        for item in node:
            collect_external_refs(item, found)


def check_object_schemas(node: object, path: str, failures: list[str]) -> None:
    if isinstance(node, dict):
        if node.get("type") == "object" and node.get("additionalProperties") is not False:
            failures.append(f"{path} must set additionalProperties: false")
        for key, value in node.items():
            check_object_schemas(value, f"{path}.{key}", failures)
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            check_object_schemas(item, f"{path}[{idx}]", failures)


def main() -> int:
    openapi = load_yaml("openapi.yaml")
    asyncapi = load_yaml("asyncapi.yaml")

    rest_schemas: dict = openapi.get("components", {}).get("schemas", {})
    ws_refs: set[str] = set()
    collect_external_refs(asyncapi, ws_refs)

    failures: list[str] = []

    for name in REQUIRED_REST_SCHEMAS:
        if name not in rest_schemas:
            failures.append(f"openapi.yaml is missing required shared schema: {name}")

    for name in REQUIRED_WS_REFS:
        if name not in ws_refs:
            failures.append(
                f"asyncapi.yaml does not reference ./openapi.yaml#/components/schemas/{name}"
            )

    for ref_name in sorted(ws_refs):
        if ref_name not in rest_schemas:
            failures.append(f"asyncapi.yaml references missing OpenAPI schema: {ref_name}")

    for name, schema in rest_schemas.items():
        check_object_schemas(schema, f"openapi.yaml#/components/schemas/{name}", failures)

    seen_op_ids: set[str] = set()
    http_methods = {"get", "post", "put", "patch", "delete", "options", "head"}
    for path_key, path_item in openapi.get("paths", {}).items():
        if not isinstance(path_item, dict):
            continue
        for method, operation in path_item.items():
            if method.lower() not in http_methods or not isinstance(operation, dict):
                continue
            op_id = operation.get("operationId")
            if not op_id:
                failures.append(f"openapi.yaml {method.upper()} {path_key} missing operationId")
            elif op_id in seen_op_ids:
                failures.append(f"openapi.yaml duplicate operationId: {op_id}")
            else:
                seen_op_ids.add(op_id)
            if not operation.get("tags"):
                failures.append(f"openapi.yaml {method.upper()} {path_key} missing tags")

    if failures:
        print("Shared contract check failed:", file=sys.stderr)
        for item in failures:
            print(f"- {item}", file=sys.stderr)
        return 1

    print(
        f"Shared contract check passed: OpenAPI defines {', '.join(REQUIRED_REST_SCHEMAS)}; "
        f"all nested object schemas enforce additionalProperties: false; "
        f"{len(seen_op_ids)} unique operations; "
        f"AsyncAPI references {', '.join(sorted(ws_refs))}."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
