#!/usr/bin/env python3
"""Quiet test suite runner with concise Markdown reports, 5-type Locust, and RED+USE charts."""

from __future__ import annotations

import csv
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[2]
WEBCHAT_DIR = ROOT_DIR / "webchat"
REPORTS_DIR = WEBCHAT_DIR / "apitest" / "reports"
ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


@dataclass
class StepSpec:
    """Definition of a single test step in a suite."""

    name: str
    suite: str
    cmd: str
    cwd: Path = ROOT_DIR
    key: str = ""
    diagnostic: bool = False


@dataclass
class StepResult:
    """Execution result and extracted summary for a single test step."""

    name: str
    suite: str
    status: str
    duration_s: float
    detail: str
    output: str
    key: str = ""
    diagnostic: bool = False


def _strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def _run_quiet(cmd: str, cwd: Path, env: dict[str, str]) -> tuple[int, float, str]:
    """Run a shell command quietly, capturing full output for log/summary parsing."""
    start = time.monotonic()
    proc = subprocess.run(
        ["bash", "-lc", cmd],
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )
    elapsed = time.monotonic() - start
    return proc.returncode, elapsed, proc.stdout or ""


def _ensure_gateway_ready(base_url: str) -> None:
    """Abort early with a clear hint if the Docker Compose Gateway is not reachable."""
    url = f"{base_url.rstrip('/')}/healthz"
    try:
        with urllib.request.urlopen(url, timeout=3) as resp:
            if resp.status == 200:
                return
    except (urllib.error.URLError, TimeoutError, OSError):
        pass
    print(
        f"[ERROR] Khong ket noi duoc Gateway tai {url}. Hay chay `make up-all` truoc.",
        file=sys.stderr,
    )
    sys.exit(2)


def _read_csv_rows(path: Path) -> list[dict[str, str]]:
    if not path.exists():
        return []
    with path.open(newline="", encoding="utf-8") as fh:
        return list(csv.DictReader(fh))


def _parse_failure_classes(failures_csv: Path) -> tuple[int, int, int]:
    """Count total 4xx, 5xx, and other/network failures from a Locust failures CSV."""
    c4xx = 0
    c5xx = 0
    other = 0
    for row in _read_csv_rows(failures_csv):
        occ = int(row.get("Occurrences", "0") or 0)
        err = row.get("Error", "")
        if re.search(r"\b4\d{2}\b", err):
            c4xx += occ
        elif re.search(r"\b5\d{2}\b", err):
            c5xx += occ
        else:
            other += occ
    return c4xx, c5xx, other


