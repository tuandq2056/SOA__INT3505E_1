"""Lightweight zero-dependency Prometheus & Falco webhook exporter for all WebChat SOA containers."""

from __future__ import annotations

import http.client
import json
import os
import re
import socket
import struct
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DOCKER_SOCK = os.getenv("DOCKER_SOCK", "/var/run/docker.sock")
COMPOSE_PROJECT = os.getenv("COMPOSE_PROJECT", "webchat")
LISTEN_PORT = int(os.getenv("EXPORTER_PORT", "9108"))

LOG_RE = re.compile(
    r'^(?P<ip>\S+)\s+-\s+(?P<req_id>\S+)\s+\[[^\]]+\]\s+'
    r'"(?P<method>[A-Z]+)\s+(?P<path>[^"\s]+)[^"]*"\s+'
    r'(?P<status>\d{3})\s+\d+\s+rt=(?P<rt>[0-9.]+)\s+upstream=(?P<upstream>\S+)'
)

BUCKETS_MS = [5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1000.0, 2500.0, 5000.0]

PROBES = [
    ("gateway", "http://gateway:8080/healthz"),
    ("identity", "http://identity:8001/healthz/ready"),
    ("social", "http://social:8002/health/ready"),
    ("chat", "http://chat:8003/health/ready"),
    ("web", "http://web:80/healthz"),
]

STATE_LOCK = threading.Lock()
CONTAINER_METRICS: dict[str, dict[str, object]] = {}
PROBE_METRICS: dict[str, tuple[int, float]] = {}
GATEWAY_REQ_COUNTS: dict[tuple[str, str, str], int] = {}
GATEWAY_HIST_BUCKETS: dict[tuple[str, float], int] = {}
GATEWAY_HIST_INF: dict[str, int] = {}
GATEWAY_HIST_SUM: dict[str, float] = {}
GATEWAY_HIST_COUNT: dict[str, int] = {}
FALCO_COUNTS: dict[tuple[str, str, str], int] = {}
FALCO_EVENTS: deque[dict[str, object]] = deque(maxlen=100)
TRACE_EVENTS: deque[dict[str, object]] = deque(maxlen=100)


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float = 5.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._sock_path = sock_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._sock_path)
        self.sock = sock


def docker_get_json(path: str, timeout: float = 5.0) -> object:
    conn = UnixHTTPConnection(DOCKER_SOCK, timeout=timeout)
    try:
        conn.request("GET", path)
        resp = conn.getresponse()
        body = resp.read()
        if resp.status >= 400:
            raise RuntimeError(f"Docker API {path} -> {resp.status}: {body[:200]!r}")
        return json.loads(body.decode("utf-8"))
    finally:
        conn.close()


def _esc(val: str) -> str:
    return val.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def _infer_service(upstream: str, path: str) -> str:
    if ":8001" in upstream:
        return "identity"
    if ":8002" in upstream:
        return "social"
    if ":8003" in upstream:
        return "chat"
    if path.startswith("/api/v1/auth") or path.startswith("/api/v1/users") or path.startswith("/api/v2/users"):
        return "identity"
    if path.startswith("/api/v1/friend") or path == "/api/v1/conversations" or "/direct/" in path or "/groups" in path or "/members" in path:
        return "social"
    if "/messages" in path or "/attachments" in path or "/read-state" in path or "/summary" in path or path.startswith("/api/v1/tts") or path.startswith("/ws/"):
        return "chat"
    return "gateway"


def _calc_cpu_pct(stats: dict) -> float:
    cpu_stats = stats.get("cpu_stats") or {}
    pre_stats = stats.get("precpu_stats") or {}
    total = (cpu_stats.get("cpu_usage") or {}).get("total_usage", 0)
    pre_total = (pre_stats.get("cpu_usage") or {}).get("total_usage", 0)
    sys_cpu = cpu_stats.get("system_cpu_usage", 0)
    pre_sys = pre_stats.get("system_cpu_usage", 0)
    cpu_delta = total - pre_total
    sys_delta = sys_cpu - pre_sys
    if cpu_delta <= 0 or sys_delta <= 0:
        return 0.0
    online_cpus = cpu_stats.get("online_cpus") or len((cpu_stats.get("cpu_usage") or {}).get("percpu_usage") or []) or 1
    return round((cpu_delta / sys_delta) * online_cpus * 100.0, 2)


def _calc_mem_mib(stats: dict) -> tuple[float, float]:
    mem = stats.get("memory_stats") or {}
    usage = mem.get("usage", 0)
    inactive = (mem.get("stats") or {}).get("inactive_file", 0)
    working_set = max(0, usage - inactive)
    limit = mem.get("limit", 0)
    return round(working_set / (1024 * 1024), 2), round(limit / (1024 * 1024), 2)


