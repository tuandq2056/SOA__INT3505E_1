#!/usr/bin/env python3
"""AST linter to enforce Hexagonal Architecture domain purity (ADR 0001).

Business rules live in `app/domain/` and must import only the Python standard library
and themselves — no FastAPI, Pydantic, SQLAlchemy, HTTP clients, or cross-service code.
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

FORBIDDEN_PACKAGES = {
    "fastapi",
    "pydantic",
    "pydantic_settings",
    "sqlalchemy",
    "alembic",
    "httpx",
    "requests",
    "starlette",
    "jwt",
    "uvicorn",
}

DISALLOWED_SERVICE_CROSS_IMPORTS = {
    "identity": {"social", "chat"},
    "social": {"identity", "chat"},
    "chat": {"identity", "social"},
}


def check_file(file_path: Path, service_name: str) -> list[str]:
    violations: list[str] = []
    try:
        source = file_path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(file_path))
    except (SyntaxError, OSError) as exc:
        return [f"{file_path}: Failed to parse AST: {exc}"]

    cross_services = DISALLOWED_SERVICE_CROSS_IMPORTS.get(service_name, set())

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top_pkg = alias.name.split(".")[0]
                if top_pkg in FORBIDDEN_PACKAGES:
                    violations.append(
                        f"{file_path}:{node.lineno}: Domain layer must not import '{top_pkg}'"
                    )
                if top_pkg in cross_services:
                    violations.append(
                        f"{file_path}:{node.lineno}: Cross-service import of '{top_pkg}' is forbidden"
                    )
        elif isinstance(node, ast.ImportFrom) and node.module:
            top_pkg = node.module.split(".")[0]
            if top_pkg in FORBIDDEN_PACKAGES:
                violations.append(
                    f"{file_path}:{node.lineno}: Domain layer must not import from '{top_pkg}'"
                )
            if top_pkg in cross_services:
                violations.append(
                    f"{file_path}:{node.lineno}: Cross-service import from '{top_pkg}' is forbidden"
                )
            if top_pkg == "app":
                parts = node.module.split(".")
                sub_pkg = parts[1] if len(parts) > 1 else ""
                if sub_pkg in {"api", "adapters", "routes", "repository", "db", "models", "schemas"}:
                    violations.append(
                        f"{file_path}:{node.lineno}: Domain layer must not import from outer layer 'app.{sub_pkg}'"
                    )

    return violations


def main() -> int:
    webchat_root = Path(__file__).resolve().parent.parent
    all_violations: list[str] = []
    checked_files = 0

    for service in ("identity", "social", "chat"):
        for base in (webchat_root / service, webchat_root / "services" / service):
            domain_dir = base / "app" / "domain"
            if not domain_dir.exists():
                continue
            for py_file in sorted(domain_dir.glob("*.py")):
                checked_files += 1
                all_violations.extend(check_file(py_file, service))

    print(f"Checked {checked_files} domain files across services for ADR 0001 compliance.")
    if all_violations:
        print("\nDomain architecture violations found:", file=sys.stderr)
        for violation in all_violations:
            print(f"  - {violation}", file=sys.stderr)
        return 1

    print("SUCCESS: All domain layers are strictly framework-free and decoupled.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
