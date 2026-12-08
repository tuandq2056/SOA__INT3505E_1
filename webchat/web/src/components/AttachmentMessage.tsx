import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, isAbortError } from '../lib/api';
import type { Attachment } from '../lib/api';
import { Icon } from './Icon';

export interface AttachmentMessageProps {
  accessToken: string;
  conversationId: string;
  attachment: Attachment;
  kind: 'audio' | 'file';
  registerAudioElement: (el: HTMLAudioElement) => () => void;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms < 0) return '';
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

type MediaPreviewKind = 'image' | 'video' | 'audio';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac']);

function fileExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx < 0 || idx === fileName.length - 1) return '';
  return fileName.slice(idx + 1).toLowerCase();
}

export function resolveFilePreviewKind(attachment: Attachment): MediaPreviewKind | null {
  const mime = attachment.media_type.toLowerCase().split(';')[0].trim();
  const ext = fileExtension(attachment.file_name);
  if (mime === 'image/svg+xml' || ext === 'svg') return null;
  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) return 'audio';
  return null;
}

function resolveFileBadge(attachment: Attachment): string | null {
  const ext = fileExtension(attachment.file_name);
  if (ext === 'pdf' || attachment.media_type.toLowerCase().includes('pdf')) return 'PDF';
  if (['doc', 'docx'].includes(ext)) return 'DOC';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'XLS';
  if (['ppt', 'pptx'].includes(ext)) return 'PPT';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'ZIP';
  if (['txt', 'md', 'json', 'log'].includes(ext)) return ext.toUpperCase();
  return null;
}