def poll_containers_loop() -> None:
    while True:
        try:
            filters = json.dumps({"label": [f"com.docker.compose.project={COMPOSE_PROJECT}"]})
            containers = docker_get_json(f"/containers/json?all=true&filters={urllib.request.quote(filters)}")
            results: dict[str, dict[str, object]] = {}

            def fetch_one(c: dict) -> None:
                cid = c["Id"]
                name = (c.get("Names") or [cid[:12]])[0].lstrip("/")
                svc = (c.get("Labels") or {}).get("com.docker.compose.service", name)
                state = c.get("State", "")
                status_txt = c.get("Status", "")
                up = 1 if state == "running" and "unhealthy" not in status_txt.lower() else 0
                cpu_pct = 0.0
                mem_mib = 0.0
                mem_limit = 0.0
                pids = 0
                restarts = 0
                try:
                    info = docker_get_json(f"/containers/{cid}/json")
                    restarts = int(info.get("RestartCount", 0))
                    if state == "running":
                        st = docker_get_json(f"/containers/{cid}/stats?stream=false", timeout=4.0)
                        cpu_pct = _calc_cpu_pct(st)
                        mem_mib, mem_limit = _calc_mem_mib(st)
                        pids = int((st.get("pids_stats") or {}).get("current", 0))
                except Exception:
                    pass
                results[name] = {
                    "service": svc,
                    "container": name,
                    "state": state,
                    "up": up,
                    "cpu_pct": cpu_pct,
                    "mem_mib": mem_mib,
                    "mem_limit": mem_limit,
                    "pids": pids,
                    "restarts": restarts,
                }

            threads = [threading.Thread(target=fetch_one, args=(c,), daemon=True) for c in containers]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=4.5)

            with STATE_LOCK:
                CONTAINER_METRICS.clear()
                CONTAINER_METRICS.update(results)
        except Exception:
            pass
        time.sleep(5.0)


def poll_health_probes_loop() -> None:
    while True:
        snaps: dict[str, tuple[int, float]] = {}
        for svc, url in PROBES:
            t0 = time.perf_counter()
            ok = 0
            try:
                req = urllib.request.Request(url, method="GET")
                with urllib.request.urlopen(req, timeout=2.5) as resp:
                    if 200 <= resp.status < 300:
                        ok = 1
            except Exception:
                ok = 0
            lat_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            snaps[svc] = (ok, lat_ms)
        with STATE_LOCK:
            PROBE_METRICS.clear()
            PROBE_METRICS.update(snaps)
        time.sleep(5.0)


def _ingest_gateway_line(line: str) -> None:
    m = LOG_RE.match(line.strip())
    if not m:
        return
    path = m.group("path")
    if path == "/healthz":
        return
    method = m.group("method")
    status = int(m.group("status"))
    status_class = f"{status // 100}xx"
    rt_ms = float(m.group("rt")) * 1000.0
    svc = _infer_service(m.group("upstream"), path)

    with STATE_LOCK:
        k = (svc, method, status_class)
        GATEWAY_REQ_COUNTS[k] = GATEWAY_REQ_COUNTS.get(k, 0) + 1
        for b in BUCKETS_MS:
            if rt_ms <= b:
                GATEWAY_HIST_BUCKETS[(svc, b)] = GATEWAY_HIST_BUCKETS.get((svc, b), 0) + 1
        GATEWAY_HIST_INF[svc] = GATEWAY_HIST_INF.get(svc, 0) + 1
        GATEWAY_HIST_SUM[svc] = GATEWAY_HIST_SUM.get(svc, 0.0) + rt_ms
        GATEWAY_HIST_COUNT[svc] = GATEWAY_HIST_COUNT.get(svc, 0) + 1
        TRACE_EVENTS.appendleft({
            "request_id": m.group("req_id"),
            "service": svc,
            "method": method,
            "path": path,
            "status": status,
            "rt_ms": round(rt_ms, 2),
        })


def tail_gateway_logs_loop() -> None:
    while True:
        conn = None
        try:
            since = int(time.time()) - 10
            conn = UnixHTTPConnection(DOCKER_SOCK, timeout=60.0)
            conn.request("GET", f"/containers/{COMPOSE_PROJECT}-gateway-1/logs?follow=1&stdout=1&stderr=1&since={since}")
            resp = conn.getresponse()
            if resp.status != 200:
                time.sleep(3.0)
                continue
            buf = b""
            while True:
                hdr = resp.read(8)
                if not hdr or len(hdr) < 8:
                    break
                _, size = struct.unpack(">BxxxI", hdr)
                payload = b""
                while len(payload) < size:
                    chunk = resp.read(size - len(payload))
                    if not chunk:
                        break
                    payload += chunk
                buf += payload
                while b"\n" in buf:
                    raw_line, buf = buf.split(b"\n", 1)
                    _ingest_gateway_line(raw_line.decode("utf-8", errors="replace"))
        except Exception:
            time.sleep(3.0)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass


