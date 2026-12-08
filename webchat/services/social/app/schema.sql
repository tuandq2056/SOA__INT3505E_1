CREATE SCHEMA IF NOT EXISTS social;

-- Social không quản lý tài khoản; chỉ lưu username để trả PublicUser.
CREATE TABLE IF NOT EXISTS social.users (
    id       uuid PRIMARY KEY,
    username text NOT NULL
);

-- user_low, user_high: hai người của lời mời, id nhỏ đứng trước (sort_pair),
-- để tìm lời mời giữa hai người mà không cần biết ai mời ai.
CREATE TABLE IF NOT EXISTS social.friend_requests (
    id           uuid PRIMARY KEY,
    sender_id    uuid NOT NULL REFERENCES social.users,
    recipient_id uuid NOT NULL REFERENCES social.users,
    user_low     uuid NOT NULL,
    user_high    uuid NOT NULL,
    status       text NOT NULL DEFAULT 'pending',
    created_at   timestamptz NOT NULL DEFAULT now(),
    decided_at   timestamptz,
    CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
    CHECK (sender_id <> recipient_id)
);

-- Mỗi cặp chỉ có một lời mời đang chờ, bất kể ai mời ai (#10).
-- Hai người mời nhau cùng lúc thì database chỉ nhận một lời mời.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_request_per_pair
    ON social.friend_requests (user_low, user_high)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS friend_requests_by_recipient
    ON social.friend_requests (recipient_id, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS friend_requests_by_sender
    ON social.friend_requests (sender_id, status, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS social.friendships (
    user_low   uuid NOT NULL REFERENCES social.users,
    user_high  uuid NOT NULL REFERENCES social.users,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_low, user_high),
    CHECK (user_low < user_high)
);

CREATE INDEX IF NOT EXISTS friendships_by_high ON social.friendships (user_high);

CREATE TABLE IF NOT EXISTS social.conversations (
    id         uuid PRIMARY KEY,
    type       text NOT NULL,
    name       text,
    created_by uuid NOT NULL REFERENCES social.users,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (type IN ('direct', 'group'))
);

-- Mỗi cặp chỉ có một phòng chat riêng, kể cả khi hai người bấm "mở chat" cùng lúc (#12).
CREATE TABLE IF NOT EXISTS social.direct_conversations (
    conversation_id uuid PRIMARY KEY REFERENCES social.conversations,
    user_low        uuid NOT NULL REFERENCES social.users,
    user_high       uuid NOT NULL REFERENCES social.users,
    UNIQUE (user_low, user_high),
    CHECK (user_low < user_high)
);

CREATE TABLE IF NOT EXISTS social.conversation_members (
    conversation_id uuid NOT NULL REFERENCES social.conversations,
    user_id         uuid NOT NULL REFERENCES social.users,
    joined_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, user_id)
);

-- Tìm nhanh các hội thoại của một người (#14); khóa chính chỉ giúp tìm theo conversation_id.
CREATE INDEX IF NOT EXISTS conversation_members_by_user ON social.conversation_members (user_id);

-- Tạo nhóm với cùng Idempotency-Key trong 24 giờ thì trả lại kết quả đã lưu (#13).
CREATE TABLE IF NOT EXISTS social.idempotency_keys (
    user_id      uuid NOT NULL,
    key          uuid NOT NULL,
    request_hash text NOT NULL,
    response     json NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, key)
);