function triggerBlobDownload(url: string, fileName: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export function AttachmentMessage({
  accessToken,
  conversationId,
  attachment,
  kind,
  registerAudioElement,
}: AttachmentMessageProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const fileControllerRef = useRef<AbortController | null>(null);
  const previewKind = kind === 'audio' ? 'audio' : resolveFilePreviewKind(attachment);
  const needsAutoFetch = kind === 'audio' || previewKind !== null;

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(needsAutoFetch);
  const [mediaError, setMediaError] = useState('');
  const [reloadCount, setReloadCount] = useState(0);

  const [downloadingFile, setDownloadingFile] = useState(false);
  const [fileError, setFileError] = useState('');

  useEffect(() => {
    setFileError('');
  }, [attachment.id, conversationId]);

  useEffect(() => {
    return () => {
      fileControllerRef.current?.abort();
      fileControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!needsAutoFetch) {
      setBlobUrl(null);
      setMediaLoading(false);
      setMediaError('');
      return;
    }

    if (!accessToken) {
      setBlobUrl(null);
      setMediaLoading(false);
      setMediaError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
      return;
    }

    const controller = new AbortController();
    let createdUrl: string | null = null;
    setBlobUrl(null);
    setMediaLoading(true);
    setMediaError('');

    void api
      .downloadAttachment(accessToken, conversationId, attachment.id, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      })
      .catch(cause => {
        if (controller.signal.aborted || isAbortError(cause)) return;
        setMediaError(errorMessage(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setMediaLoading(false);
        }
      });

    return () => {
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
    };
  }, [accessToken, attachment.id, conversationId, needsAutoFetch, reloadCount]);

  useEffect(() => {
    const audioElement = audioRef.current;
    if (!audioElement || !blobUrl) return;
    const unregister = registerAudioElement(audioElement);
    return () => {
      try {
        audioElement.pause();
      } catch {
        // Ignore pause failures in headless test environments.
      }
      unregister();
    };
  }, [blobUrl, registerAudioElement]);

  async function handleFileDownload() {
    if (downloadingFile) return;
    if (blobUrl) {
      triggerBlobDownload(blobUrl, attachment.file_name);
      return;
    }
    if (!accessToken) {
      setFileError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
      return;
    }

    fileControllerRef.current?.abort();
    const controller = new AbortController();
    fileControllerRef.current = controller;
    setDownloadingFile(true);
    setFileError('');

    try {
      const blob = await api.downloadAttachment(
        accessToken,
        conversationId,
        attachment.id,
        controller.signal,
      );
      if (controller.signal.aborted) return;

      const url = URL.createObjectURL(blob);
      triggerBlobDownload(url, attachment.file_name);
      window.setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 1000);
    } catch (cause) {
      if (!controller.signal.aborted && !isAbortError(cause)) {
        setFileError(errorMessage(cause));
      }
    } finally {
      if (fileControllerRef.current === controller) {
        fileControllerRef.current = null;
        if (!controller.signal.aborted) {
          setDownloadingFile(false);
        }
      }
    }
  }

  if (kind === 'audio') {
    const durationText = formatDuration(attachment.duration_ms);
    return (
      <div className="attachment-card audio-attachment" data-testid="audio-attachment">
        <div className="attachment-header">
          <span className="attachment-icon" aria-hidden="true">
            <Icon name="mic" size={16} />
          </span>
          <span className="attachment-name">Tin nhắn thoại</span>
          <span className="attachment-meta">
            {durationText ? `${durationText} · ` : ''}
            {formatBytes(attachment.byte_size)}
          </span>
        </div>

        {mediaLoading && (
          <div className="attachment-status" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>Đang tải âm thanh…</span>
          </div>
        )}

        {!mediaLoading && mediaError && (
          <div className="attachment-error" role="alert">
            <span>{mediaError}</span>
            <button
              type="button"
              className="text-button"
              onClick={() => setReloadCount(value => value + 1)}
            >
              Thử lại
            </button>
          </div>
        )}

        {!mediaLoading && !mediaError && blobUrl && (
          <div className="audio-player-wrap">
            <audio
              ref={audioRef}
              controls
              preload="metadata"
              src={blobUrl}
              data-testid="audio-player"
              aria-label="Phát tin nhắn thoại"
            />
            <a
              href={blobUrl}
              download={attachment.file_name}
              className="attachment-download-link"
              aria-label="Tải xuống tin nhắn thoại"
            >
              <Icon name="download" size={15} />
              <span>Tải về</span>
            </a>
          </div>
        )}
      </div>
    );
  }

  const badge = resolveFileBadge(attachment);

  return (
    <div className="attachment-card file-attachment" data-testid="file-attachment">
      {previewKind && mediaLoading && (
        <div className="attachment-status" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>Đang tải xem trước…</span>
        </div>
      )}

      {previewKind && !mediaLoading && mediaError && (
        <div className="attachment-error" role="alert">
          <span>{mediaError}</span>
          <button
            type="button"
            className="text-button"
            onClick={() => setReloadCount(value => value + 1)}
          >
            Thử lại
          </button>
        </div>
      )}

      {previewKind === 'image' && !mediaLoading && !mediaError && blobUrl && (
        <a
          href={blobUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="file-preview-link"
          aria-label={`Xem ảnh ${attachment.file_name}`}
        >
          <img
            src={blobUrl}
            alt={attachment.file_name}
            className="file-image-preview"
            data-testid="file-image-preview"
          />
        </a>
      )}

      {previewKind === 'video' && !mediaLoading && !mediaError && blobUrl && (
        <video
          controls
          preload="metadata"
          src={blobUrl}
          className="file-video-preview"
          data-testid="file-video-preview"
        />
      )}

      {previewKind === 'audio' && !mediaLoading && !mediaError && blobUrl && (
        <audio
          ref={audioRef}
          controls
          preload="metadata"
          src={blobUrl}
          className="file-audio-preview"
          aria-label={`Phát ${attachment.file_name}`}
        />
      )}

      <div className="file-attachment-main">
        <span className="attachment-icon file-attachment-icon" aria-hidden="true">
          {badge ? <span className="file-type-badge">{badge}</span> : <Icon name="file" size={22} />}
        </span>
        <div className="file-attachment-info">
          <span className="attachment-name" title={attachment.file_name}>
            {attachment.file_name}
          </span>
          <span className="attachment-meta">
            {`${formatBytes(attachment.byte_size)} · ${attachment.media_type}`}
          </span>
        </div>
        <button
          type="button"
          className="attachment-download-button"
          data-testid="file-download-button"
          aria-label={`Tải xuống ${attachment.file_name}`}
          disabled={downloadingFile}
          onClick={() => {
            void handleFileDownload();
          }}
        >
          {downloadingFile ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <Icon name="download" size={15} />
          )}
          <span>{downloadingFile ? 'Đang tải…' : 'Tải về'}</span>
        </button>
      </div>

      {fileError && (
        <div className="attachment-error" role="alert">
          <span>{fileError}</span>
        </div>
      )}
    </div>
  );
}