def render_prometheus() -> str:
    lines: list[str] = []
    with STATE_LOCK:
        lines.append("# HELP webchat_container_up Running and healthy status per container")
        lines.append("# TYPE webchat_container_up gauge")
        for m in CONTAINER_METRICS.values():
            lines.append(f'webchat_container_up{{service="{_esc(str(m["service"]))}",container="{_esc(str(m["container"]))}"}} {m["up"]}')

        lines.append("# HELP webchat_container_cpu_percent CPU percentage per container")
        lines.append("# TYPE webchat_container_cpu_percent gauge")
        for m in CONTAINER_METRICS.values():
            lines.append(f'webchat_container_cpu_percent{{service="{_esc(str(m["service"]))}",container="{_esc(str(m["container"]))}"}} {m["cpu_pct"]}')

        lines.append("# HELP webchat_container_memory_mib Memory working set in MiB per container")
        lines.append("# TYPE webchat_container_memory_mib gauge")
        for m in CONTAINER_METRICS.values():
            lines.append(f'webchat_container_memory_mib{{service="{_esc(str(m["service"]))}",container="{_esc(str(m["container"]))}"}} {m["mem_mib"]}')

        lines.append("# HELP webchat_container_restarts Restart count per container")
        lines.append("# TYPE webchat_container_restarts gauge")
        for m in CONTAINER_METRICS.values():
            lines.append(f'webchat_container_restarts{{service="{_esc(str(m["service"]))}",container="{_esc(str(m["container"]))}"}} {m["restarts"]}')

        lines.append("# HELP webchat_service_probe_up Live HTTP readiness probe per WebChat service")
        lines.append("# TYPE webchat_service_probe_up gauge")
        lines.append("# HELP webchat_service_probe_latency_ms Live HTTP readiness probe latency in ms")
        lines.append("# TYPE webchat_service_probe_latency_ms gauge")
        for svc, (ok, lat) in PROBE_METRICS.items():
            lines.append(f'webchat_service_probe_up{{service="{_esc(svc)}"}} {ok}')
            lines.append(f'webchat_service_probe_latency_ms{{service="{_esc(svc)}"}} {lat}')

        lines.append("# HELP webchat_gateway_requests_total Gateway requests routed to each backend service")
        lines.append("# TYPE webchat_gateway_requests_total counter")
        for (svc, method, sc), cnt in GATEWAY_REQ_COUNTS.items():
            lines.append(f'webchat_gateway_requests_total{{service="{_esc(svc)}",method="{_esc(method)}",status_class="{_esc(sc)}"}} {cnt}')

        lines.append("# HELP webchat_gateway_request_duration_ms Gateway request latency histogram in ms")
        lines.append("# TYPE webchat_gateway_request_duration_ms histogram")
        for svc, inf_cnt in GATEWAY_HIST_INF.items():
            for b in BUCKETS_MS:
                c = GATEWAY_HIST_BUCKETS.get((svc, b), 0)
                lines.append(f'webchat_gateway_request_duration_ms_bucket{{service="{_esc(svc)}",le="{b:g}"}} {c}')
            lines.append(f'webchat_gateway_request_duration_ms_bucket{{service="{_esc(svc)}",le="+Inf"}} {inf_cnt}')
            lines.append(f'webchat_gateway_request_duration_ms_sum{{service="{_esc(svc)}"}} {GATEWAY_HIST_SUM.get(svc, 0.0):.3f}')
            lines.append(f'webchat_gateway_request_duration_ms_count{{service="{_esc(svc)}"}} {GATEWAY_HIST_COUNT.get(svc, 0)}')

        lines.append("# HELP webchat_falco_alerts_total Falco security alerts grouped by container, rule, and priority")
        lines.append("# TYPE webchat_falco_alerts_total counter")
        for (cont, rule, prio), cnt in FALCO_COUNTS.items():
            lines.append(f'webchat_falco_alerts_total{{container="{_esc(cont)}",rule="{_esc(rule)}",priority="{_esc(prio)}"}} {cnt}')

    return "\n".join(lines) + "\n"