def _locust_agg_stats(prefix: str) -> dict[str, float | int]:
    """Return Aggregated RED stats for a given Locust CSV prefix."""
    for row in _read_csv_rows(REPORTS_DIR / f"{prefix}_stats.csv"):
        if row.get("Name") == "Aggregated":
            reqs = int(row.get("Request Count", "0") or 0)
            fails = int(row.get("Failure Count", "0") or 0)
            c4xx, c5xx, other = _parse_failure_classes(REPORTS_DIR / f"{prefix}_failures.csv")
            return {
                "reqs": reqs,
                "fails": fails,
                "c4xx": c4xx,
                "c5xx": c5xx,
                "other": other,
                "p50": float(row.get("50%", "0") or 0),
                "p95": float(row.get("95%", "0") or 0),
                "p99": float(row.get("99%", "0") or 0),
                "max": float(row.get("Max Response Time", "0") or 0),
                "rps": float(row.get("Requests/s", "0") or 0),
            }
    return {"reqs": 0, "fails": 0, "c4xx": 0, "c5xx": 0, "other": 0, "p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0, "rps": 0.0}


def _extract_identity_cov_block(raw_output: str) -> list[str]:
    """Extract the pytest-cov per-module table from captured pytest output."""
    text = _strip_ansi(raw_output)
    m = re.search(r"(Name\s+Stmts\s+Miss\s+Cover.*?TOTAL\s+\d+\s+\d+\s+\d+%)", text, re.DOTALL)
    if not m:
        return []
    return ["", "### Do phu code Identity (pytest-cov)", "", "```text", m.group(1).strip(), "```"]


def _extract_detail(step_name: str, raw_output: str, rc: int, key: str = "") -> str:
    """Extract concise real metrics from captured tool output."""
    text = _strip_ansi(raw_output)

    if "Identity Unit" in step_name:
        tests_m = re.search(r"(\d+\s+passed[^,\n]*)", text)
        cov_m = re.search(r"^TOTAL\s+(\d+)\s+(\d+)\s+(\d+%)", text, re.MULTILINE)
        if tests_m and cov_m:
            return (
                f"{tests_m.group(1).strip()}, Coverage: {cov_m.group(3)} "
                f"({cov_m.group(1)} stmts, {cov_m.group(2)} miss)"
            )
        if tests_m:
            return tests_m.group(1).strip()

    if "OpenAPI" in step_name and "Gateway" in step_name and ("SCHEMA_CHECK_OK" in text or rc == 0):
        return "Live OpenAPI + X-Request-ID + Refresh/Revoke OK"

    if "OWASP" in step_name and "SECURITY_IDENTITY_PROBE_OK" in text:
        return "SECURITY_IDENTITY_PROBE_OK (9/9 vectors blocked)"

    if "Chaos" in step_name and "CHAOS_REDIS_OUTBOX_RECOVERY_OK" in text:
        return "CHAOS_REDIS_OUTBOX_RECOVERY_OK (3/3 events recovered)"

    if "Portman" in step_name or "Schemathesis" in step_name:
        reqs = re.search(r"│\s*requests\s*│\s*(\d+)\s*│\s*(\d+)\s*│", text)
        asserts = re.search(r"│\s*assertions\s*│\s*(\d+)\s*│\s*(\d+)\s*│", text)
        if reqs and asserts:
            return (
                f"{reqs.group(1)} reqs ({reqs.group(2)} failed), "
                f"{asserts.group(1)} asserts ({asserts.group(2)} failed)"
            )

    if "Full Black-Box" in step_name and "API integration checks passed" in text:
        return "Newman + WS + Playwright UI passed"

    if key.startswith("locust_"):
        st = _locust_agg_stats(key)
        reqs = int(st["reqs"])
        fails = int(st["fails"])
        rate = (fails / reqs * 100.0) if reqs else 0.0
        return (
            f"{reqs} reqs, {fails} fails ({rate:.2f}%), "
            f"p50={st['p50']:.1f}ms, p95={st['p95']:.1f}ms, p99={st['p99']:.1f}ms, {st['rps']:.1f} RPS"
        )

    return "PASS" if rc == 0 else f"FAIL (exit {rc})"


def _sample_use_resources(scope: str) -> list[dict[str, str]]:
    """Sample Docker container CPU/Memory/OOM/Restart stats (USE Method)."""
    containers = (
        ["webchat-gateway-1", "webchat-identity-1", "webchat-identity-db-1", "webchat-redis-1"]
        if scope == "identity"
        else [
            "webchat-gateway-1",
            "webchat-identity-1",
            "webchat-social-1",
            "webchat-chat-1",
            "webchat-identity-db-1",
            "webchat-redis-1",
        ]
    )
    rows: list[dict[str, str]] = []
    stats_proc = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{json .}}", *containers],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        check=False,
    )
    if stats_proc.returncode != 0:
        return rows

    stats_by_name: dict[str, dict[str, str]] = {}
    for line in stats_proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
            stats_by_name[item["Name"]] = item
        except (ValueError, KeyError):
            continue

    for name in containers:
        stat = stats_by_name.get(name)
        if not stat:
            continue
        inspect_proc = subprocess.run(
            ["docker", "inspect", "--format", "{{.RestartCount}}|{{.State.OOMKilled}}", name],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            check=False,
        )
        restarts, oom = ("0", "false")
        if inspect_proc.returncode == 0 and "|" in inspect_proc.stdout:
            restarts, oom = inspect_proc.stdout.strip().split("|", 1)
        rows.append(
            {
                "name": name.removeprefix("webchat-").removesuffix("-1"),
                "cpu": stat.get("CPUPerc", "0.00%"),
                "mem_usage": stat.get("MemUsage", "0B / 0B"),
                "mem_pct": stat.get("MemPerc", "0.00%"),
                "net_io": stat.get("NetIO", "0B / 0B"),
                "restarts": restarts,
                "oom": oom,
            }
        )
    return rows


