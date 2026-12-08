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

export function AttachmentMessage({
  accessToken,
  conversationId,
  attachment,
  kind,
  registerAudioElement,
}: AttachmentMessageProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const fileControllerRef = useRef<AbortController | null>(null);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [audioLoading, setAudioLoading] = useState(kind === 'audio');
  const [audioError, setAudioError] = useState('');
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
    if (kind !== 'audio') {
      setBlobUrl(null);
      setAudioLoading(false);
      setAudioError('');
      return;
    }

    if (!accessToken) {
      setBlobUrl(null);
      setAudioLoading(false);
      setAudioError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
      return;
    }

    const controller = new AbortController();
    let createdUrl: string | null = null;
    setBlobUrl(null);
    setAudioLoading(true);
    setAudioError('');

    void api
      .downloadAttachment(accessToken, conversationId, attachment.id, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      })
      .catch(cause => {
        if (controller.signal.aborted || isAbortError(cause)) return;
        setAudioError(errorMessage(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setAudioLoading(false);
        }
      });

    return () => {
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
    };
  }, [accessToken, attachment.id, conversationId, kind, reloadCount]);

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
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.file_name;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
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
          <span className="attachment-name" title={attachment.file_name}>
            {attachment.file_name}
          </span>
          <span className="attachment-meta">
            {durationText ? `${durationText} · ` : ''}
            {formatBytes(attachment.byte_size)}
          </span>
        </div>

        {audioLoading && (
          <div className="attachment-status" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>Đang tải âm thanh…</span>
          </div>
        )}

        {!audioLoading && audioError && (
          <div className="attachment-error" role="alert">
            <span>{audioError}</span>
            <button
              type="button"
              className="text-button"
              onClick={() => setReloadCount(value => value + 1)}
            >
              Thử lại
            </button>
          </div>
        )}

        {!audioLoading && !audioError && blobUrl && (
          <div className="audio-player-wrap">
            <audio
              ref={audioRef}
              controls
              preload="metadata"
              src={blobUrl}
              data-testid="audio-player"
              aria-label={`Phát bản ghi âm ${attachment.file_name}`}
            />
            <a
              href={blobUrl}
              download={attachment.file_name}
              className="attachment-download-link"
              aria-label={`Tải xuống ${attachment.file_name}`}
            >
              <Icon name="download" size={15} />
              <span>Tải về</span>
            </a>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="attachment-card file-attachment" data-testid="file-attachment">
      <div className="file-attachment-main">
        <span className="attachment-icon file-attachment-icon" aria-hidden="true">
          <Icon name="file" size={22} />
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
