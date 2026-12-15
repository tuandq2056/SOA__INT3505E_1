"""From repository root, run with the Identity development dependencies."""
import asyncio, csv, json, logging, math, platform, secrets, subprocess, sys, tempfile, time
from pathlib import Path
import httpx

sys.path.insert(0, str(Path.cwd() / "webchat/services/identity"))
from app.config import Settings
from app.main import create_app

DEST = Path(__file__).resolve().parent
ME = "/api/v2/users/me"
logging.disable(logging.WARNING)


async def measure(client, users):
    rows = []

    async def worker(h):
        while time.perf_counter() < start + 10:
            t = time.perf_counter()
            r = await client.get(ME, headers=h)
            rows.append(((time.perf_counter()-t)*1000, r.status_code))

    start = time.perf_counter()
    await asyncio.gather(*(worker(h) for h in users))
    duration = time.perf_counter() - start
    with (DEST / f"latency_{len(users)}vu.csv").open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["latency_ms", "status"])
        w.writerows((f"{ms:.6f}", code) for ms, code in rows)
    data = sorted(ms for ms, code in rows if code == 200)
    return dict(vu=len(users), seconds=round(duration, 4), requests=len(rows),
                errors=len(rows)-len(data), rps=round(len(rows)/duration, 2),
                **{f"p{p}_ms": round(data[math.ceil(p*len(data)/100)-1], 3)
                   for p in [50, 95, 99]})


async def run(tmp):
    s = Settings(f"sqlite+aiosqlite:///{tmp.as_posix()}/test.db",
                 *(secrets.token_hex(32) for _ in range(3)))
    app = create_app(s)
    output = dict(commit=subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip(),
                  date=time.strftime("%Y-%m-%d %H:%M:%S %z"), platform=platform.platform(),
                  python=platform.python_version(), mode="ASGITransport, SQLite, no Redis",
                  workload="GET /api/v2/users/me, 1 warmup/user, 10s/level, closed loop, nearest rank",
                  checks=[], metrics=[])
    async with app.router.lifespan_context(app), httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        users = []
        for i in range(10):
            body = {"username": f"demo_{i:02}", "password": secrets.token_hex(16)+"A1!b"}
            assert (await client.post("/api/v1/auth/register", json=body)).status_code == 201
            session = (await client.post("/api/v1/auth/login", json=body)).json()
            h = {"Authorization": "Bearer " + session["access_token"]}
            users.append(h)
            assert (await client.get(ME, headers=h)).status_code == 200
        for n in (1, 10):
            output["metrics"].append(await measure(client, users[:n]))

        async def check(method, path, status, **kwargs):
            r = await client.request(method, path, **kwargs)
            assert r.status_code == status, (path,r.status_code)
            data = r.json() if r.content else {}
            output["checks"].append(dict(method=method, path=path, status=status,
                result=data["error"]["code"] if status >= 400 else data,
                headers={k:r.headers[k] for k in ("deprecation","link","sunset","allow",
                         "x-request-id") if k in r.headers}))

        await check("GET", ME, 401)
        await check("GET", "/api/v1/users/me", 200, headers=h)
        await check("GET", ME, 200, headers=h)
        await check("PATCH", ME, 422, headers=h, json={"display_name":"  "})
        await check("PATCH", ME, 200, headers=h, json={"display_name":"An"})
        await check("OPTIONS", ME, 405)
        await check("POST", "/api/v1/auth/logout", 204, headers=h,
                    json={"refresh_token":session["refresh_token"]})
        await check("GET", ME, 401, headers=h)
        await check("GET", ME, 200, headers=users[0])
    (DEST/"identity_run.json").write_text(json.dumps(output, indent=2),encoding="utf-8")
    print(output["metrics"])


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        asyncio.run(run(Path(directory)))
