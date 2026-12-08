import asyncio
import logging
import subprocess
import tempfile
from pathlib import Path

from .domain import ChatError


class VoiceTranscriber:
    def __init__(self, pool, objects):
        self.pool = pool
        self.objects = objects
        self.model = None
        self.lock = asyncio.Lock()

    def _transcribe(self, object_key):
        import numpy as np

        if self.model is None:
            from faster_whisper import WhisperModel

            try:
                self.model = WhisperModel("base", device="cpu", compute_type="int8",
                                          cpu_threads=4, local_files_only=True)
            except (OSError, RuntimeError):
                # A first download or an interrupted download may have left an incomplete cache.
                self.model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=4)
        # Decode the same containers accepted by the upload endpoint to Whisper's native PCM format.
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "voice"
            path.write_bytes(self.objects.get(object_key))
            pcm = subprocess.run(
                ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file",
                 "-format_whitelist", "matroska,webm,ogg,mov,mp3,wav", "-i", str(path),
                 "-t", "300", "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
                capture_output=True, check=True, timeout=45,
            )
        audio = np.frombuffer(pcm.stdout, dtype="<f4")
        if audio.size == 0:
            return ""
        segments, _ = self.model.transcribe(audio, task="transcribe", multilingual=True, vad_filter=True)
        return " ".join(segment.text.strip() for segment in segments if segment.text.strip())

    async def text(self, attachment_id):
        # Serialize CPU inference and recheck the cache after another summary finishes.
        async with self.lock:
            row = await self.pool.fetchrow("""SELECT transcript, object_key FROM chat.attachments
                                              WHERE id=$1 AND kind='audio'""", attachment_id)
            if row is None:
                raise ChatError("SUMMARY_UNAVAILABLE", 503, "Không tìm thấy tin thoại để chép lời.")
            if row["transcript"] is not None:
                return row["transcript"]
            try:
                text = await asyncio.to_thread(self._transcribe, row["object_key"])
            except Exception:
                logging.getLogger(__name__).exception("Voice transcription failed for attachment %s", attachment_id)
                raise ChatError("SUMMARY_UNAVAILABLE", 503, "Chưa chép được tin thoại. Vui lòng thử lại.") from None
            return await self.pool.fetchval("""UPDATE chat.attachments SET transcript=COALESCE(transcript, $2)
                                               WHERE id=$1 RETURNING transcript""", attachment_id, text)
