import asyncio
from uuid import uuid4

import pytest
from playwright.async_api import async_playwright

from tests.helpers import HTTP, WS, frame, identity, policy, send_frame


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
