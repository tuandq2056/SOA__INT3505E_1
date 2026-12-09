import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicUser, PublicUserV2 } from '../lib/api';
import { ProfileDialog } from './ChatPage';

const user: PublicUser = { id: 'user-1', username: 'long' };
const profile: PublicUserV2 = {
  id: 'user-1',
  username: 'long',
  display_name: 'Hoàng Long',
  auth_provider: 'local',
  created_at: '2026-12-08T00:00:00Z',
};

describe('ProfileDialog', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.open = true;
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('displays read-only account info without a name edit form', () => {
    render(
      <ProfileDialog
        user={user}
        profile={profile}
        onClose={vi.fn()}
        onLogout={vi.fn()}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Hoàng Long' })).toBeTruthy();
    expect(screen.getByText('@long')).toBeTruthy();
    expect(screen.getByText('user-1')).toBeTruthy();
    expect(screen.queryByLabelText('Tên hiển thị')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Lưu' })).toBeNull();
  });
});