def render_console_html() -> str:
    with STATE_LOCK:
        containers = sorted(CONTAINER_METRICS.values(), key=lambda x: str(x["service"]))
        alerts = list(FALCO_EVENTS)[:30]
        traces = list(TRACE_EVENTS)[:25]
    c_rows = "".join(
        f"<tr><td>{m['service']}</td><td>{m['container']}</td><td>{'UP' if m['up'] else 'DOWN'}</td>"
        f"<td>{m['cpu_pct']}%</td><td>{m['mem_mib']} MiB</td><td>{m['restarts']}</td></tr>"
        for m in containers
    )
    a_rows = "".join(
        f"<tr><td>{a['time']}</td><td><b>{a['priority']}</b></td><td>{a['container']}</td>"
        f"<td>{a['rule']}</td><td><code>{a['output']}</code></td></tr>"
        for a in alerts
    ) or "<tr><td colspan='5'>No alerts yet. Run <code>make monitor-test-falco</code> to test.</td></tr>"
    t_rows = "".join(
        f"<tr><td><code>{t['request_id']}</code></td><td>{t['service']}</td><td>{t['method']}</td>"
        f"<td>{t['path']}</td><td>{t['status']}</td><td>{t['rt_ms']} ms</td></tr>"
        for t in traces
    ) or "<tr><td colspan='6'>No Gateway traffic recorded yet.</td></tr>"
    return f"""<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">
<title>WebChat SOA — Falco & Full-Services Console</title>
<style>body{{font-family:system-ui,sans-serif;margin:20px;color:#111}}table{{border-collapse:collapse;width:100%;margin:10px 0 24px}}th,td{{border:1px solid #ccc;padding:6px 8px;text-align:left;font-size:13px}}th{{background:#f3f4f6}}h2{{margin-top:24px}}</style>
</head><body>
<h1>WebChat SOA — Full Services, Request Trace & Falco Security Console</h1>
<p>Grafana: <a href="http://127.0.0.1:3000/d/webchat-observability">http://127.0.0.1:3000/d/webchat-observability</a> | Prometheus: <a href="http://127.0.0.1:9090">http://127.0.0.1:9090</a> | Raw metrics: <a href="/metrics">/metrics</a></p>
<h2>1. All Containers ({len(containers)})</h2>
<table><tr><th>Service</th><th>Container</th><th>Status</th><th>CPU %</th><th>Memory</th><th>Restarts</th></tr>{c_rows}</table>
<h2>2. Falco Runtime Security Alerts ({len(alerts)} recent)</h2>
<table><tr><th>Time</th><th>Priority</th><th>Container</th><th>Rule</th><th>Detail</th></tr>{a_rows}</table>
<h2>3. Recent Gateway X-Request-ID Traces ({len(traces)} recent)</h2>
<table><tr><th>X-Request-ID</th><th>Upstream</th><th>Method</th><th>Path</th><th>Status</th><th>Latency</th></tr>{t_rows}</table>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        return

    def _send(self, code: int, ctype: str, body: bytes) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send(200, "application/json", b'{"status":"ok"}')
        elif self.path == "/metrics":
            self._send(200, "text/plain; version=0.0.4; charset=utf-8", render_prometheus().encode("utf-8"))
        elif self.path == "/falco/events":
            with STATE_LOCK:
                data = json.dumps(list(FALCO_EVENTS)).encode("utf-8")
            self._send(200, "application/json", data)
        elif self.path == "/traces":
            with STATE_LOCK:
                data = json.dumps(list(TRACE_EVENTS)).encode("utf-8")
            self._send(200, "application/json", data)
        else:
            self._send(200, "text/html; charset=utf-8", render_console_html().encode("utf-8"))

    def do_POST(self) -> None:
        if self.path != "/falco":
            self._send(404, "application/json", b'{"error":"not_found"}')
            return
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            evt = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send(400, "application/json", b'{"error":"bad_json"}')
            return
        fields = evt.get("output_fields") or {}
        container = str(fields.get("container.name") or evt.get("hostname") or "unknown")
        rule = str(evt.get("rule") or "unknown")
        prio = str(evt.get("priority") or "Notice")
        item = {
            "time": str(evt.get("time") or ""),
            "priority": prio,
            "container": container,
            "rule": rule,
            "output": str(evt.get("output") or ""),
        }
        with STATE_LOCK:
            FALCO_COUNTS[(container, rule, prio)] = FALCO_COUNTS.get((container, rule, prio), 0) + 1
            FALCO_EVENTS.appendleft(item)
        self._send(200, "application/json", b'{"accepted":true}')


def main() -> None:
    threading.Thread(target=poll_containers_loop, daemon=True).start()
    threading.Thread(target=poll_health_probes_loop, daemon=True).start()
    threading.Thread(target=tail_gateway_logs_loop, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", LISTEN_PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
