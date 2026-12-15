// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthPage } from './AuthPage'

const loginMock = vi.fn()
const registerMock = vi.fn()
const startGoogleLoginMock = vi.fn()

vi.mock('../auth/AuthProvider', () => ({
  useAuth: () => ({
    user: null,
    profile: null,
    accessToken: null,
    status: 'anonymous',
    sessionMessage: null,
    login: loginMock,
    register: registerMock,
    startGoogleLogin: startGoogleLoginMock,
    updateDisplayName: vi.fn(),
    setProfile: vi.fn(),
    logout: vi.fn(),
    revokeAllSessions: vi.fn(),
  }),
}))

beforeEach(() => {
  window.location.hash = '#/register'
  loginMock.mockReset().mockResolvedValue(undefined)
  registerMock.mockReset().mockResolvedValue(undefined)
  startGoogleLoginMock.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
})

describe('AuthPage registration password validation', () => {
  it.each([
    ['Pass 123!', 'Mật khẩu không được chứa khoảng trắng.'],
    ['pass123!', 'Mật khẩu phải gồm chữ hoa, chữ thường, số và ký tự đặc biệt.'],
    ['PASS123!', 'Mật khẩu phải gồm chữ hoa, chữ thường, số và ký tự đặc biệt.'],
    ['Password!', 'Mật khẩu phải gồm chữ hoa, chữ thường, số và ký tự đặc biệt.'],
    ['Password1', 'Mật khẩu phải gồm chữ hoa, chữ thường, số và ký tự đặc biệt.'],
  ])('rejects %s on register without calling api.register', async (password, expectedError) => {
    render(<AuthPage />)
    fireEvent.change(screen.getByLabelText('Tên đăng nhập'), { target: { value: 'valid_user' } })
    fireEvent.change(screen.getByLabelText('Mật khẩu'), { target: { value: password } })
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu'), { target: { value: password } })
    fireEvent.submit(screen.getByRole('button', { name: 'Tạo tài khoản' }).closest('form')!)

    expect(await screen.findByText(expectedError)).toBeTruthy()
    expect(registerMock).not.toHaveBeenCalled()
  })

  it('allows valid strong password without spaces on register', async () => {
    render(<AuthPage />)
    fireEvent.change(screen.getByLabelText('Tên đăng nhập'), { target: { value: 'valid_user' } })
    fireEvent.change(screen.getByLabelText('Mật khẩu'), { target: { value: 'StrongPass1!' } })
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu'), { target: { value: 'StrongPass1!' } })
    fireEvent.submit(screen.getByRole('button', { name: 'Tạo tài khoản' }).closest('form')!)

    await waitFor(() => expect(registerMock).toHaveBeenCalledWith({
      username: 'valid_user',
      password: 'StrongPass1!',
    }))
  })

  it('does not block legacy passwords on login mode', async () => {
    window.location.hash = '#/login'
    render(<AuthPage />)
    fireEvent.change(screen.getByLabelText('Tên đăng nhập'), { target: { value: 'long' } })
    fireEvent.change(screen.getByLabelText('Mật khẩu'), { target: { value: 'example123' } })
    fireEvent.submit(screen.getByRole('button', { name: 'Đăng nhập' }).closest('form')!)

    await waitFor(() => expect(loginMock).toHaveBeenCalledWith({
      username: 'long',
      password: 'example123',
    }))
  })
})