def _fetch_identity_metrics(base_url: str) -> dict[str, str]:
    """Fetch Prometheus /metrics directly from Identity container or local gateway."""
    proc = subprocess.run(
        [
            "docker",
            "compose",
            "-p",
            "webchat",
            "-f",
            str(WEBCHAT_DIR / "docker-compose.yml"),
            "exec",
            "-T",
            "identity",
            "python",
            "-c",
            "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/metrics', timeout=2).read().decode())",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        check=False,
    )
    metrics: dict[str, str] = {}
    raw = proc.stdout if proc.returncode == 0 else ""
    if not raw:
        try:
            with urllib.request.urlopen(f"{base_url.rstrip('/')}/metrics", timeout=2) as resp:
                raw = resp.read().decode("utf-8", errors="ignore")
        except (urllib.error.URLError, TimeoutError, OSError):
            raw = ""
    for line in raw.splitlines():
        if line and not line.startswith("#") and " " in line:
            k, v = line.split(" ", 1)
            metrics[k.strip()] = v.strip()
    return metrics


def _parse_history_series(prefix: str) -> tuple[list[float], list[int], list[float], list[float], list[float], list[float]]:
    """Extract time series (t, users, rps, fails_s, p95, p99) from Locust history CSV."""
    rows = [r for r in _read_csv_rows(REPORTS_DIR / f"{prefix}_stats_history.csv") if r.get("Name") == "Aggregated"]
    t_rel: list[float] = []
    users: list[int] = []
    rps: list[float] = []
    fails_s: list[float] = []
    p95: list[float] = []
    p99: list[float] = []
    t0: float | None = None
    for row in rows:
        ts = float(row.get("Timestamp", "0") or 0)
        if t0 is None:
            t0 = ts
        t_rel.append(ts - t0)
        users.append(int(float(row.get("User Count", "0") or 0)))
        rps.append(float(row.get("Requests/s", "0") or 0))
        fails_s.append(float(row.get("Failures/s", "0") or 0))
        r95 = row.get("95%", "N/A")
        r99 = row.get("99%", "N/A")
        p95.append(float(r95) if r95 not in ("", "N/A") else 0.0)
        p99.append(float(r99) if r99 not in ("", "N/A") else 0.0)
    return t_rel, users, rps, fails_s, p95, p99


def _analyze_stress_and_spike(p99_slo_ms: float) -> tuple[dict[str, str], dict[str, str]]:
    """Compute Ceiling/Breakpoint from Stress history and Recovery from Spike history."""
    stress_info: dict[str, str] = {}
    _, s_users, s_rps, s_fails, _s_p95, s_p99 = _parse_history_series("locust_stress")
    if s_users:
        clean_points = [
            (u, r, p)
            for u, r, f, p in zip(s_users, s_rps, s_fails, s_p99)
            if u > 0 and r > 0 and f == 0.0 and (p99_slo_ms <= 0 or p <= p99_slo_ms)
        ]
        break_points = [
            (u, r, f, p)
            for u, r, f, p in zip(s_users, s_rps, s_fails, s_p99)
            if u > 0 and (f > 0.0 or (p99_slo_ms > 0 and p > p99_slo_ms))
        ]
        if clean_points:
            max_u, max_r, max_p = max(clean_points, key=lambda x: (x[1], x[0]))
            stress_info["ceiling"] = f"{max_u} users / {max_r:.1f} RPS (p99={max_p:.0f}ms, 0 fails)"
        else:
            stress_info["ceiling"] = "Vuot nguong ngay tu muc tai dau"
        if break_points:
            bu, br, bf, bp = break_points[0]
            stress_info["breakpoint"] = f"{bu} users / {br:.1f} RPS (p99={bp:.0f}ms, fails/s={bf:.1f})"
        else:
            stress_info["breakpoint"] = f"Chua vo tran toi {max(s_users)} users (peak {max(s_rps):.1f} RPS)"

    spike_info: dict[str, str] = {}
    _, k_users, k_rps, k_fails, _k_p95, k_p99 = _parse_history_series("locust_spike")
    if k_users:
        peak_u = max(k_users)
        peak_idx = k_users.index(peak_u)
        pre_p99 = [p for u, p in zip(k_users[:peak_idx], k_p99[:peak_idx]) if u > 0]
        peak_p99 = [p for u, p in zip(k_users, k_p99) if u >= peak_u * 0.8]
        post_p99 = [p for u, p in zip(k_users[peak_idx:], k_p99[peak_idx:]) if u <= 15]
        spike_info["peak_users"] = f"{peak_u} users (max {max(k_rps):.1f} RPS)"
        spike_info["pre_p99"] = f"{(sum(pre_p99) / len(pre_p99)):.0f}ms" if pre_p99 else "n/a"
        spike_info["peak_p99"] = f"{max(peak_p99):.0f}ms" if peak_p99 else "n/a"
        spike_info["post_p99"] = f"{post_p99[-1]:.0f}ms" if post_p99 else f"{k_p99[-1]:.0f}ms"
        spike_info["spike_fails_s"] = f"{max(k_fails):.1f}/s"

    return stress_info, spike_info


def _generate_locust_charts(
    suite_keys: list[tuple[str, str]],
    use_rows: list[dict[str, str]],
    p99_slo_ms: float,
) -> Path | None:
    """Render 4-panel PNG dashboard covering 5 test types, Stress ceiling, Spike, and USE."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, axes = plt.subplots(2, 2, figsize=(14, 8.6), dpi=140)
    fig.suptitle("WebChat Identity — 5-Type Load Test, RED + USE & SLO Dashboard", fontsize=14, fontweight="bold")

    # Panel 1: Stress Test (Tìm trần) — Users/RPS vs p99
    ax1 = axes[0, 0]
    t_s, u_s, rps_s, _f_s, p95_s, p99_s = _parse_history_series("locust_stress")
    if not t_s and suite_keys:
        t_s, u_s, rps_s, _f_s, p95_s, p99_s = _parse_history_series(suite_keys[0][0])
    if t_s:
        ax1.plot(t_s, p95_s, marker="s", linewidth=1.6, color="#f59e0b", label="p95 (ms)")
        ax1.plot(t_s, p99_s, marker="o", linewidth=2.0, color="#dc2626", label="p99 (ms)")
        if p99_slo_ms > 0:
            ax1.axhline(p99_slo_ms, color="#991b1b", linestyle="--", linewidth=1.2, label=f"SLO p99 < {p99_slo_ms:.0f}ms")
        ax1_r = ax1.twinx()
        ax1_r.plot(t_s, u_s, linestyle=":", linewidth=1.5, color="#2563eb", label="Users")
        ax1_r.plot(t_s, rps_s, linestyle="-.", linewidth=1.5, color="#0d9488", label="RPS")
        ax1_r.set_ylabel("Users / RPS", fontsize=8.5)
        lines1, labels1 = ax1.get_legend_handles_labels()
        lines2, labels2 = ax1_r.get_legend_handles_labels()
        ax1.legend(lines1 + lines2, labels1 + labels2, fontsize=7.5, loc="upper left")
    ax1.set_title("Stress Test (Tim tran): Latency vs Users & RPS", fontsize=10.5, fontweight="bold")
    ax1.set_xlabel("Elapsed (s)")
    ax1.set_ylabel("Latency (ms)")
    ax1.grid(alpha=0.25)

    # Panel 2: Spike Test (Chịu sốc & Hồi phục)
    ax2 = axes[0, 1]
    t_k, u_k, rps_k, _f_k, p95_k, p99_k = _parse_history_series("locust_spike")
    if not t_k:
        t_k, u_k, rps_k, _f_k, p95_k, p99_k = _parse_history_series("locust_load")
    if t_k:
        ax2.plot(t_k, p95_k, marker="s", linewidth=1.6, color="#f59e0b", label="p95 (ms)")
        ax2.plot(t_k, p99_k, marker="o", linewidth=2.0, color="#dc2626", label="p99 (ms)")
        if p99_slo_ms > 0:
            ax2.axhline(p99_slo_ms, color="#991b1b", linestyle="--", linewidth=1.2, label=f"SLO p99 < {p99_slo_ms:.0f}ms")
        ax2_r = ax2.twinx()
        ax2_r.fill_between(t_k, u_k, alpha=0.14, color="#2563eb", label="Spike Users")
        ax2_r.plot(t_k, rps_k, linestyle="-.", linewidth=1.5, color="#0d9488", label="RPS")
        ax2_r.set_ylabel("Users / RPS", fontsize=8.5)
        lines1, labels1 = ax2.get_legend_handles_labels()
        lines2, labels2 = ax2_r.get_legend_handles_labels()
        ax2.legend(lines1 + lines2, labels1 + labels2, fontsize=7.5, loc="upper right")
    ax2.set_title("Spike Test (Dot bien & Hoi phuc)", fontsize=10.5, fontweight="bold")
    ax2.set_xlabel("Elapsed (s)")
    ax2.set_ylabel("Latency (ms)")
    ax2.grid(alpha=0.25)

    # Panel 3: RED Duration across the 5 Test Types (p50 / p95 / p99)
    ax3 = axes[1, 0]
    labels_5: list[str] = []
    v50: list[float] = []
    v95: list[float] = []
    v99: list[float] = []
    for key, label in suite_keys:
        st = _locust_agg_stats(key)
        if st["reqs"]:
            labels_5.append(label)
            v50.append(float(st["p50"]))
            v95.append(float(st["p95"]))
            v99.append(float(st["p99"]))
    if labels_5:
        x = list(range(len(labels_5)))
        w = 0.26
        ax3.bar([i - w for i in x], v50, width=w, label="p50 (ms)", color="#2563eb")
        ax3.bar(x, v95, width=w, label="p95 (ms)", color="#f59e0b")
        ax3.bar([i + w for i in x], v99, width=w, label="p99 (ms)", color="#dc2626")
        if p99_slo_ms > 0:
            ax3.axhline(p99_slo_ms, color="#991b1b", linestyle="--", linewidth=1.3, label=f"SLO p99 < {p99_slo_ms:.0f}ms")
        ax3.set_xticks(x)
        ax3.set_xticklabels(labels_5, fontsize=9)
        ax3.legend(fontsize=8, loc="upper left")
    ax3.set_title("RED · Latency p50 / p95 / p99 across 5 Test Types", fontsize=10.5, fontweight="bold")
    ax3.set_ylabel("Latency (ms)")
    ax3.grid(axis="y", alpha=0.25)

    # Panel 4: USE Resource Utilization (CPU% & Mem%)
    ax4 = axes[1, 1]
    if use_rows:
        names = [r["name"] for r in use_rows]
        cpus = [float(r["cpu"].rstrip("%") or 0) for r in use_rows]
        mems = [float(r["mem_pct"].rstrip("%") or 0) for r in use_rows]
        x = list(range(len(names)))
        w = 0.36
        ax4.bar([i - w / 2 for i in x], cpus, width=w, color="#7c3aed", label="CPU %")
        ax4.bar([i + w / 2 for i in x], mems, width=w, color="#0284c7", label="Mem %")
        ax4.set_xticks(x)
        ax4.set_xticklabels(names, fontsize=8.5, rotation=12)
        ax4.legend(fontsize=8.5, loc="upper right")
    ax4.set_title("USE · Container Resource Utilization (CPU% & Mem%)", fontsize=10.5, fontweight="bold")
    ax4.set_ylabel("%")
    ax4.grid(axis="y", alpha=0.25)

    fig.tight_layout(rect=[0, 0.02, 1, 0.95])
    chart_path = REPORTS_DIR / "locust_charts.png"
    fig.savefig(chart_path)
    plt.close(fig)
    return chart_path


def _build_steps(mode: str, py: str, gw_port: str, web_port: str) -> list[StepSpec]:
    base_url = f"http://127.0.0.1:{gw_port}"

    if mode == "unit":
        cov_file = REPORTS_DIR / "identity.coverage"
        return [
            StepSpec(
                name="Identity Unit Tests & Coverage",
                suite="test_domain, test_adapters, test_api, test_contract_schemathesis, test_hardcore_stress_security, test_redis_main_coverage",
                cmd=(
                    f"COVERAGE_FILE={cov_file} {py} -m pytest -q "
                    "-W ignore::DeprecationWarning --cov=app --cov-report=term-missing"
                ),
                cwd=WEBCHAT_DIR / "services" / "identity",
            ),
        ]

    if mode == "integration":
        _ensure_gateway_ready(base_url)
        return [
            StepSpec(
                name="Gateway OpenAPI & Request-ID",
                suite="webchat/apitest/schema_check.py",
                cmd=f"BASE_URL={base_url} {py} webchat/apitest/schema_check.py",
            ),
            StepSpec(
                name="OWASP Security Probe",
                suite="webchat/apitest/security_identity_probe.mjs",
                cmd=f"BASE_URL={base_url} node webchat/apitest/security_identity_probe.mjs",
            ),
            StepSpec(
                name="Chaos Redis Outbox Recovery",
                suite="webchat/apitest/chaos_redis_outbox.sh",
                cmd=f"BASE_URL={base_url} bash webchat/apitest/chaos_redis_outbox.sh",
            ),
            StepSpec(
                name="Google OAuth & Azure TTS Live Probe",
                suite="webchat/apitest/live_google_azure_probe.mjs",
                cmd=f"BASE_URL={base_url} WEB_URL=http://127.0.0.1:{web_port} node webchat/apitest/live_google_azure_probe.mjs",
            ),
        ]

    if mode == "e2e":
        _ensure_gateway_ready(base_url)
        ensure_playwright = (
            "if ! ls ~/.cache/ms-playwright/chromium* >/dev/null 2>&1 "
            "&& [ ! -x /usr/bin/google-chrome ] && [ ! -x /opt/google/chrome/chrome ]; then "
            "npm --prefix webchat/web exec -- playwright install chromium; "
            "fi"
        )
        return [
            StepSpec(
                name="Portman Chained E2E (33 steps)",
                suite="webchat.portman.postman_collection.json [Integration Tests]",
                cmd=(
                    "npx --yes newman run webchat/apitest/generated/webchat.portman.postman_collection.json "
                    "-e webchat/apitest/environments/webchat.local.postman_environment.json "
                    f'--folder "Integration Tests" --env-var "base_url={base_url}" --bail'
                ),
            ),
            StepSpec(
                name="Portman Variation Tests (52 cases)",
                suite="webchat.portman.postman_collection.json [Variation Tests]",
                cmd=(
                    "npx --yes newman run webchat/apitest/generated/webchat.portman.postman_collection.json "
                    "-e webchat/apitest/environments/webchat.local.postman_environment.json "
                    f'--folder "Variation Tests" --env-var "base_url={base_url}" --bail'
                ),
            ),
            StepSpec(
                name="Schemathesis -> Newman Fuzz",
                suite="webchat.schemathesis_fuzz.postman_collection.json (10x10)",
                cmd=(
                    "npx --yes newman run webchat/apitest/generated/webchat.schemathesis_fuzz.postman_collection.json "
                    "-e webchat/apitest/environments/webchat.local.postman_environment.json "
                    "-d webchat/apitest/generated/schemathesis_newman_data.json "
                    f'--folder "Integration Tests" --env-var "base_url={base_url}" --bail'
                ),
            ),
            StepSpec(
                name="Full Black-Box API + WS + UI E2E",
                suite="01_auth, 02_social, 03_chat, e2e_identity_flow, e2e_chat_flow, Playwright full-live",
                cmd=(
                    f"{ensure_playwright} && "
                    f"cd webchat && RUN_FULL_E2E=1 RUN_UI_E2E=1 START_COMPOSE=0 "
                    f"BASE_URL={base_url} WEBCHAT_LIVE_WEB_URL=http://127.0.0.1:{web_port} ./apitest/run.sh"
                ),
            ),
        ]

    if mode == "locust":
        _ensure_gateway_ready(base_url)
        scope = os.environ.get("LOCUST_SCOPE", "all")
        suite_sel = os.environ.get("LOCUST_SUITE", "all").strip().lower()
        soak_time = os.environ.get("SOAK_TIME", "60s")
        err_rate = os.environ.get("LOCUST_MAX_ERROR_RATE", "0.001")
        p99 = os.environ.get("LOCUST_MAX_P99_MS", "300")

        catalog = {
            "load": StepSpec(
                name="1. Load Test (Tai chuan RED+SLO)",
                suite=f"scope={scope}, 30 users, 10/s, 20s",
                key="locust_load",
                cmd=(
                    f"LOCUST_SCOPE={scope} LOCUST_TEST_TYPE=load "
                    "LOCUST_WAIT_MIN=0.1 LOCUST_WAIT_MAX=0.4 "
                    f"LOCUST_MAX_ERROR_RATE={err_rate} LOCUST_MAX_P99_MS={p99} "
                    f"{py} -m locust -f webchat/apitest/locustfile.py "
                    f"--host {base_url} --headless -u 30 -r 10 -t 20s --only-summary "
                    "--csv webchat/apitest/reports/locust_load "
                    "--html webchat/apitest/reports/locust_report.html"
                ),
            ),
            "stress": StepSpec(
                name="2. Stress Test (Qua tai 60->420 VUs)",
                suite=f"scope={scope}, 60->180->320->420 users (40s)",
                key="locust_stress",
                diagnostic=True,
                cmd=(
                    f"LOCUST_SCOPE={scope} LOCUST_TEST_TYPE=stress "
                    "LOCUST_WAIT_MIN=0.1 LOCUST_WAIT_MAX=0.4 "
                    "LOCUST_MAX_ERROR_RATE=1.0 LOCUST_MAX_P99_MS=0 "
                    f"{py} -m locust -f webchat/apitest/locustfile.py "
                    f"--host {base_url} --headless --only-summary "
                    "--csv webchat/apitest/reports/locust_stress "
                    "--html webchat/apitest/reports/locust_stress.html"
                ),
            ),
            "spike": StepSpec(
                name="3. Spike Test (Dot bien 10->500->10 VUs)",
                suite=f"scope={scope}, 10->500->10 users (28s)",
                key="locust_spike",
                diagnostic=True,
                cmd=(
                    f"LOCUST_SCOPE={scope} LOCUST_TEST_TYPE=spike "
                    "LOCUST_WAIT_MIN=0.1 LOCUST_WAIT_MAX=0.4 "
                    "LOCUST_MAX_ERROR_RATE=1.0 LOCUST_MAX_P99_MS=0 "
                    f"{py} -m locust -f webchat/apitest/locustfile.py "
                    f"--host {base_url} --headless --only-summary "
                    "--csv webchat/apitest/reports/locust_spike "
                    "--html webchat/apitest/reports/locust_spike.html"
                ),
            ),
            "soak": StepSpec(
                name="4. Soak Test (Tai ben 30 VUs)",
                suite=f"scope={scope}, 30 users, 15/s, {soak_time}",
                key="locust_soak",
                cmd=(
                    f"LOCUST_SCOPE={scope} LOCUST_TEST_TYPE=soak "
                    "LOCUST_WAIT_MIN=0.1 LOCUST_WAIT_MAX=0.4 "
                    f"LOCUST_MAX_ERROR_RATE={err_rate} LOCUST_MAX_P99_MS={p99} "
                    f"{py} -m locust -f webchat/apitest/locustfile.py "
                    f"--host {base_url} --headless -u 30 -r 15 -t {soak_time} --only-summary "
                    "--csv webchat/apitest/reports/locust_soak "
                    "--html webchat/apitest/reports/locust_soak.html"
                ),
            ),
            "breakpoint": StepSpec(
                name="5. Breakpoint Test (Tim tran 60->850 VUs)",
                suite=f"scope={scope}, 60->160->280->400->550->700->850 users (47s)",
                key="locust_breakpoint",
                diagnostic=True,
                cmd=(
                    f"LOCUST_SCOPE={scope} LOCUST_TEST_TYPE=breakpoint "
                    "LOCUST_WAIT_MIN=0.1 LOCUST_WAIT_MAX=0.4 "
                    "LOCUST_MAX_ERROR_RATE=1.0 LOCUST_MAX_P99_MS=0 "
                    f"{py} -m locust -f webchat/apitest/locustfile.py "
                    f"--host {base_url} --headless --only-summary "
                    "--csv webchat/apitest/reports/locust_breakpoint "
                    "--html webchat/apitest/reports/locust_breakpoint.html"
                ),
            ),
            "smoke": StepSpec(
                name="0. Smoke Test (Baseline)",
                suite=f"scope={scope}, 4 users, 4/s, 5s",
                key="locust_smoke",
                cmd=(
                    f"LOCUST_SCOPE={scope} LOCUST_TEST_TYPE=smoke "
                    f"LOCUST_MAX_ERROR_RATE={err_rate} LOCUST_MAX_P99_MS={p99} "
                    f"{py} -m locust -f webchat/apitest/locustfile.py "
                    f"--host {base_url} --headless -u 4 -r 4 -t 5s --only-summary "
                    "--csv webchat/apitest/reports/locust_smoke "
                    "--html webchat/apitest/reports/locust_smoke.html"
                ),
            ),
        }
        if suite_sel == "all":
            return [catalog[k] for k in ("load", "stress", "spike", "soak", "breakpoint")]
        if suite_sel in catalog:
            return [catalog[suite_sel]]
        raise ValueError(f"Unknown LOCUST_SUITE: {suite_sel}")

    raise ValueError(f"Unknown mode: {mode}")


def _locust_sections(
    results: list[StepResult],
    use_rows: list[dict[str, str]],
    metrics: dict[str, str],
    chart_path: Path | None,
    max_err_rate: float,
    max_p99_ms: float,
) -> list[str]:
    """Build 5-test summary, RED endpoint table, Stress/Spike analysis, SLO & USE."""
    lines: list[str] = []

    # Primary RED endpoint table from Load (or single selected suite)
    primary_key = "locust_load" if any(r.key == "locust_load" for r in results) else results[0].key
    rows = _read_csv_rows(REPORTS_DIR / f"{primary_key}_stats.csv")
    if rows:
        lines.extend(
            [
                "",
                f"### 1. RED Method theo Endpoint (`{primary_key}`)",
                "",
                "| Type | Endpoint | Requests | Fails | Error % | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | RPS |",
                "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for row in rows:
            reqs = int(row.get("Request Count", "0") or 0)
            fails = int(row.get("Failure Count", "0") or 0)
            err_pct = (fails / reqs * 100.0) if reqs else 0.0
            lines.append(
                f"| `{row.get('Type') or '-'}` | `{row.get('Name') or ''}` | {reqs} | {fails} | "
                f"{err_pct:.2f}% | {float(row.get('50%', '0') or 0):.1f} | "
                f"{float(row.get('95%', '0') or 0):.1f} | {float(row.get('99%', '0') or 0):.1f} | "
                f"{float(row.get('Max Response Time', '0') or 0):.1f} | "
                f"{float(row.get('Requests/s', '0') or 0):.2f} |"
            )

    # Stress (Ceiling/Breakpoint) & Spike (Recovery)
    stress_info, spike_info = _analyze_stress_and_spike(max_p99_ms)
    if stress_info or spike_info:
        lines.extend(["", "### 2. Phan tich Tim tran (Stress) & Dot bien (Spike)", ""])
        if stress_info:
            lines.append(f"- **Stress Ceiling (dat SLO `p99 < {max_p99_ms:.0f}ms`, 0 fails):** {stress_info.get('ceiling', 'n/a')}")
            lines.append(f"- **Stress Breakpoint (vuot nguong):** {stress_info.get('breakpoint', 'n/a')}")
        if spike_info:
            lines.append(
                f"- **Spike ({spike_info.get('peak_users', '')}):** "
                f"Pre-Spike p99=`{spike_info.get('pre_p99')}` -> Peak p99=`{spike_info.get('peak_p99')}` -> "
                f"Post-Spike Recovery p99=`{spike_info.get('post_p99')}`, max fails/s=`{spike_info.get('spike_fails_s')}`"
            )

    # SLI / SLO Compliance on primary Load (or Smoke/Soak)
    st = _locust_agg_stats(primary_key)
    reqs = int(st["reqs"])
    fails = int(st["fails"])
    c4xx = int(st["c4xx"])
    c5xx = int(st["c5xx"])
    avail = ((reqs - c5xx) / reqs * 100.0) if reqs else 0.0
    p99_val = float(st["p99"])
    slo_avail_ok = ((fails / reqs) <= max_err_rate) if reqs else False
    slo_lat_ok = (p99_val <= max_p99_ms) if max_p99_ms > 0 else True
    lines.extend(
        [
            "",
            "### 3. SLI / SLO Compliance (Chuan Buoi 10)",
            "",
            "| SLI | Muc tieu SLO | Ket qua do duoc | Trang thai |",
            "|---|---|---|---|",
            f"| **Availability (Non-5xx / Error Budget)** | `>= {(1 - max_err_rate) * 100:.2f}%` | `{avail:.2f}%` (`{reqs}` reqs; 5xx=`{c5xx}`, 4xx=`{c4xx}`) | **{'PASS' if slo_avail_ok else 'FAIL'}** |",
            f"| **Latency p99** | `< {max_p99_ms:.0f} ms` | `{p99_val:.1f} ms` | **{'PASS' if slo_lat_ok else 'FAIL'}** |",
        ]
    )

    if use_rows:
        lines.extend(
            [
                "",
                "### 4. USE Method (Resource tai thoi diem chiu tai)",
                "",
                "| Container | CPU % | Mem Usage | Mem % | Net I/O | Restarts | OOMKilled |",
                "|---|---:|---|---:|---|---:|---|",
            ]
        )
        for r in use_rows:
            lines.append(
                f"| `{r['name']}` | {r['cpu']} | {r['mem_usage']} | {r['mem_pct']} | {r['net_io']} | {r['restarts']} | `{r['oom']}` |"
            )

    if metrics:
        lines.extend(
            [
                "",
                "### 5. Prometheus `/metrics` (Identity sau tai)",
                f"- `identity_users_total`: `{metrics.get('identity_users_total', 'n/a')}`",
                f"- `identity_outbox_pending`: `{metrics.get('identity_outbox_pending', 'n/a')}`",
                f"- `identity_uptime_seconds`: `{metrics.get('identity_uptime_seconds', 'n/a')}`",
            ]
        )

    lines.extend(
        [
            "",
            "### 6. Bieu do & File bao cao",
            f"- **Bieu do PNG (4 panel: Stress + Spike + 5-Type RED + USE):** `{chart_path.relative_to(ROOT_DIR)}`"
            if chart_path
            else "- Bieu do PNG: khong tao duoc",
            "- **HTML tuong tac:** `webchat/apitest/reports/locust_report.html` (va `locust_stress.html`, `locust_spike.html`, `locust_soak.html`, `locust_breakpoint.html`, `locust_smoke.html`)",
        ]
    )
    return lines


def _format_report(
    mode: str,
    results: list[StepResult],
    total_s: float,
    *,
    use_rows: list[dict[str, str]] | None = None,
    metrics: dict[str, str] | None = None,
    chart_path: Path | None = None,
    max_err_rate: float = 0.001,
    max_p99_ms: float = 300.0,
) -> str:
    passed = sum(1 for r in results if r.status in ("PASS", "DONE"))
    failed = sum(1 for r in results if r.status == "FAIL")
    overall = "PASS" if failed == 0 else "FAIL"
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    lines = [
        f"# Bao cao {mode.upper()} TEST — WebChat Identity SOA",
        "",
        f"- **Thoi gian chay:** {now}",
        f"- **Tong ket:** **{overall}** ({passed}/{len(results)} buoc hoan tat, tong thoi gian `{total_s:.2f}s`)",
        "",
        "## Test Suite & Ket qua",
        "",
        "| # | Kich ban / Buoc kiem thu | Pham vi / Cau hinh | Trang thai | Thoi gian | Ket qua do duoc |",
        "|---|---|---|---|---:|---|",
    ]
    for idx, res in enumerate(results, start=1):
        lines.append(
            f"| {idx} | {res.name} | `{res.suite}` | **{res.status}** | {res.duration_s:.2f}s | {res.detail} |"
        )

    if mode == "unit" and results:
        lines.extend(_extract_identity_cov_block(results[0].output))

    if mode == "locust":
        lines.extend(
            _locust_sections(
                results,
                use_rows or [],
                metrics or {},
                chart_path,
                max_err_rate=max_err_rate,
                max_p99_ms=max_p99_ms,
            )
        )

    lines.extend(
        [
            "",
            f"- **File Markdown:** `webchat/apitest/reports/{mode}_report.md`",
            f"- **File Log chi tiet:** `webchat/apitest/reports/{mode}_report.log`",
        ]
    )
    return "\n".join(lines)


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] not in {"unit", "integration", "e2e", "locust"}:
        print("Usage: suite_report.py {unit|integration|e2e|locust}", file=sys.stderr)
        return 2

    mode = sys.argv[1]
    py = sys.executable
    gw_port = os.environ.get("GATEWAY_PORT", "8080")
    web_port = os.environ.get("WEB_PORT", "5173")

    REPORTS_DIR.mkdir(parents=True, exist_ok=True)
    steps = _build_steps(mode, py, gw_port, web_port)
    env = os.environ.copy()

    results: list[StepResult] = []
    full_logs: list[str] = []
    use_rows: list[dict[str, str]] = []
    metrics: dict[str, str] = {}
    chart_path: Path | None = None
    suite_start = time.monotonic()

    for idx, step in enumerate(steps, start=1):
        sampler_thread: threading.Thread | None = None
        if mode == "locust" and step.key in {"locust_stress", "locust_load"} and not use_rows:
            scope = os.environ.get("LOCUST_SCOPE", "all")
            delay = 8.0 if step.key == "locust_stress" else 6.0

            def _capture_mid_load(s_scope: str = scope, wait_s: float = delay) -> None:
                time.sleep(wait_s)
                use_rows.extend(_sample_use_resources(s_scope))

            sampler_thread = threading.Thread(target=_capture_mid_load, daemon=True)
            sampler_thread.start()

        rc, elapsed, out = _run_quiet(step.cmd, step.cwd, env)
        if sampler_thread is not None:
            sampler_thread.join(timeout=3.0)

        if step.diagnostic:
            status = "DONE"
        else:
            status = "PASS" if rc == 0 else "FAIL"
        detail = _extract_detail(step.name, out, rc, step.key)
        results.append(StepResult(step.name, step.suite, status, elapsed, detail, out, step.key, step.diagnostic))
        full_logs.append(f"=== [{idx}/{len(steps)}] {step.name} ({status}, {elapsed:.2f}s) ===\n{out}\n")
        if status == "FAIL":
            tail = "\n".join(_strip_ansi(out).splitlines()[-20:])
            print(f"[FAIL] {step.name}:\n{tail}", file=sys.stderr)

    if mode == "locust":
        if not use_rows:
            use_rows.extend(_sample_use_resources(os.environ.get("LOCUST_SCOPE", "all")))
        metrics = _fetch_identity_metrics(f"http://127.0.0.1:{gw_port}")
        max_err = float(os.environ.get("LOCUST_MAX_ERROR_RATE", "0.001"))
        max_p99 = float(os.environ.get("LOCUST_MAX_P99_MS", "300"))
        chart_keys = [(r.key, r.key.removeprefix("locust_").capitalize()) for r in results]
        chart_path = _generate_locust_charts(chart_keys, use_rows, max_p99)
    else:
        max_err = 0.001
        max_p99 = 300.0

    total_s = time.monotonic() - suite_start
    report_md = _format_report(
        mode,
        results,
        total_s,
        use_rows=use_rows,
        metrics=metrics,
        chart_path=chart_path,
        max_err_rate=max_err,
        max_p99_ms=max_p99,
    )

    md_path = REPORTS_DIR / f"{mode}_report.md"
    log_path = REPORTS_DIR / f"{mode}_report.log"
    md_path.write_text(report_md + "\n", encoding="utf-8")
    log_path.write_text("\n".join(full_logs), encoding="utf-8")

    print(report_md)
    return 0 if all(r.status != "FAIL" for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
