import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../lib/api'
import {
  getTtsPreference,
  LivePlaybackController,
  loadTtsMap,
  saveTtsPreference,
  ttsStorageKey,
  type AudioPlaybackLike,
  type ManualAudioLike,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
} from './ttsQueue'

const conversationA = 'conv-a'
const conversationB = 'conv-b'
const currentUserId = 'user-me'
const peerUserId = 'user-peer'

class FakeUtterance implements SpeechSynthesisUtteranceLike {
  readonly text: string
  lang = ''
  voice: SpeechSynthesisVoiceLike | null = null
  onend: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(text: string) {
    this.text = text
  }
}

class FakeSpeechSynthesis implements SpeechSynthesisLike {
  paused = false
  voices: SpeechSynthesisVoiceLike[]
  spoken: FakeUtterance[] = []
  cancel = vi.fn(() => {
    this.paused = false
  })
  resume = vi.fn(() => {
    this.paused = false
  })

  constructor(voices: SpeechSynthesisVoiceLike[] = []) {
    this.voices = voices
  }

  getVoices(): readonly SpeechSynthesisVoiceLike[] {
    return this.voices
  }

  speak = vi.fn((utterance: SpeechSynthesisUtteranceLike) => {
    this.spoken.push(utterance as FakeUtterance)
  })
}

class FakeAudio implements AudioPlaybackLike, ManualAudioLike {
  readonly src: string
  currentTime = 0
  paused = true
  private readonly listeners = new Map<string, Set<() => void>>()
  playBehavior: () => Promise<void> | void = () => {
    this.paused = false
    return Promise.resolve()
  }

  play = vi.fn(() => this.playBehavior())
  pause = vi.fn(() => {
    this.paused = true
  })

  constructor(src = '') {
    this.src = src
  }

  addEventListener(type: 'ended' | 'error' | 'play', listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: 'ended' | 'error' | 'play', listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: 'ended' | 'error' | 'play'): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener()
    }
  }

  listenerCount(type: 'ended' | 'error' | 'play'): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function textMessage(id: string, text: string, opts: { conversationId?: string; senderId?: string; seq?: number } = {}): Message {
  return {
    id,
    conversation_id: opts.conversationId ?? conversationA,
    seq: opts.seq ?? 1,
    sender: { id: opts.senderId ?? peerUserId, username: opts.senderId === currentUserId ? 'me' : 'peer' },
    created_at: '2026-12-01T10:00:00Z',
    client_message_id: `client-${id}`,
    content: { type: 'text', text },
  }
}

function audioMessage(id: string, attachmentId: string, opts: { conversationId?: string; senderId?: string; seq?: number } = {}): Message {
  return {
    id,
    conversation_id: opts.conversationId ?? conversationA,
    seq: opts.seq ?? 2,
    sender: { id: opts.senderId ?? peerUserId, username: opts.senderId === currentUserId ? 'me' : 'peer' },
    created_at: '2026-12-01T10:00:00Z',
    client_message_id: `client-${id}`,
    content: {
      type: 'audio',
      attachment: {
        id: attachmentId,
        kind: 'audio',
        file_name: `${attachmentId}.webm`,
        media_type: 'audio/webm',
        byte_size: 2048,
        duration_ms: 2000,
      },
    },
  }
}

