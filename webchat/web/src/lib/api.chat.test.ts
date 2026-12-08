import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  api,
  apiBaseUrl,
  ApiError,
  setUnauthorizedHandler,
  type Attachment,
  type MessagePage,
  type MessageSummary,
  type OpenReadState,
  type ReadState,
  type SummaryRange,
  type UnreadSummary,
} from './api'

const conversationId = 'c1000000-0000-4000-8000-000000000001'
const emptyConversationId = 'c1000000-0000-4000-8000-000000000003'
const unread: ReadState = { last_read_seq: 10, latest_seq: 12, unread_text_count: 1 }
const caughtUp: ReadState = { last_read_seq: 12, latest_seq: 12, unread_text_count: 0 }
const summary: UnreadSummary = {
  status: 'ready', summary: 'lam đang chuẩn bị slide và phần giao diện Telegram.',
  source_count: 1, omitted_count: 0, last_read_seq: 10, snapshot_seq: 12,
  source_from_seq: 11, source_to_seq: 11,
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function respondWith(value: unknown, status = 200) {
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(value), { status })))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('chat REST contract', () => {
  it('loads the other-person unread count with a bearer token and cancellation signal', async () => {
    const fetch = respondWith(unread)
    const controller = new AbortController()
    await expect(api.getReadState('opaque-token', conversationId, controller.signal)).resolves.toEqual(unread)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/${conversationId}/read-state`, {
      method: 'GET', body: undefined, signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer opaque-token' },
    })
  })

  it('updates the read marker using only through_seq in a JSON PUT', async () => {
    const fetch = respondWith(caughtUp)
    const controller = new AbortController()
    await expect(api.putReadState('opaque-token', conversationId, 12, controller.signal)).resolves.toEqual(caughtUp)
    expect(fetch).toHaveBeenCalledWith(`${apiBaseUrl}/api/v1/conversations/${conversationId}/read-state`, {
      method: 'PUT', body: JSON.stringify({ through_seq: 12 }), signal: controller.signal,
      headers: {
        Accept: 'application/json', Authorization: 'Bearer opaque-token',
        'Content-Type': 'application/json',
      },
    })
  })

  it('creates a summary with a bodyless POST and preserves its source range without marking read', async () => {
    const fetch = respondWith(summary)
    const controller = new AbortController()
    await expect(api.createUnreadSummary('opaque-token', conversationId, controller.signal)).resolves.toEqual(summary)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${apiBaseUrl}/api/v1/conversations/${conversationId}/unread-summary`, {
      method: 'POST', body: undefined, signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer opaque-token' },
    })
  })

  it('encodes conversation IDs and keeps through_seq zero for an empty conversation', async () => {
    const empty: ReadState = { last_read_seq: 0, latest_seq: 0, unread_text_count: 0 }
    const fetch = respondWith(empty)
    await api.getReadState('token', 'conversation /1')
    await api.putReadState('token', emptyConversationId, 0)
    expect(fetch.mock.calls[0][0]).toBe(`${apiBaseUrl}/api/v1/conversations/conversation%20%2F1/read-state`)
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
    expect(fetch.mock.calls[1][1]).toMatchObject({ body: '{"through_seq":0}' })
    expect(fetch.mock.calls[1][1].headers).not.toHaveProperty('Prefer')
  })

  it('keeps nullable empty-summary fields from the server', async () => {
    const emptySummary: UnreadSummary = {
      status: 'empty', summary: null, source_count: 0, omitted_count: 0,
      last_read_seq: 12, snapshot_seq: 12, source_from_seq: null, source_to_seq: null,
    }
    const fetch = respondWith(emptySummary)
    await expect(api.createUnreadSummary('token', emptyConversationId)).resolves.toEqual(emptySummary)
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('preserves READ_AHEAD and SUMMARY_UNAVAILABLE codes with useful Vietnamese messages', async () => {
    respondWith({ request_id: 'read-request', error: { code: 'READ_AHEAD', message: 'Arbitrary upstream text' } }, 422)
    await expect(api.putReadState('token', conversationId, 13)).rejects.toMatchObject({
      code: 'READ_AHEAD', status: 422, requestId: 'read-request',
      message: 'Mốc đọc vượt quá tin nhắn mới nhất. Vui lòng tải lại cuộc trò chuyện.',
    })
    respondWith({ request_id: 'summary-request', error: { code: 'SUMMARY_UNAVAILABLE', message: 'Arbitrary upstream text' } }, 503)
    await expect(api.createUnreadSummary('token', conversationId)).rejects.toMatchObject({
      code: 'SUMMARY_UNAVAILABLE', status: 503, requestId: 'summary-request',
      message: 'Chưa thể tóm tắt tin chưa đọc. Vui lòng thử lại sau.',
    })
  })

  it('does not turn cancelled summary requests into connection errors', async () => {
    const controller = new AbortController()
    const abort = new DOMException('Cancelled', 'AbortError')
    const fetch = vi.fn().mockRejectedValue(abort)
    vi.stubGlobal('fetch', fetch)
    controller.abort()
    await expect(api.createUnreadSummary('token', conversationId, controller.signal)).rejects.toBe(abort)
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal)
  })

  it('propagates cancellation during read-state response parsing', async () => {
    const abort = new DOMException('Cancelled while reading', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => Promise.reject(abort) }))
    await expect(api.getReadState('token', conversationId)).rejects.toBe(abort)
  })

  it('invalidates the protected session when the read-state endpoint returns an empty 401', async () => {
    const unauthorized = vi.fn()
    const cleanup = setUnauthorizedHandler(unauthorized)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    try {
      await expect(api.getReadState('expired-token', conversationId)).rejects.toMatchObject({ status: 401 })
      expect(unauthorized).toHaveBeenCalledWith('expired-token')
    } finally { cleanup() }
  })

  it('sends no Prefer headers to the backend, regardless of sequence numbers', async () => {
    const fetch = respondWith(caughtUp)
    await api.getReadState('token', conversationId)
    await api.putReadState('token', conversationId, 42)
    await api.createUnreadSummary('token', emptyConversationId)
    expect(fetch.mock.calls).toHaveLength(3)
    for (const [, options] of fetch.mock.calls) expect(options.headers).not.toHaveProperty('Prefer')
    expect(fetch.mock.calls[1][1].body).toBe('{"through_seq":42}')
  })

  it('searches messages with Vietnamese diacritics, pagination params, URL encoding, and signal', async () => {
    const page: MessagePage = {
      items: [
        {
          id: 'm1',
          conversation_id: 'conv /1',
          seq: 42,
          sender: { id: 'u1', username: 'lam' },
          created_at: '2026-12-01T10:00:00Z',
          client_message_id: 'cm1',
          content: { type: 'text', text: 'Gửi tài liệu dự án nhé' },
        },
      ],
      has_more: true,
    }
    const fetch = respondWith(page)
    const controller = new AbortController()
    await expect(
      api.searchMessages('opaque-token', 'conv /1', {
        q: 'tài liệu dự án',
        limit: 20,
        before_seq: 45,
        signal: controller.signal,
      }),
    ).resolves.toEqual(page)

    const [url, options] = fetch.mock.calls[0]
    const parsedUrl = new URL(url)
    expect(parsedUrl.pathname).toBe('/api/v1/conversations/conv%20%2F1/messages/search')
    expect([...parsedUrl.searchParams]).toEqual([
      ['q', 'tài liệu dự án'],
      ['limit', '20'],
      ['before_seq', '45'],
    ])
    expect(options).toEqual({
      method: 'GET',
      body: undefined,
      signal: controller.signal,
      headers: { Accept: 'application/json', Authorization: 'Bearer opaque-token' },
    })
  })

  it('uploads an attachment with FormData containing kind and file and no manual Content-Type', async () => {
    const attachment: Attachment = {
      id: 'att-1',
      kind: 'file',
      file_name: 'bao-cao.pdf',
      media_type: 'application/pdf',
      byte_size: 128,
    }
    const fetch = respondWith(attachment, 201)
    const controller = new AbortController()
    const file = new File(['hello pdf'], 'bao-cao.pdf', { type: 'application/pdf' })

    await expect(
      api.uploadAttachment('opaque-token', 'conv /1', 'file', file, undefined, controller.signal),
    ).resolves.toEqual(attachment)

    const [url, options] = fetch.mock.calls[0]
    expect(url).toBe(`${apiBaseUrl}/api/v1/conversations/conv%20%2F1/attachments`)
    expect(options.method).toBe('POST')
    expect(options.signal).toBe(controller.signal)
    expect(options.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer opaque-token' })
    expect(options.headers['Content-Type']).toBeUndefined()
    expect(options.body).toBeInstanceOf(FormData)

    const form = options.body as FormData
    expect([...form.keys()]).toEqual(['kind', 'file'])
    expect(form.get('kind')).toBe('file')
    const uploaded = form.get('file') as File
    expect(uploaded).toBeInstanceOf(File)
    expect(uploaded.name).toBe('bao-cao.pdf')
  })

  it('resolves default filenames for Blob uploads and honors explicit fileName', async () => {
    const audioAttachment: Attachment = {
      id: 'att-audio',
      kind: 'audio',
      file_name: 'recording.webm',
      media_type: 'audio/webm',
      byte_size: 64,
      duration_ms: 3500,
    }
    const fetch = respondWith(audioAttachment, 201)

    await api.uploadAttachment('token', conversationId, 'audio', new Blob(['audio'], { type: 'audio/webm' }))
    await api.uploadAttachment('token', conversationId, 'file', new Blob(['bin']))
    await api.uploadAttachment('token', conversationId, 'file', new File(['x'], 'orig.txt'), 'custom.txt')

    expect((fetch.mock.calls[0][1].body as FormData).get('file')).toMatchObject({ name: 'recording.webm' })
    expect((fetch.mock.calls[1][1].body as FormData).get('file')).toMatchObject({ name: 'attachment.bin' })
    expect((fetch.mock.calls[2][1].body as FormData).get('file')).toMatchObject({ name: 'custom.txt' })
  })

  it('surfaces 413 UPLOAD_TOO_LARGE and 415 UNSUPPORTED_MEDIA_TYPE on attachment upload', async () => {
    respondWith({ request_id: 'req-413', error: { code: 'UPLOAD_TOO_LARGE', message: 'Too big' } }, 413)
    await expect(
      api.uploadAttachment('token', conversationId, 'file', new Blob(['x'])),
    ).rejects.toMatchObject({
      code: 'UPLOAD_TOO_LARGE',
      status: 413,
      requestId: 'req-413',
      message: 'Tệp tải lên vượt quá dung lượng cho phép.',
    })

    respondWith({ request_id: 'req-415', error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported' } }, 415)
    await expect(
      api.uploadAttachment('token', conversationId, 'audio', new Blob(['x'])),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_MEDIA_TYPE',
      status: 415,
      requestId: 'req-415',
      message: 'Định dạng tệp hoặc bản ghi âm không được hỗ trợ.',
    })
  })

  it('downloads an attachment as a binary Blob with Bearer header and without calling json()', async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const response = new Response(payload, { status: 200, headers: { 'Content-Type': 'image/png' } })
    const jsonSpy = vi.spyOn(response, 'json')
    const fetch = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetch)

    const controller = new AbortController()
    const blob = await api.downloadAttachment('opaque-token', 'conv /1', 'att /1', controller.signal)

    expect(jsonSpy).not.toHaveBeenCalled()
    expect(Object.prototype.toString.call(blob)).toBe('[object Blob]')
    expect(blob.type).toBe('image/png')
    expect(blob.size).toBe(4)
    expect(fetch).toHaveBeenCalledWith(
      `${apiBaseUrl}/api/v1/conversations/conv%20%2F1/attachments/att%20%2F1/content`,
      {
        method: 'GET',
        headers: { Authorization: 'Bearer opaque-token' },
        signal: controller.signal,
      },
    )
  })

  it('triggers onUnauthorized when attachment download returns 401', async () => {
    const unauthorized = vi.fn()
    const cleanup = setUnauthorizedHandler(unauthorized)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    try {
      await expect(api.downloadAttachment('expired-token', conversationId, 'att-1')).rejects.toMatchObject({
        status: 401,
      })
      expect(unauthorized).toHaveBeenCalledWith('expired-token')
    } finally {
      cleanup()
    }
  })

  it('parses 404 ATTACHMENT_NOT_FOUND into ApiError during attachment download', async () => {
    respondWith(
      { request_id: 'req-att-404', error: { code: 'ATTACHMENT_NOT_FOUND', message: 'Not found' } },
      404,
    )
    await expect(api.downloadAttachment('token', conversationId, 'missing-att')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'ATTACHMENT_NOT_FOUND',
      status: 404,
      requestId: 'req-att-404',
      message: 'Không tìm thấy tệp đính kèm hoặc tệp đã hết hạn.',
    })
  })

  it('preserves AbortError during attachment download and converts network failures to NETWORK_ERROR', async () => {
    const abort = new DOMException('Cancelled', 'AbortError')
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort))
    await expect(api.downloadAttachment('token', conversationId, 'att-1', controller.signal)).rejects.toBe(abort)

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ status: 200, ok: true, blob: () => Promise.reject(abort) }),
    )
    await expect(api.downloadAttachment('token', conversationId, 'att-1', controller.signal)).rejects.toBe(abort)

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(api.downloadAttachment('token', conversationId, 'att-1')).rejects.toBeInstanceOf(ApiError)
    await expect(api.downloadAttachment('token', conversationId, 'att-1')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    })
  })

  it('opens conversation read-state with a JSON visit_id POST and captures opened_unread_count', async () => {
    const opened: OpenReadState = {
      last_read_seq: 12,
      latest_seq: 12,
      unread_text_count: 0,
      opened_unread_count: 3,
    }
    const visitId = '11111111-1111-4111-8111-111111111111'
    const fetch = respondWith(opened)
    const controller = new AbortController()

    await expect(
      api.openConversationReadState('opaque-token', 'conv /1', visitId, controller.signal),
    ).resolves.toEqual(opened)

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/api/v1/conversations/conv%20%2F1/read-state/open`,
      {
        method: 'POST',
        body: JSON.stringify({ visit_id: visitId }),
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer opaque-token',
        },
      },
    )
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('creates an unread summary with optional visitId in the JSON body', async () => {
    const visitId = '22222222-2222-4222-8222-222222222222'
    const fetch = respondWith(summary)
    const controller = new AbortController()

    await expect(
      api.createUnreadSummary('opaque-token', conversationId, controller.signal, visitId),
    ).resolves.toEqual(summary)

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/api/v1/conversations/${conversationId}/unread-summary`,
      {
        method: 'POST',
        body: JSON.stringify({ visit_id: visitId }),
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer opaque-token',
        },
      },
    )
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')
  })

  it('creates a conversation time-range AI summary for ready, empty, and 503 SUMMARY_UNAVAILABLE responses', async () => {
    const range: SummaryRange = {
      start_at: '2026-12-08T00:00:00.000Z',
      end_before: '2026-12-08T12:00:00.000Z',
      limit: 50,
    }
    const ready: MessageSummary = {
      status: 'ready',
      summary: 'Nhóm thống nhất lịch nộp báo cáo vào tối thứ Sáu.',
      source_count: 18,
      omitted_count: 4,
    }
    const fetch = respondWith(ready)
    const controller = new AbortController()

    await expect(
      api.createConversationSummary('opaque-token', 'conv /1', range, controller.signal),
    ).resolves.toEqual(ready)

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/api/v1/conversations/conv%20%2F1/summary`,
      {
        method: 'POST',
        body: JSON.stringify(range),
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer opaque-token',
        },
      },
    )
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('Prefer')

    const empty: MessageSummary = {
      status: 'empty',
      summary: null,
      source_count: 0,
      omitted_count: 0,
    }
    respondWith(empty)
    await expect(
      api.createConversationSummary('opaque-token', conversationId, {
        start_at: '2026-12-08T00:00:00.000Z',
        end_before: '2026-12-08T01:00:00.000Z',
      }),
    ).resolves.toEqual(empty)

    respondWith(
      { request_id: 'req-sum-503', error: { code: 'SUMMARY_UNAVAILABLE', message: 'Upstream unavailable' } },
      503,
    )
    await expect(api.createConversationSummary('opaque-token', conversationId, range)).rejects.toMatchObject({
      name: 'ApiError',
      code: 'SUMMARY_UNAVAILABLE',
      status: 503,
      requestId: 'req-sum-503',
      message: 'Chưa thể tóm tắt tin chưa đọc. Vui lòng thử lại sau.',
    })
  })

  it('calls POST /api/v1/tts for synthesized audio and surfaces API errors', async () => {
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33])
    const response = new Response(audioBytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } })
    const fetch = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()

    const blob = await api.synthesizeSpeech('opaque-token', 'Xin chào Hoài My', controller.signal)
    expect(blob.type).toBe('audio/mpeg')
    expect(blob.size).toBe(3)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/api/v1/tts`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer opaque-token',
        },
        body: JSON.stringify({ text: 'Xin chào Hoài My' }),
        signal: controller.signal,
      },
    )

    respondWith({ request_id: 'req-tts-503', error: { code: 'TTS_UNAVAILABLE', message: 'No key' } }, 503)
    await expect(api.synthesizeSpeech('opaque-token', 'Xin chào')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'TTS_UNAVAILABLE',
      status: 503,
    })
  })

  it('fetches peer read receipt sequence from GET /read-state/receipt with Bearer auth', async () => {
    const fetch = respondWith({ peer_last_read_seq: 42 })
    const controller = new AbortController()
    await expect(
      api.getPeerReadReceipt('opaque-token', 'conv /1', controller.signal),
    ).resolves.toEqual({ peer_last_read_seq: 42 })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${apiBaseUrl}/api/v1/conversations/conv%20%2F1/read-state/receipt`,
      {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer opaque-token',
        },
      },
    )
  })
})
