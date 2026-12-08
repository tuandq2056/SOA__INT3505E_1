import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage, isAbortError } from '../lib/api';
import type { GroupConversation, PublicUser } from '../lib/api';
import { Icon } from './Icon';

const MAX_GROUP_NAME_LENGTH = 80;
const MIN_SELECTED_FRIENDS = 2;
const MAX_SELECTED_FRIENDS = 49;

export interface CreateGroupDialogProps {
  accessToken: string;
  currentUser: PublicUser;
  onClose: () => void;
  onCreated: (group: GroupConversation) => void;
}

function FriendAvatar({ name }: { name: string }) {
  const hue = [...name].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % 6;
  return (
    <span className={`avatar avatar-color-${hue}`} aria-hidden="true">
      {[...name][0]?.toLocaleUpperCase('vi') ?? '?'}
    </span>
  );
}

export function CreateGroupDialog({
  accessToken,
  currentUser,
  onClose,
  onCreated,
}: CreateGroupDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const friendsControllerRef = useRef<AbortController | null>(null);
  const submitControllerRef = useRef<AbortController | null>(null);
  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  const [name, setName] = useState('');
  const [nameError, setNameError] = useState('');
  const [friends, setFriends] = useState<PublicUser[]>([]);
  const [friendsCursor, setFriendsCursor] = useState<string | null>(null);
  const [friendsLoading, setFriendsLoading] = useState(true);
  const [pagingFriends, setPagingFriends] = useState(false);
  const [friendsError, setFriendsError] = useState('');
  const [friendFilter, setFriendFilter] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [membersError, setMembersError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const loadFriends = useCallback(async (cursor?: string) => {
    if (cursor !== undefined) {
      if (friendsControllerRef.current) return;
      setPagingFriends(true);
    } else {
      friendsControllerRef.current?.abort();
      setFriendsLoading(true);
    }
    setFriendsError('');

    const controller = new AbortController();
    friendsControllerRef.current = controller;

    try {
      const page = await api.listFriends(accessToken, {
        cursor,
        limit: 30,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      const people = page.items.filter(person => person.id !== currentUser.id);
      if (cursor !== undefined) {
        setFriends(previous => [...new Map([...previous, ...people].map(person => [person.id, person])).values()]);
        setFriendsCursor(page.next_cursor === cursor ? null : page.next_cursor);
      } else {
        setFriends(people);
        setFriendsCursor(page.next_cursor);
      }
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        setFriendsError(errorMessage(cause));
      }
    } finally {
      if (friendsControllerRef.current === controller) {
        friendsControllerRef.current = null;
        if (!controller.signal.aborted) {
          setFriendsLoading(false);
          setPagingFriends(false);
        }
      }
    }
  }, [accessToken, currentUser.id]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal?.();
    }
    nameInputRef.current?.focus();
    return () => {
      if (dialog?.open) {
        dialog.close?.();
      }
    };
  }, []);

  useEffect(() => {
    void loadFriends();
    return () => {
      friendsControllerRef.current?.abort();
      friendsControllerRef.current = null;
    };
  }, [loadFriends]);

  useEffect(() => {
    return () => {
      submitControllerRef.current?.abort();
      submitControllerRef.current = null;
    };
  }, []);

  function toggleFriend(friendId: string) {
    if (submitting) return;
    setSubmitError('');

    if (selectedIds.includes(friendId)) {
      const next = selectedIds.filter(id => id !== friendId);
      setSelectedIds(next);
      if (next.length <= MAX_SELECTED_FRIENDS && membersError === 'Nhóm tối đa 50 thành viên (49 người bạn cùng với bạn).') {
        setMembersError('');
      }
      return;
    }

    if (selectedIds.length >= MAX_SELECTED_FRIENDS) {
      setMembersError('Nhóm tối đa 50 thành viên (49 người bạn cùng với bạn).');
      return;
    }

    const next = [...selectedIds, friendId];
    setSelectedIds(next);
    if (next.length >= MIN_SELECTED_FRIENDS) {
      setMembersError('');
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    const trimmedName = name.trim();
    const nameLength = [...trimmedName].length;
    let hasError = false;

    if (nameLength < 1 || nameLength > MAX_GROUP_NAME_LENGTH) {
      setNameError('Tên nhóm cần có 1–80 ký tự.');
      hasError = true;
    } else {
      setNameError('');
    }

    if (selectedIds.length < MIN_SELECTED_FRIENDS) {
      setMembersError('Hãy chọn ít nhất 2 người bạn để tạo nhóm (tối thiểu 3 thành viên).');
      hasError = true;
    } else if (selectedIds.length > MAX_SELECTED_FRIENDS) {
      setMembersError('Nhóm tối đa 50 thành viên (49 người bạn cùng với bạn).');
      hasError = true;
    } else {
      setMembersError('');
    }

    if (hasError) {
      if (nameLength < 1 || nameLength > MAX_GROUP_NAME_LENGTH) {
        nameInputRef.current?.focus();
      }
      return;
    }

    const payloadSignature = JSON.stringify([trimmedName, [...selectedIds].sort()]);
    let idempotency = idempotencyRef.current;
    if (!idempotency || idempotency.signature !== payloadSignature) {
      idempotency = {
        signature: payloadSignature,
        key: crypto.randomUUID(),
      };
      idempotencyRef.current = idempotency;
    }
    const idempotencyKey = idempotency.key;

    submitControllerRef.current?.abort();
    const controller = new AbortController();
    submitControllerRef.current = controller;
    setSubmitting(true);
    setSubmitError('');

    try {
      const group = await api.createGroupConversation(
        accessToken,
        { name: trimmedName, member_ids: selectedIds },
        idempotencyKey,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      idempotencyRef.current = null;
      onCreated(group);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        // Preserve idempotencyRef.current so retrying the exact same form reuses the same key.
        setSubmitError(errorMessage(cause));
      }
    } finally {
      if (submitControllerRef.current === controller) {
        submitControllerRef.current = null;
        if (!controller.signal.aborted) {
          setSubmitting(false);
        }
      }
    }
  }

  const normalizedFilter = friendFilter.trim().toLocaleLowerCase('vi');
  const filteredFriends = normalizedFilter
    ? friends.filter(friend => friend.username.toLocaleLowerCase('vi').includes(normalizedFilter))
    : friends;
  const maxReached = selectedIds.length >= MAX_SELECTED_FRIENDS;

  return (
    <dialog
      ref={dialogRef}
      className="group-create-dialog"
      aria-labelledby="group-create-heading"
      onCancel={event => {
        if (submitting) event.preventDefault();
        else onClose();
      }}
      onClick={event => {
        if (!submitting && event.target === event.currentTarget) onClose();
      }}
    >
      <div className="group-dialog-header">
        <div>
          <h2 id="group-create-heading">Tạo nhóm trò chuyện</h2>
          <p>Đặt tên nhóm và chọn bạn bè để bắt đầu cuộc trò chuyện chung.</p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Đóng hộp thoại tạo nhóm"
          disabled={submitting}
          onClick={onClose}
        >
          <Icon name="close" size={20} />
        </button>
      </div>

      {submitError && (
        <div className="notice error-notice" role="alert">
          <Icon name="alert" size={19} />
          <span>{submitError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate aria-busy={submitting}>
        <div className="form-field">
          <label htmlFor="group-name">Tên nhóm</label>
          <div className={`input-wrap ${nameError ? 'input-invalid' : ''}`}>
            <input
              ref={nameInputRef}
              id="group-name"
              name="group-name"
              type="text"
              placeholder="Ví dụ: Nhóm Đồ Án SOA"
              value={name}
              disabled={submitting}
              aria-invalid={!!nameError}
              aria-describedby={nameError ? 'group-name-error' : undefined}
              onChange={event => {
                setName(event.target.value);
                if (nameError) setNameError('');
                if (submitError) setSubmitError('');
              }}
            />
          </div>
          {nameError && (
            <p className="field-error" id="group-name-error" role="alert">
              {nameError}
            </p>
          )}
        </div>

        <div className="group-members-field">
          <span className="group-field-label" id="group-members-label">
            Chọn thành viên
          </span>

          <label className="group-friend-filter">
            <Icon name="search" size={18} />
            <input
              type="search"
              aria-label="Tìm bạn để thêm vào nhóm"
              placeholder="Lọc danh sách bạn bè…"
              value={friendFilter}
              disabled={submitting}
              onChange={event => setFriendFilter(event.target.value)}
            />
          </label>

          {friendsError && (
            <div className="notice error-notice" role="alert">
              <Icon name="alert" size={19} />
              <div>
                <span>{friendsError}</span>
                <button
                  type="button"
                  className="text-button"
                  disabled={submitting}
                  onClick={() => {
                    void loadFriends(friends.length > 0 && friendsCursor ? friendsCursor : undefined);
                  }}
                >
                  Thử lại
                </button>
              </div>
            </div>
          )}

          {(friendsLoading || friends.length > 0 || !friendsError) && (
            <div
              className="group-friend-list"
              role="group"
              aria-labelledby="group-members-label"
              aria-busy={friendsLoading}
            >
              {friendsLoading && friends.length === 0 ? (
                <div className="group-friends-status" role="status">
                  <span className="spinner" aria-hidden="true" />
                  Đang tải danh sách bạn bè…
                </div>
              ) : filteredFriends.length > 0 ? (
                filteredFriends.map(friend => {
                  const isSelected = selectedIds.includes(friend.id);
                  const checkboxDisabled = submitting || (!isSelected && maxReached);
                  return (
                    <label
                      key={friend.id}
                      className={`group-friend-item ${isSelected ? 'selected' : ''}`}
                      data-testid="group-friend-option"
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={checkboxDisabled}
                        onChange={() => toggleFriend(friend.id)}
                      />
                      <FriendAvatar name={friend.username} />
                      <span className="group-friend-info">
                        <strong>{friend.username}</strong>{' '}
                        <span>@{friend.username}</span>
                      </span>
                    </label>
                  );
                })
              ) : (
                <div className="group-friends-empty">
                  {friends.length === 0
                    ? 'Bạn chưa có bạn bè nào. Hãy kết bạn trước khi tạo nhóm.'
                    : 'Không tìm thấy bạn bè phù hợp.'}
                </div>
              )}
            </div>
          )}

          {friendsCursor && (
            <button
              type="button"
              className="secondary-button group-load-more"
              disabled={friendsLoading || pagingFriends || submitting}
              onClick={() => {
                void loadFriends(friendsCursor);
              }}
            >
              {pagingFriends ? 'Đang tải…' : 'Xem thêm bạn bè'}
            </button>
          )}

          <div className="group-selection-summary" aria-live="polite">
            Đã chọn {selectedIds.length} người bạn · Tổng {selectedIds.length + 1} thành viên
          </div>

          {membersError ? (
            <p className="field-error" id="group-members-error" role="alert">
              {membersError}
            </p>
          ) : maxReached ? (
            <p className="field-hint" role="status">
              Nhóm tối đa 50 thành viên (49 người bạn cùng với bạn).
            </p>
          ) : null}
        </div>

        <div className="group-dialog-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={submitting}
            onClick={onClose}
          >
            Hủy
          </button>
          <button type="submit" className="primary-button" disabled={submitting}>
            {submitting ? (
              <>
                <span className="spinner" aria-hidden="true" />
                Đang tạo nhóm…
              </>
            ) : (
              'Tạo nhóm'
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}