function fileMessage(id: string, attachmentId: string): Message {
  return {
    id,
    conversation_id: conversationA,
    seq: 3,
    sender: { id: peerUserId, username: 'peer' },
    created_at: '2026-12-01T10:00:00Z',
    client_message_id: `client-${id}`,
    content: {
      type: 'file',
      attachment: {
        id: attachmentId,
        kind: 'file',
        file_name: `${attachmentId}.pdf`,
        media_type: 'application/pdf',
        byte_size: 4096,
      },
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('ttsQueue persistence helpers', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('persists per-conversation TTS toggle per (userId, conversationId) under ttsStorageKey', () => {
    expect(ttsStorageKey).toBe('webchat.tts.v1')
    expect(getTtsPreference(currentUserId, conversationA)).toBe(false)

    saveTtsPreference(currentUserId, conversationA, true)
    expect(getTtsPreference(currentUserId, conversationA)).toBe(true)
    expect(getTtsPreference(currentUserId, conversationB)).toBe(false)
    expect(getTtsPreference('other-user', conversationA)).toBe(false)
    expect(loadTtsMap()).toEqual({ [`${currentUserId}:${conversationA}`]: true })

    saveTtsPreference(currentUserId, conversationB, true)
    saveTtsPreference(currentUserId, conversationA, false)
    expect(getTtsPreference(currentUserId, conversationA)).toBe(false)
    expect(getTtsPreference(currentUserId, conversationB)).toBe(true)
  })

  it('falls back to in-memory storage cleanly when Storage throws or is null', () => {
    const restrictedStorage: Storage = {
      length: 0,
      clear: () => { throw new Error('blocked') },
      getItem: () => { throw new Error('blocked') },
      key: () => null,
      removeItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('quota exceeded') },
    }
    expect(() => saveTtsPreference('u-restricted', 'c-1', true, restrictedStorage)).not.toThrow()
    expect(getTtsPreference('u-restricted', 'c-1', restrictedStorage)).toBe(true)

    const readOnlyStorage: Storage = {
      length: 0,
      clear: () => {},
      getItem: () => null,
      key: () => null,
      removeItem: () => {},
      setItem: () => { throw new Error('read-only') },
    }
    expect(() => saveTtsPreference('u-readonly', 'c-2', true, readOnlyStorage)).not.toThrow()
    expect(getTtsPreference('u-readonly', 'c-2', readOnlyStorage)).toBe(true)

    expect(() => saveTtsPreference('u-null', 'c-3', true, null)).not.toThrow()
    expect(getTtsPreference('u-null', 'c-3', null)).toBe(true)
  })
})

describe('LivePlaybackController', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('speaks incoming text from another user once with vi-VN voice preference and resumes paused synthesis', async () => {
    const enVoice: SpeechSynthesisVoiceLike = { lang: 'en-US' }
    const viGeneric: SpeechSynthesisVoiceLike = { lang: 'vi' }
    const viVnVoice: SpeechSynthesisVoiceLike = { lang: 'vi-VN' }
    const synthesis = new FakeSpeechSynthesis([enVoice, viGeneric, viVnVoice])
    synthesis.paused = true

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio: vi.fn(),
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
    })
    controller.setActiveConversation(conversationA, true)

    const queued = controller.enqueueMessage(textMessage('msg-1', 'Xin chào bạn'))
    expect(queued).toBe(true)
    expect(synthesis.resume).toHaveBeenCalledTimes(1)
    expect(synthesis.speak).toHaveBeenCalledTimes(1)
    expect(synthesis.spoken[0].text).toBe('Xin chào bạn')
    expect(synthesis.spoken[0].lang).toBe('vi-VN')
    expect(synthesis.spoken[0].voice).toBe(viVnVoice)

    synthesis.spoken[0].onend?.()
    await flushMicrotasks()

    // Duplicate message ID is ignored.
    expect(controller.enqueueMessage(textMessage('msg-1', 'Xin chào bạn'))).toBe(false)
    expect(synthesis.speak).toHaveBeenCalledTimes(1)
  })

  it('falls back to vi prefix voice when exact vi-VN is absent and enforces 30s utterance timeout', async () => {
    const enVoice: SpeechSynthesisVoiceLike = { lang: 'en-US' }
    const viGeneric: SpeechSynthesisVoiceLike = { lang: 'vi-POSIX' }
    const synthesis = new FakeSpeechSynthesis([enVoice, viGeneric])

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio: vi.fn(),
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
    })
    controller.setActiveConversation(conversationA, true)

    controller.enqueueMessage(textMessage('msg-1', 'Tin một'))
    controller.enqueueMessage(textMessage('msg-2', 'Tin hai'))
    expect(synthesis.spoken).toHaveLength(1)
    expect(synthesis.spoken[0].voice).toBe(viGeneric)

    // Without onend, advancing 30s safety timeout advances queue to the second message.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(synthesis.spoken).toHaveLength(2)
    expect(synthesis.spoken[1].text).toBe('Tin hai')
    synthesis.spoken[1].onerror?.()
    await flushMicrotasks()
  })

  it('ignores own messages, REST history IDs via markKnownMessages, non-active rooms, file attachments, and disabled TTS', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const downloadAudio = vi.fn()
    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio,
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
    })
    controller.markKnownMessages(['rest-msg-1'])

    // Disabled initially.
    expect(controller.enqueueMessage(textMessage('msg-disabled', 'Không đọc'))).toBe(false)

    controller.setActiveConversation(conversationA, true)
    // Own message ignored.
    expect(controller.enqueueMessage(textMessage('msg-own', 'Tin của mình', { senderId: currentUserId }))).toBe(false)
    // REST preloaded message ignored.
    expect(controller.enqueueMessage(textMessage('rest-msg-1', 'Tin lịch sử'))).toBe(false)
    // Inactive room ignored.
    expect(controller.enqueueMessage(textMessage('msg-other-room', 'Phòng khác', { conversationId: conversationB }))).toBe(false)
    // File attachment ignored.
    expect(controller.enqueueMessage(fileMessage('msg-file', 'att-file-1'))).toBe(false)

    expect(synthesis.speak).not.toHaveBeenCalled()
    expect(downloadAudio).not.toHaveBeenCalled()
  })

  it('plays text TTS and audio attachment sequentially without overlap and revokes Blob URL on completion', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const audioDownload = deferred<Blob>()
    const downloadAudio = vi.fn((_conversationId: string, _attachmentId: string, _signal: AbortSignal) => audioDownload.promise)
    const createdAudios: FakeAudio[] = []
    const createObjectUrl = vi.fn(() => 'blob:audio-1')
    const revokeObjectUrl = vi.fn()

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio,
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
      createAudio: url => {
        const audio = new FakeAudio(url)
        createdAudios.push(audio)
        return audio
      },
      createObjectUrl,
      revokeObjectUrl,
    })
    controller.setActiveConversation(conversationA, true)

    controller.enqueueMessage(textMessage('msg-1', 'Tin đầu tiên'))
    controller.enqueueMessage(audioMessage('msg-2', 'att-audio-1'))
    controller.enqueueMessage(textMessage('msg-3', 'Tin cuối cùng'))

    // Only the first TTS utterance starts; audio download has not started yet.
    expect(synthesis.speak).toHaveBeenCalledTimes(1)
    expect(downloadAudio).not.toHaveBeenCalled()
    expect(createdAudios).toHaveLength(0)

    // Finish first utterance -> audio download begins, third utterance still waits.
    synthesis.spoken[0].onend?.()
    await flushMicrotasks()
    expect(downloadAudio).toHaveBeenCalledTimes(1)
    expect(downloadAudio.mock.calls[0][0]).toBe(conversationA)
    expect(downloadAudio.mock.calls[0][1]).toBe('att-audio-1')
    expect(synthesis.speak).toHaveBeenCalledTimes(1)

    // Resolve audio Blob -> audio plays, third utterance still waits for ended.
    audioDownload.resolve(new Blob(['audio'], { type: 'audio/webm' }))
    await flushMicrotasks()
    expect(createObjectUrl).toHaveBeenCalledTimes(1)
    expect(createdAudios).toHaveLength(1)
    expect(createdAudios[0].play).toHaveBeenCalledTimes(1)
    expect(revokeObjectUrl).not.toHaveBeenCalled()
    expect(synthesis.speak).toHaveBeenCalledTimes(1)

    // Audio ends -> Blob URL revoked and third utterance speaks.
    createdAudios[0].emit('ended')
    await flushMicrotasks()
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith('blob:audio-1')
    expect(createdAudios[0].listenerCount('ended')).toBe(0)
    expect(synthesis.speak).toHaveBeenCalledTimes(2)
    expect(synthesis.spoken[1].text).toBe('Tin cuối cùng')
  })

  it('skips cleanly when speechSynthesis is unavailable or audio.play() rejects and continues queue', async () => {
    const audio = new FakeAudio('blob:audio-reject')
    audio.playBehavior = () => Promise.reject(new Error('Autoplay blocked'))
    const revokeObjectUrl = vi.fn()
    const downloadAudio = vi.fn(async () => new Blob(['audio'], { type: 'audio/webm' }))

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio,
      speechSynthesis: null,
      createAudio: () => audio,
      createObjectUrl: () => 'blob:audio-reject',
      revokeObjectUrl,
    })
    controller.setActiveConversation(conversationA, true)

    controller.enqueueMessage(textMessage('msg-1', 'Skipped text'))
    controller.enqueueMessage(audioMessage('msg-2', 'att-audio-2'))
    await flushMicrotasks()

    expect(downloadAudio).toHaveBeenCalledTimes(1)
    expect(audio.play).toHaveBeenCalledTimes(1)
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith('blob:audio-reject')
  })

  it('stopAll() on conversation switch or toggle-off aborts fetch, cancels speech, resets active audio, revokes URL, and pauses manual audio', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const pendingDownload = deferred<Blob>()
    let capturedSignal: AbortSignal | undefined
    const downloadAudio = vi.fn((_convId: string, _attId: string, signal: AbortSignal) => {
      capturedSignal = signal
      return pendingDownload.promise
    })
    const queuedAudio = new FakeAudio('blob:queued')
    const revokeObjectUrl = vi.fn()

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio,
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
      createAudio: () => queuedAudio,
      createObjectUrl: () => 'blob:queued',
      revokeObjectUrl,
    })

    const manualAudio = new FakeAudio('blob:manual')
    manualAudio.paused = false
    controller.registerManualAudio(manualAudio)

    // Case 1: toggle off while TTS is speaking + items queued -> cancels speech, clears queue, pauses manual audio.
    controller.setActiveConversation(conversationA, true)
    controller.enqueueMessage(textMessage('msg-1', 'Đang đọc'))
    controller.enqueueMessage(textMessage('msg-2', 'Đang chờ'))
    expect(synthesis.speak).toHaveBeenCalledTimes(1)

    manualAudio.pause.mockClear()
    controller.setEnabled(false)
    expect(synthesis.cancel).toHaveBeenCalledTimes(1)
    expect(manualAudio.pause).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    expect(synthesis.speak).toHaveBeenCalledTimes(1)

    // Case 2: switching conversation while audio download is in-flight aborts fetch cleanly.
    controller.setActiveConversation(conversationA, true)
    controller.enqueueMessage(audioMessage('msg-3', 'att-abort'))
    await flushMicrotasks()
    expect(capturedSignal?.aborted).toBe(false)

    controller.setActiveConversation(conversationB, true)
    expect(capturedSignal?.aborted).toBe(true)
    pendingDownload.resolve(new Blob(['late']))
    await flushMicrotasks()
    expect(queuedAudio.play).not.toHaveBeenCalled()

    // Case 3: stopAll() while queued audio is actively playing pauses it, resets currentTime = 0, and revokes URL.
    const readyDownload = vi.fn(async () => new Blob(['audio']))
    const playingController = new LivePlaybackController({
      currentUserId,
      downloadAudio: readyDownload,
      speechSynthesis: synthesis,
      createAudio: () => {
        queuedAudio.currentTime = 4.5
        queuedAudio.paused = false
        return queuedAudio
      },
      createObjectUrl: () => 'blob:queued',
      revokeObjectUrl,
    })
    playingController.setActiveConversation(conversationA, true)
    playingController.enqueueMessage(audioMessage('msg-4', 'att-playing'))
    await flushMicrotasks()
    expect(queuedAudio.play).toHaveBeenCalledTimes(1)

    playingController.stopAll()
    expect(queuedAudio.pause).toHaveBeenCalledTimes(1)
    expect(queuedAudio.currentTime).toBe(0)
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith('blob:queued')
  })

  it('pauses active manual audio when auto-play starts and cancels auto-play + pauses other manual audios on manual play', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio: vi.fn(),
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
    })

    const manual1 = new FakeAudio('manual-1')
    const manual2 = new FakeAudio('manual-2')
    const unregister1 = controller.registerManualAudio(manual1)
    controller.registerManualAudio(manual2)

    controller.setActiveConversation(conversationA, true)
    controller.enqueueMessage(textMessage('msg-1', 'Tin tự động'))
    controller.enqueueMessage(textMessage('msg-2', 'Tin tiếp theo'))
    // Auto-play pauses registered manual audios before speaking.
    expect(manual1.pause).toHaveBeenCalledTimes(1)
    expect(manual2.pause).toHaveBeenCalledTimes(1)

    // Playing manual1 cancels active speechSynthesis, clears auto-play queue, and pauses manual2 (not manual1).
    manual1.emit('play')
    expect(synthesis.cancel).toHaveBeenCalledTimes(1)
    expect(manual2.pause).toHaveBeenCalledTimes(2)
    expect(manual1.pause).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    expect(synthesis.speak).toHaveBeenCalledTimes(1)

    // Unregistering manual1 detaches listener.
    unregister1()
    expect(manual1.listenerCount('play')).toBe(0)
    manual1.emit('play')
    expect(manual2.pause).toHaveBeenCalledTimes(2)
  })

  it('plays synthesized backend audio when synthesizeSpeech succeeds and skips browser speechSynthesis', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const audio = new FakeAudio('azure-tts')
    const revokeObjectUrl = vi.fn()
    const synthesizeSpeech = vi.fn().mockResolvedValue(new Blob(['mp3-bytes'], { type: 'audio/mpeg' }))

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio: vi.fn(),
      synthesizeSpeech,
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
      createAudio: () => audio,
      createObjectUrl: () => 'blob:azure-tts',
      revokeObjectUrl,
    })

    controller.setActiveConversation(conversationA, true)
    controller.enqueueMessage(textMessage('msg-az-1', 'Xin chào từ Azure'))
    await flushMicrotasks()

    expect(synthesizeSpeech).toHaveBeenCalledTimes(1)
    expect(synthesizeSpeech.mock.calls[0][0]).toBe('Xin chào từ Azure')
    expect(synthesis.speak).not.toHaveBeenCalled()
    expect(audio.play).toHaveBeenCalledTimes(1)

    audio.emit('ended')
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith('blob:azure-tts')
  })

  it('falls back to browser speechSynthesis when synthesizeSpeech rejects, but aborts cleanly on stopAll()', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const synthesizeSpeech = vi.fn().mockRejectedValue(new Error('503 TTS_UNAVAILABLE'))

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio: vi.fn(),
      synthesizeSpeech,
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
    })

    controller.setActiveConversation(conversationA, true)
    controller.enqueueMessage(textMessage('msg-az-fallback', 'Đọc dự phòng trình duyệt'))
    await flushMicrotasks()

    expect(synthesis.speak).toHaveBeenCalledTimes(1)
    expect(synthesis.spoken[0].text).toBe('Đọc dự phòng trình duyệt')
    synthesis.spoken[0].onend?.()

    // In-flight synthesis aborted by stopAll() must not fall back to browser speechSynthesis.
    let capturedSignal: AbortSignal | undefined
    const pendingSynthesis = vi.fn((_text: string, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise<Blob>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    })
    const synthesis2 = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const controller2 = new LivePlaybackController({
      currentUserId,
      downloadAudio: vi.fn(),
      synthesizeSpeech: pendingSynthesis,
      speechSynthesis: synthesis2,
      createUtterance: text => new FakeUtterance(text),
    })

    controller2.setActiveConversation(conversationA, true)
    controller2.enqueueMessage(textMessage('msg-az-abort', 'Sắp chuyển phòng'))
    expect(capturedSignal?.aborted).toBe(false)
    controller2.stopAll()
    await flushMicrotasks()
    expect(capturedSignal?.aborted).toBe(true)
    expect(synthesis2.speak).not.toHaveBeenCalled()
  })

  it('replays unread peer messages via enqueueUnreadMessages while skipping own messages', async () => {
    const synthesis = new FakeSpeechSynthesis([{ lang: 'vi-VN' }])
    const audioBlob = new Blob(['voice'], { type: 'audio/webm' })
    const audioEl = new FakeAudio('blob:unread-audio')
    const downloadAudio = vi.fn().mockResolvedValue(audioBlob)

    const controller = new LivePlaybackController({
      currentUserId,
      downloadAudio,
      speechSynthesis: synthesis,
      createUtterance: text => new FakeUtterance(text),
      createAudio: () => audioEl,
      createObjectUrl: () => 'blob:unread-audio',
      revokeObjectUrl: vi.fn(),
    })

    const ownUnread = { ...textMessage('msg-own', 'Tin của bản thân'), sender: { id: currentUserId, username: 'me' } }
    const peerUnread1 = textMessage('msg-u1', 'Tin chưa đọc 1')
    const peerUnreadAudio = audioMessage('msg-u2', 'att-u2')
    const peerUnread2 = textMessage('msg-u3', 'Tin chưa đọc 2')

    controller.markKnownMessages([ownUnread.id, peerUnread1.id, peerUnreadAudio.id, peerUnread2.id])
    controller.setActiveConversation(conversationA, true)

    const queued = controller.enqueueUnreadMessages([ownUnread, peerUnread1, peerUnreadAudio, peerUnread2, peerUnread1])
    expect(queued).toBe(3)
    await flushMicrotasks()

    expect(synthesis.speak).toHaveBeenCalledTimes(1)
    expect(synthesis.spoken[0].text).toBe('Tin chưa đọc 1')
    synthesis.spoken[0].onend?.()
    await flushMicrotasks()

    expect(downloadAudio).toHaveBeenCalledTimes(1)
    expect(audioEl.play).toHaveBeenCalledTimes(1)
    audioEl.emit('ended')
    await flushMicrotasks()

    expect(synthesis.speak).toHaveBeenCalledTimes(2)
    expect(synthesis.spoken[1].text).toBe('Tin chưa đọc 2')
    expect(synthesis.spoken.map(u => u.text)).not.toContain('Tin của bản thân')
  })
})
