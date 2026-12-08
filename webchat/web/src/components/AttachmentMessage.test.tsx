import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { AttachmentMessage } from './AttachmentMessage'

describe('AttachmentMessage', () => {
  beforeEach(() => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:preview-url'),
      revokeObjectURL: vi.fn(),
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('hides the audio filename and displays Tin nhắn thoại with audio player', async () => {
    vi.spyOn(api, 'downloadAttachment').mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }))

    render(
      <AttachmentMessage
        accessToken="tok"
        conversationId="conv-1"
        kind="audio"
        attachment={{
          id: 'att-audio-1',
          kind: 'audio',
          file_name: 'tin-nhan-thoai-1796712345.webm',
          media_type: 'audio/webm',
          byte_size: 2048,
          duration_ms: 5000,
        }}
        registerAudioElement={() => () => {}}
      />,
    )

    expect(screen.getByTestId('audio-attachment').textContent).toContain('Tin nhắn thoại')
    expect(screen.queryByText(/tin-nhan-thoai-1796712345\.webm/i)).toBeNull()
    await waitFor(() => {
      expect(screen.getByTestId('audio-player').getAttribute('src')).toBe('blob:preview-url')
    })
  })

  it('previews image file attachments inline while keeping download button', async () => {
    const downloadSpy = vi
      .spyOn(api, 'downloadAttachment')
      .mockResolvedValue(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }))

    render(
      <AttachmentMessage
        accessToken="tok"
        conversationId="conv-1"
        kind="file"
        attachment={{
          id: 'att-img-1',
          kind: 'file',
          file_name: 'anh-minh-hoa.png',
          media_type: 'image/png',
          byte_size: 4096,
        }}
        registerAudioElement={() => () => {}}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('file-image-preview').getAttribute('src')).toBe('blob:preview-url')
    })
    expect(downloadSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('file-attachment').textContent).toContain('anh-minh-hoa.png')
    expect(screen.getByTestId('file-download-button')).toBeTruthy()
  })

  it('previews video file attachments inline and keeps document files lazy', async () => {
    const downloadSpy = vi
      .spyOn(api, 'downloadAttachment')
      .mockResolvedValue(new Blob(['video'], { type: 'video/mp4' }))

    const { rerender } = render(
      <AttachmentMessage
        accessToken="tok"
        conversationId="conv-1"
        kind="file"
        attachment={{
          id: 'att-vid-1',
          kind: 'file',
          file_name: 'demo-soa.mp4',
          media_type: 'video/mp4',
          byte_size: 8192,
        }}
        registerAudioElement={() => () => {}}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('file-video-preview').getAttribute('src')).toBe('blob:preview-url')
    })
    expect(downloadSpy).toHaveBeenCalledTimes(1)

    rerender(
      <AttachmentMessage
        accessToken="tok"
        conversationId="conv-1"
        kind="file"
        attachment={{
          id: 'att-pdf-1',
          kind: 'file',
          file_name: 'bao-cao.pdf',
          media_type: 'application/pdf',
          byte_size: 1024,
        }}
        registerAudioElement={() => () => {}}
      />,
    )

    expect(screen.getByTestId('file-attachment').textContent).toContain('PDF')
    expect(screen.getByTestId('file-attachment').textContent).toContain('bao-cao.pdf')
    expect(downloadSpy).toHaveBeenCalledTimes(1)
  })
})
