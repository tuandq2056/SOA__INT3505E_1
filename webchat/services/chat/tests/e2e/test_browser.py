import asyncio
from uuid import uuid4

import pytest
from playwright.async_api import async_playwright

from tests.helpers import HTTP, WS, frame, identity, policy, send_frame


@pytest.mark.asyncio
async def test_browser_mediarecorder_upload():
    room, (user, token) = str(uuid4()), identity()
    await policy(room, user, can_read=True, can_send=True)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(executable_path="/usr/bin/chromium",
                                                   args=["--autoplay-policy=no-user-gesture-required"])
        try:
            page = await browser.new_page()
            await page.goto(HTTP + "/health/ready")
            result = await asyncio.wait_for(page.evaluate("""async ({ room, token }) => {
                const audio = new AudioContext();
                const destination = audio.createMediaStreamDestination();
                const tone = audio.createOscillator();
                tone.connect(destination);
                await audio.resume();
                tone.start();
                const recorder = new MediaRecorder(destination.stream, { mimeType: 'audio/webm;codecs=opus' });
                const chunks = [];
                const recording = new Promise((resolve, reject) => {
                    recorder.onerror = event => reject(event.error);
                    recorder.ondataavailable = event => {
                        chunks.push(event.data);
                        if (event.data.size && recorder.state === 'recording') recorder.stop();
                    };
                    recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
                });
                recorder.start(250);
                const blob = await recording;
                tone.stop();
                await audio.close();
                const form = new FormData();
                form.append('kind', 'audio');
                form.append('file', blob, 'recording.webm');
                const response = await fetch('/api/v1/conversations/' + room + '/attachments', {
                    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form
                });
                return { status: response.status, size: blob.size, attachment: await response.json() };
            }""", {"room": room, "token": token}), timeout=15)
            assert result["status"] == 201, result
            assert result["attachment"]["media_type"] == "audio/webm"
            assert result["attachment"]["byte_size"] == result["size"] > 0
            assert 0 < result["attachment"]["duration_ms"] <= 300000
        finally:
            await browser.close()


@pytest.mark.asyncio
async def test_two_browser_sessions_send_at_the_same_time():
    room = str(uuid4())
    people = [identity(), identity()]
    for user, _ in people:
        await policy(room, user, can_read=True, can_send=True)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(executable_path="/usr/bin/chromium")
        try:
            pages = [await browser.new_page(), await browser.new_page()]
            for page, (_, token) in zip(pages, people):
                await page.goto(HTTP + "/health/ready")
                await page.evaluate("""url => new Promise((resolve, reject) => {
                    window.events = [];
                    window.ws = new WebSocket(url);
                    ws.onmessage = e => events.push(JSON.parse(e.data));
                    ws.onopen = resolve;
                    ws.onerror = reject;
                })""", WS)
                for cmd, response in [(frame("session.authenticate", access_token=token), "session.ready"),
                                      (frame("conversation.subscribe", conversation_id=room), "conversation.subscribed")]:
                    await page.evaluate("cmd => ws.send(JSON.stringify(cmd))", cmd)
                    await page.wait_for_function("type => events.some(e => e.type === type)", arg=response, timeout=4000)

            commands = [send_frame(room), send_frame(room)]
            await asyncio.gather(*(page.evaluate("cmd => ws.send(JSON.stringify(cmd))", cmd)
                                   for page, cmd in zip(pages, commands)))
            seqs = []
            for page, cmd in zip(pages, commands):
                await page.wait_for_function("""() => events.some(e => e.type === 'message.ack') &&
                    events.filter(e => e.type === 'message.created').length === 2""", timeout=4000)
                events = await page.evaluate("events")
                acks = [e for e in events if e["type"] == "message.ack"]
                assert [e["request_id"] for e in acks] == [cmd["request_id"]]
                seqs.append(acks[0]["message"]["seq"])
                assert [e["message"]["seq"] for e in events if e["type"] == "message.created"] == [1, 2]
            assert sorted(seqs) == [1, 2]
        finally:
            await browser.close()
