import type { Message } from '../lib/api'

export const ttsStorageKey = 'webchat.tts.v1'

const DEFAULT_UTTERANCE_TIMEOUT_MS = 30_000

const storageFallbacks = new WeakMap<Storage, Record<string, boolean>>()
let nullStorageFallback: Record<string, boolean> = {}

function preferenceKey(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`
}

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

function parseTtsMap(raw: string | null): Record<string, boolean> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') {
        result[key] = value
      }
    }
    return result
  } catch {
    return {}
  }
}

export function loadTtsMap(storage?: Storage | null): Record<string, boolean> {
  const target = resolveStorage(storage)
  if (!target) return { ...nullStorageFallback }
  const fallback = storageFallbacks.get(target)
  try {
    const parsed = parseTtsMap(target.getItem(ttsStorageKey))
    return fallback ? { ...parsed, ...fallback } : parsed
  } catch {
    return fallback ? { ...fallback } : { ...nullStorageFallback }
  }
}

export function saveTtsPreference(
  userId: string,
  conversationId: string,
  enabled: boolean,
  storage?: Storage | null,
): void {
  if (!userId || !conversationId) return
  const key = preferenceKey(userId, conversationId)
  const target = resolveStorage(storage)
  const next = { ...loadTtsMap(target), [key]: Boolean(enabled) }
  if (!target) {
    nullStorageFallback = next
    return
  }
  try {
    target.setItem(ttsStorageKey, JSON.stringify(next))
    storageFallbacks.delete(target)
  } catch {
    // Restricted or full storage falls back to per-session memory without throwing.
    storageFallbacks.set(target, next)
    nullStorageFallback = next
  }
}

export function getTtsPreference(
  userId: string,
  conversationId: string,
  storage?: Storage | null,
): boolean {
  if (!userId || !conversationId) return false
  const map = loadTtsMap(storage)
  return map[preferenceKey(userId, conversationId)] === true
}

export interface SpeechSynthesisVoiceLike {
  readonly lang: string
}

export interface SpeechSynthesisUtteranceLike {
  lang: string
  voice: SpeechSynthesisVoiceLike | null
  onend: (() => void) | null
  onerror: (() => void) | null
}

export interface SpeechSynthesisLike {
  readonly paused?: boolean
  speak(utterance: SpeechSynthesisUtteranceLike): void
  cancel(): void
  resume?(): void
  getVoices(): readonly SpeechSynthesisVoiceLike[]
}

export interface AudioPlaybackLike {
  currentTime: number
  play(): Promise<void> | void
  pause(): void
  addEventListener(type: 'ended' | 'error', listener: () => void): void
  removeEventListener(type: 'ended' | 'error', listener: () => void): void
}

export interface ManualAudioLike {
  pause(): void
  addEventListener(type: 'play', listener: () => void): void
  removeEventListener(type: 'play', listener: () => void): void
}

export interface LivePlaybackControllerOptions {
  currentUserId: string
  downloadAudio: (conversationId: string, attachmentId: string, signal: AbortSignal) => Promise<Blob>
  synthesizeSpeech?: (text: string, signal: AbortSignal) => Promise<Blob>
  speechSynthesis?: SpeechSynthesisLike | SpeechSynthesis | null
  createUtterance?: (text: string) => SpeechSynthesisUtteranceLike | SpeechSynthesisUtterance
  createAudio?: (url: string) => AudioPlaybackLike
  createObjectUrl?: (blob: Blob) => string
  revokeObjectUrl?: (url: string) => void
  utteranceTimeoutMs?: number
}

type PlaybackTask =
  | { kind: 'text'; text: string; messageId: string }
  | { kind: 'audio'; conversationId: string; attachmentId: string; messageId: string }

function pickVietnameseVoice(voices: readonly SpeechSynthesisVoiceLike[]): SpeechSynthesisVoiceLike | undefined {
  const normalized = (lang: string) => lang.replace(/_/g, '-').toLowerCase()
  const exact = voices.find(voice => normalized(voice.lang) === 'vi-vn')
  if (exact) return exact
  return voices.find(voice => normalized(voice.lang).startsWith('vi'))
}

/** Coordinates sequential live TTS and audio attachment playback without overlapping sound. */
export class LivePlaybackController {
  private readonly deps: LivePlaybackControllerOptions
  private readonly utteranceTimeoutMs: number
  private currentUserId: string
  private activeConversationId: string | null = null
  private enabled = false
  private readonly processedMessageIds = new Set<string>()
  private readonly queue: PlaybackTask[] = []
  private readonly manualAudios = new Map<ManualAudioLike, () => void>()
  private generation = 0
  private runSeq = 0
  private runningId: number | null = null
  private activeFetchController?: AbortController
  private activeAudio?: AudioPlaybackLike
  private activeAudioUrl?: string
  private cancelCurrentWaiter?: () => void

  constructor(options: LivePlaybackControllerOptions) {
    this.deps = options
    this.currentUserId = options.currentUserId
    this.utteranceTimeoutMs = options.utteranceTimeoutMs ?? DEFAULT_UTTERANCE_TIMEOUT_MS
  }

  setCurrentUserId(userId: string): void {
    this.currentUserId = userId
  }

  setActiveConversation(conversationId: string | null, enabled: boolean): void {
    const previousId = this.activeConversationId
    const changed = previousId !== conversationId
    this.activeConversationId = conversationId
    this.enabled = Boolean(conversationId && enabled)
    if ((previousId !== null && changed) || (previousId !== null && !this.enabled)) {
      this.stopAll()
    }
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(this.activeConversationId && enabled)
    this.enabled = next
    if (!next) {
      this.stopAll()
    }
  }

  markKnownMessages(messageIds: Iterable<string>): void {
    for (const id of messageIds) {
      if (id) this.processedMessageIds.add(id)
    }
  }

  enqueueMessage(message: Message): boolean {
    if (!this.canAutoPlay(message)) return false
    if (this.processedMessageIds.has(message.id)) return false
    const task = this.toPlaybackTask(message)
    if (!task) return false
    this.processedMessageIds.add(message.id)
    this.queue.push(task)
    void this.drain()
    return true
  }

  /**
   * Enqueues unread peer messages in chronological order when auto-read is enabled.
   * Messages authored by the current user are strictly excluded.
   */
  enqueueUnreadMessages(messages: Iterable<Message>): number {
    if (!this.enabled || !this.activeConversationId) return 0
    let queued = 0
    for (const message of messages) {
      if (!this.canAutoPlay(message)) continue
      if (this.queue.some(item => item.messageId === message.id)) continue
      const task = this.toPlaybackTask(message)
      if (!task) continue
      this.processedMessageIds.add(message.id)
      this.queue.push(task)
      queued += 1
    }
    if (queued > 0) {
      void this.drain()
    }
    return queued
  }

  private canAutoPlay(message: Message): boolean {
    return (
      this.enabled &&
      Boolean(this.activeConversationId) &&
      message.conversation_id === this.activeConversationId &&
      message.sender.id !== this.currentUserId
    )
  }

  private toPlaybackTask(message: Message): PlaybackTask | null {
    if (message.content.type === 'text') {
      if (!message.content.text.trim()) return null
      return { kind: 'text', text: message.content.text, messageId: message.id }
    }
    if (message.content.type === 'audio') {
      return {
        kind: 'audio',
        conversationId: message.conversation_id,
        attachmentId: message.content.attachment.id,
        messageId: message.id,
      }
    }
    return null
  }

  registerManualAudio(audio: ManualAudioLike): () => void {
    const existing = this.manualAudios.get(audio)
    if (existing) {
      audio.removeEventListener('play', existing)
    }
    const onPlay = () => {
      this.cancelAutoPlayback()
      for (const other of this.manualAudios.keys()) {
        if (other !== audio) {
          try {
            other.pause()
          } catch {
            // Ignore errors from detached elements.
          }
        }
      }
    }
    this.manualAudios.set(audio, onPlay)
    audio.addEventListener('play', onPlay)
    return () => {
      if (this.manualAudios.get(audio) === onPlay) {
        this.manualAudios.delete(audio)
      }
      audio.removeEventListener('play', onPlay)
    }
  }

  stopAll(): void {
    this.cancelAutoPlayback()
    this.pauseAllManualAudio()
  }

  dispose(): void {
    this.stopAll()
    for (const [audio, listener] of this.manualAudios.entries()) {
      audio.removeEventListener('play', listener)
    }
    this.manualAudios.clear()
    this.processedMessageIds.clear()
  }

  private cancelAutoPlayback(): void {
    this.generation += 1
    this.runningId = null
    this.queue.length = 0

    if (this.activeFetchController) {
      this.activeFetchController.abort()
      this.activeFetchController = undefined
    }

    const synthesis = this.resolveSpeechSynthesis()
    if (synthesis && typeof synthesis.cancel === 'function') {
      try {
        synthesis.cancel()
      } catch {
        // Ignore browser speech synthesis cancellation errors.
      }
    }

    if (this.cancelCurrentWaiter) {
      const cancel = this.cancelCurrentWaiter
      this.cancelCurrentWaiter = undefined
      cancel()
    }

    if (this.activeAudio) {
      try {
        this.activeAudio.pause()
      } catch {
        // Ignore errors from mock/detached elements.
      }
      try {
        this.activeAudio.currentTime = 0
      } catch {
        // Ignore read-only currentTime in partial mocks.
      }
      this.activeAudio = undefined
    }

    if (this.activeAudioUrl) {
      const url = this.activeAudioUrl
      this.activeAudioUrl = undefined
      this.safeRevokeObjectUrl(url)
    }
  }

  private pauseAllManualAudio(): void {
    for (const audio of this.manualAudios.keys()) {
      try {
        audio.pause()
      } catch {
        // Ignore errors from detached elements.
      }
    }
  }

  private async drain(): Promise<void> {
    if (this.runningId !== null || this.queue.length === 0) return
    const myGen = this.generation
    const myRunId = ++this.runSeq
    this.runningId = myRunId
    try {
      while (this.generation === myGen && this.queue.length > 0) {
        const task = this.queue.shift()!
        if (task.kind === 'text') {
          await this.playText(task.text, myGen)
        } else {
          await this.playAudio(task.conversationId, task.attachmentId, myGen)
        }
      }
    } finally {
      if (this.runningId === myRunId) {
        this.runningId = null
      }
    }
  }

  private async playText(text: string, gen: number): Promise<void> {
    this.pauseAllManualAudio()
    if (this.generation !== gen) return

    if (this.deps.synthesizeSpeech) {
      const controller = new AbortController()
      this.activeFetchController = controller
      try {
        const blob = await this.deps.synthesizeSpeech(text, controller.signal)
        if (controller.signal.aborted || this.generation !== gen) return
        if (blob && blob.size > 0) {
          await this.playAudioBlob(blob, gen)
          return
        }
      } catch {
        if (controller.signal.aborted || this.generation !== gen) return
      } finally {
        if (this.activeFetchController === controller) {
          this.activeFetchController = undefined
        }
      }
    }

    await this.playBrowserSpeech(text, gen)
  }

  private async playBrowserSpeech(text: string, gen: number): Promise<void> {
    if (this.generation !== gen) return

    const synthesis = this.resolveSpeechSynthesis()
    const utterance = synthesis ? this.makeUtterance(text) : null
    if (!synthesis || typeof synthesis.speak !== 'function' || !utterance) return

    utterance.lang = 'vi-VN'
    const voices = typeof synthesis.getVoices === 'function' ? synthesis.getVoices() : []
    const voice = pickVietnameseVoice(voices)
    if (voice) {
      utterance.voice = voice
    }

    await new Promise<void>(resolve => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        utterance.onend = null
        utterance.onerror = null
        if (this.cancelCurrentWaiter === finish) {
          this.cancelCurrentWaiter = undefined
        }
        resolve()
      }
      this.cancelCurrentWaiter = finish
      timer = setTimeout(finish, this.utteranceTimeoutMs)
      utterance.onend = finish
      utterance.onerror = finish
      try {
        if (synthesis.paused && typeof synthesis.resume === 'function') {
          synthesis.resume()
        }
        synthesis.speak(utterance)
      } catch {
        finish()
      }
    })
  }

  private async playAudio(conversationId: string, attachmentId: string, gen: number): Promise<void> {
    this.pauseAllManualAudio()
    if (this.generation !== gen) return

    const controller = new AbortController()
    this.activeFetchController = controller
    let blob: Blob
    try {
      blob = await this.deps.downloadAudio(conversationId, attachmentId, controller.signal)
    } catch {
      return
    } finally {
      if (this.activeFetchController === controller) {
        this.activeFetchController = undefined
      }
    }

    if (controller.signal.aborted || this.generation !== gen) return
    await this.playAudioBlob(blob, gen)
  }

  private async playAudioBlob(blob: Blob, gen: number): Promise<void> {
    if (this.generation !== gen) return

    const createObjectUrl = this.deps.createObjectUrl ?? ((value: Blob) => URL.createObjectURL(value))
    const createAudio = this.deps.createAudio ?? ((src: string) => new Audio(src))

    let url: string
    try {
      url = createObjectUrl(blob)
    } catch {
      return
    }

    let audio: AudioPlaybackLike
    try {
      audio = createAudio(url)
    } catch {
      this.safeRevokeObjectUrl(url)
      return
    }

    this.activeAudio = audio
    this.activeAudioUrl = url

    await new Promise<void>(resolve => {
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        audio.removeEventListener('ended', onFinish)
        audio.removeEventListener('error', onFinish)
        if (this.cancelCurrentWaiter === onCancel) {
          this.cancelCurrentWaiter = undefined
        }
        if (this.activeAudio === audio) {
          this.activeAudio = undefined
        }
        if (this.activeAudioUrl === url) {
          this.activeAudioUrl = undefined
          this.safeRevokeObjectUrl(url)
        }
        resolve()
      }
      const onFinish = () => {
        cleanup()
      }
      const onCancel = () => {
        try {
          audio.pause()
        } catch {
          // Ignore errors from mock/detached elements.
        }
        try {
          audio.currentTime = 0
        } catch {
          // Ignore read-only currentTime in partial mocks.
        }
        cleanup()
      }
      this.cancelCurrentWaiter = onCancel
      audio.addEventListener('ended', onFinish)
      audio.addEventListener('error', onFinish)
      try {
        const result = audio.play()
        if (result && typeof result.then === 'function') {
          result.catch(() => {
            cleanup()
          })
        }
      } catch {
        cleanup()
      }
    })
  }

  private resolveSpeechSynthesis(): SpeechSynthesisLike | null {
    if (this.deps.speechSynthesis !== undefined) {
      return this.deps.speechSynthesis as SpeechSynthesisLike | null
    }
    try {
      return typeof window !== 'undefined' && window.speechSynthesis
        ? (window.speechSynthesis as unknown as SpeechSynthesisLike)
        : null
    } catch {
      return null
    }
  }

  private makeUtterance(text: string): SpeechSynthesisUtteranceLike | null {
    if (this.deps.createUtterance) {
      return this.deps.createUtterance(text) as unknown as SpeechSynthesisUtteranceLike
    }
    try {
      return typeof SpeechSynthesisUtterance !== 'undefined'
        ? (new SpeechSynthesisUtterance(text) as unknown as SpeechSynthesisUtteranceLike)
        : null
    } catch {
      return null
    }
  }

  private safeRevokeObjectUrl(url: string): void {
    const revokeObjectUrl = this.deps.revokeObjectUrl ?? ((value: string) => URL.revokeObjectURL(value))
    try {
      revokeObjectUrl(url)
    } catch {
      // Ignore object URL revocation failures.
    }
  }
}
