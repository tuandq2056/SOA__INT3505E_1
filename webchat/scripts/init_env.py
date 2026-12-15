"""Initialize local Compose secrets without printing or rotating existing keys."""

import re
from pathlib import Path
from secrets import token_hex

KEYS = ("JWT_SECRET", "SERVICE_JWT_SECRET", "REFRESH_TOKEN_PEPPER")


def initialize(directory: Path) -> None:
    path = directory / ".env"
    source = path if path.exists() else directory / ".env.example"
    original = source.read_text(encoding="utf-8-sig")
    content = original
    for key in KEYS:
        assignment = rf"^[ \t]*(?:export[ \t]+)?{key}[ \t]*="
        if not re.search(assignment, content, re.MULTILINE):
            content += f"\n{key}={token_hex(32)}\n"
        else:
            content = re.sub(
                assignment + r"[ \t]*$",
                f"{key}={token_hex(32)}",
                content,
                flags=re.MULTILINE,
            )
    if source == path and content == original:
        print("No missing keys in webchat/.env")
        return
    if source == path and content.startswith(original):
        with path.open("ab") as stream:
            stream.write(content[len(original):].encode())
    else:
        mode = "w" if source == path else "x"
        with path.open(mode, encoding="utf-8") as stream:
            path.chmod(0o600)
            stream.write(content)
    print("Initialized missing keys in webchat/.env")


if __name__ == "__main__":
    initialize(Path(__file__).resolve().parents[1])
