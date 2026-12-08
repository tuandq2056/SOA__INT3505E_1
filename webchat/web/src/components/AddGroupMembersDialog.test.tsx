import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import type { GroupConversation, PublicUser } from '../lib/api'
import { AddGroupMembersDialog } from './AddGroupMembersDialog'

const currentUser: PublicUser = { id: 'user-1', username: 'long' }
const existingFriend: PublicUser = { id: 'user-2', username: 'lam' }
const newFriend: PublicUser = { id: 'user-4', username: 'minh' }
const group: GroupConversation = {
  id: 'group-1',
  type: 'group',
  name: 'Nhóm Đồ Án',
  created_by: currentUser,
  member_count: 3,
  created_at: '2026-12-08T00:00:00Z',
}

describe('AddGroupMembersDialog', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('disables existing group members and adds newly selected friends', async () => {
    vi.spyOn(api, 'listFriends').mockResolvedValue({ items: [existingFriend, newFriend], next_cursor: null })
    vi.spyOn(api, 'listConversationMembers').mockResolvedValue({
      items: [currentUser, existingFriend],
      next_cursor: null,
    })
    const updatedGroup: GroupConversation = { ...group, member_count: 4 }
    const addSpy = vi.spyOn(api, 'addGroupMembers').mockResolvedValue(updatedGroup)
    const onAdded = vi.fn()
    const onClose = vi.fn()

    render(
      <AddGroupMembersDialog
        accessToken="tok"
        conversation={group}
        currentUser={currentUser}
        onAdded={onAdded}
        onClose={onClose}
      />,
    )

    await waitFor(() => {
      expect(screen.getAllByTestId('add-group-friend-option')).toHaveLength(2)
    })

    const options = screen.getAllByTestId('add-group-friend-option')
    const existingInput = options[0].querySelector('input[type="checkbox"]') as HTMLInputElement
    const newInput = options[1].querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(existingInput.disabled).toBe(true)
    expect(existingInput.checked).toBe(true)
    expect(newInput.disabled).toBe(false)
    expect(newInput.checked).toBe(false)

    fireEvent.click(newInput)
    fireEvent.click(screen.getByTestId('submit-add-group-members'))

    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith('tok', 'group-1', [newFriend.id], expect.any(AbortSignal))
    })
    expect(onAdded).toHaveBeenCalledWith(updatedGroup)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
