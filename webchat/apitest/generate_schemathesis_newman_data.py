#!/usr/bin/env python3
"""Generate Newman --iteration-data JSON payloads across ALL endpoints in openapi.yaml
using Schemathesis + Hypothesis (both POSITIVE and NEGATIVE generation modes).

Combines Schemathesis's deep OpenAPI/Hypothesis payload fuzzer with Portman/Newman's
chained variable-passing workflow.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any
from urllib.parse import quote

import schemathesis
from hypothesis import HealthCheck, given, settings
from schemathesis.core import NotSet
from schemathesis.generation import GenerationMode

ROOT = Path(__file__).resolve().parents[1]
OPENAPI_PATH = ROOT / "contracts" / "openapi.yaml"
DEFAULT_OUT = Path(__file__).resolve().parent / "generated" / "schemathesis_newman_data.json"


def _sample_cases(op: Any, mode: GenerationMode, count: int) -> list[Any]:
    collected: list[Any] = []
    strategy = op.as_strategy(mode)

    @settings(
        max_examples=count,
        deadline=None,
        database=None,
        suppress_health_check=list(HealthCheck),
    )
    @given(case=strategy)
    def _collect(case: Any) -> None:
        collected.append(case)

    _collect()
    return collected[:count]


def _safe_json_body(body: Any) -> str:
    if isinstance(body, NotSet) or body is None:
        return "{}"
    if isinstance(body, bytes):
        return body.decode("utf-8", errors="replace")
    try:
        text = json.dumps(body, ensure_ascii=False, allow_nan=False)
        text.encode("utf-8")
        return text
    except (TypeError, ValueError, UnicodeEncodeError):
        return json.dumps(str(body), ensure_ascii=True)


def _safe_path_segment(value: Any, fallback: str = "fuzz_user") -> str:
    if isinstance(value, NotSet) or value is None:
        return fallback
    raw = str(value).strip() or fallback
    # Keep URL path syntactically valid for HTTP client while preserving fuzz characters encoded
    encoded = quote(raw, safe="")
    return encoded[:64] if encoded else fallback


def generate_dataset(count: int, seed: int) -> list[dict[str, Any]]:
    _ = seed  # Hypothesis internal entropy; count controls iteration depth
    schema = schemathesis.openapi.from_path(OPENAPI_PATH)

    body_ops = {
        "register": "fuzz_register_body",
        "login": "fuzz_login_body",
        "refreshToken": "fuzz_refresh_body",
        "revokeTokens": "fuzz_revoke_body",
        "googleExchange": "fuzz_google_exchange_body",
        "createFriendRequest": "fuzz_friend_request_body",
        "decideFriendRequest": "fuzz_decide_friend_body",
        "createGroupConversation": "fuzz_group_body",
        "putReadState": "fuzz_put_read_state_body",
    }

    half = max(1, count // 2)
    rem = max(1, count - half)

    sampled_by_op: dict[str, list[Any]] = {}
    all_target_ids = list(body_ops.keys()) + ["getUserByUsername", "listMessages", "searchMessages"]
    for op_id in all_target_ids:
        op = schema.find_operation_by_id(op_id)
        pos = _sample_cases(op, GenerationMode.POSITIVE, half)
        neg = _sample_cases(op, GenerationMode.NEGATIVE, rem)
        combined = []
        for i in range(max(len(pos), len(neg))):
            if i < len(pos):
                combined.append((GenerationMode.POSITIVE.value, pos[i]))
            if i < len(neg):
                combined.append((GenerationMode.NEGATIVE.value, neg[i]))
        sampled_by_op[op_id] = combined[:count]

    rows: list[dict[str, Any]] = []
    for idx in range(count):
        row: dict[str, Any] = {"fuzz_iteration": idx + 1}
        for op_id, field_name in body_ops.items():
            items = sampled_by_op[op_id]
            mode_name, case = items[idx % len(items)]
            row[field_name] = _safe_json_body(case.body)
            row[f"{field_name}_mode"] = mode_name

        # Path / query parameter fuzzing across Identity & Chat
        _, lookup_case = sampled_by_op["getUserByUsername"][idx % len(sampled_by_op["getUserByUsername"])]
        lookup_val = (lookup_case.path_parameters or {}).get("username")
        row["fuzz_lookup_username"] = _safe_path_segment(lookup_val, fallback="long")

        _, msg_case = sampled_by_op["listMessages"][idx % len(sampled_by_op["listMessages"])]
        limit_val = (msg_case.query or {}).get("limit", 10)
        row["fuzz_list_messages_limit"] = quote(str(limit_val), safe="")

        _, search_case = sampled_by_op["searchMessages"][idx % len(sampled_by_op["searchMessages"])]
        q_val = (search_case.query or {}).get("q", "hello")
        row["fuzz_search_query"] = quote(str(q_val)[:48], safe="")

        rows.append(row)

    return rows


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=10, help="Number of Newman iteration rows")
    parser.add_argument("--seed", type=int, default=42, help="Logical run tag")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()

    rows = generate_dataset(count=max(2, args.count), seed=args.seed)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Generated {len(rows)} Schemathesis->Newman fuzz rows at {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
