import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage, isAbortError } from '../lib/api';
import type { GroupConversation, PublicUser } from '../lib/api';
import { Icon } from './Icon';

const MAX_GROUP_MEMBERS = 50;

export interface AddGroupMembersDialogProps {
  accessToken: string;
  conversation: GroupConversation;
  currentUser: PublicUser;
  onClose: () => void;
  onAdded: (group: GroupConversation) => void;
}

function FriendAvatar({ name }: { name: string }) {
  const hue = [...name].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % 6;
  return (
    <span className={`avatar avatar-color-${hue}`} aria-hidden="true">
      {[...name][0]?.toLocaleUpperCase('vi') ?? '?'}
    </span>
  );
}

export function AddGroupMembersDialog({
  accessToken,
  conversation,
  currentUser,
  onClose,
  onAdded,
}: AddGroupMembersDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const loadControllerRef = useRef<AbortController | null>(null);
  const submitControllerRef = useRef<AbortController | null>(null);

  const [friends, setFriends] = useState<PublicUser[]>([]);
  const [existingMemberIds, setExistingMemberIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [filter, setFilter] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectionError, setSelectionError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const loadCandidates = useCallback(async () => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    setLoading(true);
    setLoadError('');

    try {
      const collectFriends = async () => {
        const items: PublicUser[] = [];
        let cursor: string | undefined;
        for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
          const page = await api.listFriends(accessToken, {
            cursor,
            limit: 100,
            signal: controller.signal,
          });
          items.push(...page.items);
          if (!page.next_cursor || page.next_cursor === cursor) break;
          cursor = page.next_cursor;
        }
        return items;
      };

      const collectMembers = async () => {
        const ids = new Set<string>();
        let cursor: string | undefined;
        for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
          const page = await api.listConversationMembers(accessToken, conversation.id, {
            cursor,
            limit: 100,
            signal: controller.signal,
          });
          for (const member of page.items) ids.add(member.id);
          if (!page.next_cursor || page.next_cursor === cursor) break;
          cursor = page.next_cursor;
        }
        return ids;
      };

      const [friendItems, memberIds] = await Promise.all([collectFriends(), collectMembers()]);
      if (controller.signal.aborted) return;

      const uniqueFriends = [
        ...new Map(
          friendItems
            .filter(person => person.id !== currentUser.id)
            .map(person => [person.id, person]),
        ).values(),
      ];
      setFriends(uniqueFriends);
      setExistingMemberIds(memberIds);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        setLoadError(errorMessage(cause));
      }
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }
  }, [accessToken, conversation.id, currentUser.id]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }
    return () => {
      if (dialog?.open) {
        if (typeof dialog.close === 'function') {
          dialog.close();
        } else {
          dialog.removeAttribute('open');
        }
      }
    };
  }, []);

  useEffect(() => {
    void loadCandidates();
    return () => {
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      submitControllerRef.current?.abort();
      submitControllerRef.current = null;
    };
  }, [loadCandidates]);

  const currentCount = Math.max(conversation.member_count, existingMemberIds.size);
  const remainingSlots = Math.max(0, MAX_GROUP_MEMBERS - currentCount);

  function toggleMember(friendId: string) {
    if (existingMemberIds.has(friendId)) return;
    setSelectionError('');
    setSubmitError('');
    setSelectedIds(previous => {
      if (previous.includes(friendId)) {
        return previous.filter(id => id !== friendId);
      }
      if (previous.length >= remainingSlots) {
        setSelectionError(`Nhóm tối đa ${MAX_GROUP_MEMBERS} thành viên.`);
        return previous;
      }
      return [...previous, friendId];
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSelectionError('');
    setSubmitError('');

    if (selectedIds.length === 0) {
      setSelectionError('Hãy chọn ít nhất 1 bạn bè để thêm vào nhóm.');
      return;
    }

    submitControllerRef.current?.abort();
    const controller = new AbortController();
    submitControllerRef.current = controller;
    setSubmitting(true);

    try {
      const updated = await api.addGroupMembers(
        accessToken,
        conversation.id,
        selectedIds,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      onAdded(updated);
      onClose();
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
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

  const normalizedFilter = filter.trim().toLowerCase();
  const visibleFriends = normalizedFilter
    ? friends.filter(friend => friend.username.toLowerCase().includes(normalizedFilter))
    : friends;
  const availableCount = friends.filter(friend => !existingMemberIds.has(friend.id)).length;

  return (
    <dialog
      ref={dialogRef}
      className="group-create-dialog add-group-members-dialog"
      aria-labelledby="add-group-members-heading"
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form className="group-create-form" onSubmit={event => void handleSubmit(event)} noValidate>
        <div className="group-create-header">
          <div>
            <h2 id="add-group-members-heading">Thêm bạn vào nhóm</h2>
            <p className="group-create-subtitle">
              {conversation.name} · Còn có thể thêm tối đa {remainingSlots} thành viên
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Đóng hộp thoại thêm thành viên"
            onClick={onClose}
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="group-create-field">
          <div className="group-create-label-row">
            <label htmlFor="add-member-filter">Chọn bạn bè để thêm</label>
            <span className="group-create-selection-badge">Đã chọn {selectedIds.length}</span>
          </div>
          <input
            id="add-member-filter"
            type="search"
            className="group-friend-filter"
            placeholder="Tìm theo username bạn bè…"
            value={filter}
            onChange={event => setFilter(event.target.value)}
            disabled={loading || submitting}
          />
        </div>

        {loadError && (
          <div className="notice error-notice" role="alert">
            <Icon name="alert" size={18} />
            <div>
              <span>{loadError}</span>
              <button
                type="button"
                className="text-button"
                onClick={() => void loadCandidates()}
              >
                Thử lại
              </button>
            </div>
          </div>
        )}

        <div className="group-friend-list" aria-busy={loading}>
          {loading ? (
            <div className="group-members-status" role="status">
              <span className="spinner" aria-hidden="true" />
              <span>Đang tải danh sách bạn bè…</span>
            </div>
          ) : friends.length === 0 ? (
            <p className="group-friends-empty">Bạn chưa có bạn bè nào để thêm vào nhóm.</p>
          ) : availableCount === 0 && !normalizedFilter ? (
            <p className="group-friends-empty">Tất cả bạn bè của bạn đã có mặt trong nhóm này.</p>
          ) : visibleFriends.length === 0 ? (
            <p className="group-friends-empty">Không tìm thấy bạn bè phù hợp.</p>
          ) : (
            visibleFriends.map(friend => {
              const alreadyInGroup = existingMemberIds.has(friend.id);
              const checked = alreadyInGroup || selectedIds.includes(friend.id);
              return (
                <label
                  key={friend.id}
                  className={`group-friend-option ${alreadyInGroup ? 'is-existing-member' : ''}`}
                  data-testid="add-group-friend-option"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={alreadyInGroup || submitting}
                    onChange={() => toggleMember(friend.id)}
                  />
                  <FriendAvatar name={friend.username} />
                  <span className="group-friend-names">
                    <strong>{friend.username}</strong>
                    <span>
                      {alreadyInGroup ? `@${friend.username} · Đã trong nhóm` : `@${friend.username}`}
                    </span>
                  </span>
                </label>
              );
            })
          )}
        </div>

        {selectionError && (
          <p className="field-error" role="alert">
            {selectionError}
          </p>
        )}
        {submitError && (
          <p className="field-error" role="alert">
            {submitError}
          </p>
        )}

        <div className="group-create-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={onClose}
            disabled={submitting}
          >
            Hủy
          </button>
          <button
            type="submit"
            className="primary-button"
            data-testid="submit-add-group-members"
            disabled={loading || submitting || selectedIds.length === 0 || remainingSlots === 0}
          >
            {submitting ? 'Đang thêm…' : 'Thêm vào nhóm'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
