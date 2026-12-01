import asyncio
import os
from datetime import timezone

import asyncpg


def to_utc_text(value):
    # Hợp đồng yêu cầu thời gian UTC kết thúc bằng "Z", ví dụ "2026-11-26T02:00:00Z".
    text = value.astimezone(timezone.utc).isoformat()
    return text.replace("+00:00", "Z")


class Postgres:
    """Mọi câu SQL của Social viết trong class này, mỗi use case một hàm."""

    def __init__(self, pool):
        self.pool = pool

    async def save_user(self, db, user):
        # Social không quản lý tài khoản nhưng cần username để trả PublicUser,
        # nên lưu lại trước khi ghi lời mời, bạn bè hay hội thoại có người này.
        await db.execute(
            """
            INSERT INTO social.users (id, username)
            VALUES ($1, $2)
            ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username
            """,
            user.id,
            user.username,
        )


async def migrate():
    """Tạo bảng từ schema.sql; Compose chạy `python -m app.postgres` trước khi bật Social."""
    app_folder = os.path.dirname(__file__)
    schema_path = os.path.join(app_folder, "schema.sql")
    with open(schema_path, encoding="utf-8") as file:
        schema = file.read()

    db = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        await db.execute(schema)
    finally:
        await db.close()


if __name__ == "__main__":
    asyncio.run(migrate())
