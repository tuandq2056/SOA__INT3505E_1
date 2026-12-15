"""WebChat T15. Run: python docs/report/Tuan15/ve_metrics.py (matplotlib + numpy)."""

import json
import re
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib import font_manager
from matplotlib.backends.backend_pdf import PdfPages
from matplotlib.lines import Line2D
from matplotlib.patches import Rectangle

HERE = Path(__file__).resolve().parent
DATA = HERE / "Minh_chung"
OUT = HERE / "Bieu_do"
OUT.mkdir(exist_ok=True)
NAVY, GRAY, TEAL, BLUE = "#102D46", "#465F74", "#00796F", "#3157B7"
ORANGE, LIGHT, GRID, WHITE = "#B94222", "#EEF4F7", "#D6E1E8", "#FFFFFF"
FONT = (
    "Segoe UI"
    if any(f.name == "Segoe UI" for f in font_manager.fontManager.ttflist)
    else "DejaVu Sans"
)
plt.rcParams.update(
    {
        "font.family": FONT,
        "font.size": 14,
        "text.color": NAVY,
        "axes.labelcolor": GRAY,
        "xtick.color": GRAY,
        "ytick.color": GRAY,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.spines.left": False,
        "axes.spines.bottom": False,
        "pdf.fonttype": 42,
        "figure.facecolor": WHITE,
    }
)


def read(path):
    return path.read_text(encoding="utf-8-sig")


def num(n, digits=0):
    val = Decimal(str(n)).quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP)
    return f"{val:,.{digits}f}".translate(str.maketrans(".,", ",."))


def label(fig, x, y, text, size=14, color=NAVY, bold=False, align="left", **kwargs):
    return fig.text(
        x,
        y,
        text,
        fontsize=size,
        color=color,
        ha=align,
        va="center",
        weight="bold" if bold else "normal",
        **kwargs,
    )


def rect(fig, x, y, w, h, color):
    fig.add_artist(Rectangle((x, y), w, h, color=color, lw=0, transform=fig.transFigure, zorder=-1))


def canvas(index, topic, title, sub, source, old=False):
    f = plt.figure(figsize=(16, 9))
    accent = ORANGE if old else TEAL
    rect(f, 0.049, 0.918, 0.006, 0.036, accent)
    label(
        f, 0.066, 0.937, f"WEBCHAT    /    NHÓM 09      •      {topic.upper()}", 12.3, accent, True
    )
    version = "SỐ LIỆU LỊCH SỬ    /    9cbb14d" if old else f"{date}    /    {commit}"
    label(f, 0.95, 0.937, version, 12.3, accent, True, "right")
    label(f, 0.048, 0.845, title, 29, NAVY, True)
    label(f, 0.05, 0.772, sub, 15, GRAY)
    rect(f, 0.05, 0.091, 0.90, 0.0016, GRID)
    label(f, 0.05, 0.051, source, 11.2, GRAY)
    label(
        f,
        0.95,
        0.051,
        f"INT3505E_1     /     TUẦN 15     /     {index:02}",
        11.3,
        NAVY,
        True,
        "right",
    )
    return f


def save(f, name, pdf):
    f.savefig(OUT / f"{name}.png", dpi=160, metadata={"Title": name, "Author": "WebChat | Nhóm 9"})
    pdf.savefig(f)
    plt.close(f)


def note(f, text):
    rect(f, 0.05, 0.121, 0.9, 0.079, LIGHT)
    rect(f, 0.05, 0.121, 0.004, 0.079, TEAL)
    label(f, 0.069, 0.162, text, 13.7, NAVY, True)


def axis(f, bounds, limit, ticks, unit=""):
    ax = f.add_axes(bounds)
    ax.set_axisbelow(True)
    ax.set_xlim(0, limit)
    ax.set_xticks(ticks, [num(i) + unit for i in ticks])
    ax.grid(axis="x", color=GRID, lw=0.85)
    ax.tick_params(length=0, pad=9, labelsize=12)
    ax.set_yticks([])
    return ax


def stats(f, items, top=0.703, bottom=0.55):
    w = 0.9 / len(items)
    for i, (value, desc, color) in enumerate(items):
        x = 0.05 + w * i
        rect(f, x, bottom, w - 0.007 if i + 1 < len(items) else w, top - bottom, LIGHT)
        label(f, x + 0.018, bottom + (top - bottom) * 0.65, value, 25, color, True)
        label(f, x + 0.018, bottom + (top - bottom) * 0.26, desc, 13, GRAY)


def load_latency(row):
    arr = np.loadtxt(DATA / f"latency_{row['vu']}vu.csv", delimiter=",", skiprows=1)
    samples = np.sort(arr[arr[:, 1] == 200, 0])
    assert len(arr) == row["requests"] and len(arr) - len(samples) == row["errors"]
    for q in (50, 95, 99):
        estimate = samples[int(np.ceil(q * len(samples) / 100)) - 1]
        assert abs(estimate - row[f"p{q}_ms"]) < 0.001
    return samples


measured = json.loads(read(DATA / "identity_run.json"))
date = ".".join(reversed(measured["date"][:10].split("-")))
commit = measured["commit"][:7]
lo, hi = measured["metrics"]
samples = [load_latency(r) for r in (lo, hi)]
coverage = {}
for line in read(DATA / "coverage.txt").splitlines():
    m = re.match(r"(\S+)\s+(\d+)\s+(\d+)\s+(\d+)%", line)
    if m:
        coverage[m[1].replace("\\", "/")] = tuple(map(int, m.groups()[1:]))
total, missed, rounded = coverage.pop("TOTAL")
assert (
    sum(x[0] for x in coverage.values()) == total and sum(x[1] for x in coverage.values()) == missed
)
identity_log = read(DATA / "identity.txt")
web_log = read(DATA / "web.txt")
passed, seconds = re.search(r"(\d+) passed, .*?in ([\d.]+)s", identity_log).groups()
web, webtotal = re.search(r"Tests\s+(\d+) passed \((\d+)\)", web_log).groups()
web_time = re.search(r"Duration\s+([\d.]+)s", web_log)[1]
webfiles = re.search(r"Test Files\s+(\d+) passed", web_log)[1]
assert web == webtotal and not re.search(r"\d+ (failed|errors?)", identity_log)
tests = int(web) + int(passed)


def overview(pdf):
    f = canvas(
        1,
        "Kiểm thử tự động",
        f"Cả {tests} ca kiểm thử Identity và Web đều đạt",
        "Kết quả chạy pytest và Vitest trên cùng phiên bản mã nguồn. Độ phủ được đo riêng cho Identity.",
        "Nguồn   •   Minh_chung/identity.txt, web.txt và coverage.txt    |    Chỉ tính hai bộ kiểm thử chạy lại.",
    )
    stats(
        f,
        [
            (f"{tests} / {tests}", "Ca kiểm thử đạt", TEAL),
            ("0", "Ca thất bại", NAVY),
            (f"{rounded}%", "Độ phủ câu lệnh Identity", BLUE),
        ],
    )
    label(f, 0.05, 0.475, "Số ca đạt theo bộ kiểm thử", 17, NAVY, True)
    label(f, 0.945, 0.475, "Thời gian chạy", 13, GRAY, True, "right")
    for y, name, count, time, col in [
        (0.386, "Identity  ·  pytest", int(passed), seconds, TEAL),
        (0.276, "Web  ·  Vitest", int(web), web_time, BLUE),
    ]:
        label(f, 0.05, y, name, 15, NAVY, True)
        length = 0.445 * count / max(int(passed), int(web))
        rect(f, 0.235, y - 0.025, length, 0.05, col)
        label(f, 0.247 + length, y, f"{count}/{count}", 14.5, col, True)
        label(f, 0.945, y, num(time, 2) + " giây", 15, NAVY, True, "right")
    note(
        f,
        f"Web có {webfiles} tệp kiểm thử. Identity đã thực thi {num(total - missed)} trong {num(total)} câu lệnh của ứng dụng.",
    )
    save(f, "01_Ket_qua_kiem_thu", pdf)


def missing(pdf):
    f = canvas(
        2,
        "Coverage.py  /  Identity",
        f"{missed} câu lệnh chưa được kiểm thử trong Identity",
        f"Đã thực thi {num(total - missed)}/{num(total)} câu lệnh ({num(100 * (total - missed) / total, 2)}%). Biểu đồ chỉ liệt kê các tệp còn câu lệnh chưa chạy.",
        "Nguồn   •   Minh_chung/coverage.txt    |    Độ phủ câu lệnh theo tệp, làm tròn đến phần trăm. Không đo độ phủ nhánh.",
    )
    rows = sorted([(Path(k).name, v) for k, v in coverage.items() if v[1]], key=lambda r: -r[1][1])
    for x, t, ha in [
        (0.05, "Tệp mã nguồn", "left"),
        (0.32, "Số câu lệnh chưa chạy", "left"),
        (0.82, "Tổng lệnh", "right"),
        (0.945, "Độ phủ", "right"),
    ]:
        label(f, x, 0.676, t, 13, GRAY, True, ha)
    for i, (key, (n, m, c)) in enumerate(rows):
        y = 0.602 - i * 0.066
        color = ORANGE if i < 2 else BLUE
        label(f, 0.05, y, key, 14.2, NAVY, True)
        width = 0.348 * m / rows[0][1][1]
        rect(f, 0.32, y - 0.016, width, 0.032, color)
        label(f, 0.331 + width, y, str(m), 14.2, color, True)
        label(f, 0.82, y, str(n), 14.2, GRAY, False, "right")
        label(f, 0.945, y, f"{c}%", 14.2, NAVY, True, "right")
    focus = sum(r[1][1] for r in rows[:2])
    note(
        f,
        f"{rows[0][0]} và {rows[1][0]} chiếm {focus}/{missed} câu lệnh chưa chạy ({num(100 * focus / missed, 1)}%).",
    )
    save(f, "02_Do_phu_Identity", pdf)


def perf(pdf):
    f = canvas(
        3,
        "Hiệu năng  /  Identity",
        "Độ trễ và thông lượng khi tăng từ 1 lên 10 người dùng",
        "GET /api/v2/users/me    •    10 giây mỗi mức tải    •    HTTPX gọi trực tiếp ASGI, SQLite tạm, không qua gateway",
        "Nguồn   •   Minh_chung/identity_run.json và hai tệp latency_*vu.csv    |    VU là người dùng ảo. Chỉ đo API hồ sơ.",
    )
    total_req = lo["requests"] + hi["requests"]
    err = lo["errors"] + hi["errors"]
    rect(f, 0.595, 0.681, 0.019, 0.022, TEAL)
    label(f, 0.622, 0.694, "1 VU", 13, TEAL, True)
    rect(f, 0.704, 0.681, 0.019, 0.022, BLUE)
    label(f, 0.731, 0.694, "10 VU", 13, BLUE, True)
    label(f, 0.05, 0.694, "Độ trễ phản hồi thành công (ms)", 16, NAVY, True)
    ax = axis(f, [0.107, 0.288, 0.4, 0.342], 112, range(0, 101, 20))
    ax.set_ylim(-0.5, 2.5)
    ax.set_yticks([2, 1, 0], ["p50", "p95", "p99"], weight="bold", fontsize=14, color=NAVY)
    for d, col, shift in [(lo, TEAL, 0.17), (hi, BLUE, -0.17)]:
        for y, q in [(2, 50), (1, 95), (0, 99)]:
            val = d[f"p{q}_ms"]
            ax.barh(y + shift, val, 0.25, color=col)
            ax.text(val + 2, y + shift, num(val, 2), color=col, weight="bold", size=13, va="center")
    rect(f, 0.545, 0.24, 0.001, 0.405, GRID)
    label(f, 0.595, 0.596, "Thông lượng (yêu cầu/giây)", 15, NAVY, True)
    bx = axis(f, [0.595, 0.394, 0.351, 0.156], 351, [0, 100, 200, 300])
    bx.set_ylim(-0.5, 1.5)
    for i, d, col in [(1, lo, TEAL), (0, hi, BLUE)]:
        bx.barh(i, d["rps"], 0.48, color=col)
        bx.text(d["rps"] + 8, i, num(d["rps"], 2), color=col, weight="bold", size=14, va="center")
    label(
        f,
        0.595,
        0.273,
        f"{num(total_req)} yêu cầu   •   {err} lỗi   •   {num(100 * err / total_req, 2)}% lỗi",
        14,
        GRAY,
        True,
    )
    note(
        f,
        f"Thông lượng tăng {num((hi['rps'] / lo['rps'] - 1) * 100, 1)}%, trong khi p95 tăng từ {num(lo['p95_ms'], 2)} ms lên {num(hi['p95_ms'], 2)} ms, gấp {num(hi['p95_ms'] / lo['p95_ms'], 2)} lần.",
    )
    save(f, "03_Do_tre_va_thong_luong", pdf)


def distribution(pdf):
    f = canvas(
        4,
        "Phân bố độ trễ  /  Identity",
        "Bao nhiêu yêu cầu đọc hồ sơ hoàn thành trong 50 ms?",
        "Mỗi đường thể hiện tỷ lệ phản hồi 200 có thời gian xử lý không vượt quá mức trên trục ngang.",
        "Nguồn   •   Minh_chung/latency_1vu.csv và latency_10vu.csv    |    GET /api/v2/users/me, ASGI và SQLite, 10 giây mỗi mức.",
    )
    ax = axis(f, [0.105, 0.31, 0.575, 0.364], 130, range(0, 121, 20))
    ax.set_ylim(0, 104)
    ax.set_yticks([0, 25, 50, 75, 100], ["0%", "25%", "50%", "75%", "100%"])
    ax.grid(axis="y", color=GRID, lw=0.85)
    ax.set_xlabel("Thời gian phản hồi (ms)", size=13, labelpad=8)
    ax.axvline(50, color=GRAY, ls="--", lw=1.5)
    ax.text(52, 12, "50 ms", color=GRAY, size=13, weight="bold")
    for i, (s, c) in enumerate(zip(samples, [TEAL, BLUE])):
        percent = 100 * np.mean(s <= 50)
        ax.step(
            np.r_[0, s, 130],
            np.r_[0, np.arange(1, len(s) + 1) * 100 / len(s), 100],
            where="post",
            lw=2.8,
            color=c,
        )
        ax.scatter(50, percent, s=92, color=c, edgecolor=WHITE, lw=1.2, zorder=4)
        y = 0.598 - i * 0.205
        label(f, 0.731, y, f"{[1, 10][i]} VU    •    {num(len(s))} yêu cầu", 13, c, True)
        label(f, 0.731, y - 0.069, num(percent, 2) + "%", 24, c, True)
        label(f, 0.731, y - 0.126, "hoàn thành trong 50 ms", 12.5, GRAY)
    note(
        f,
        f"Với 10 VU, {num(sum(samples[1] > 50))} trong {num(len(samples[1]))} yêu cầu mất hơn 50 ms. Mốc 50 ms dùng để so sánh, chưa phải cam kết dịch vụ.",
    )
    save(f, "04_Phan_bo_do_tre", pdf)


def checks(pdf):
    cases = measured["checks"]
    expected = [401, 200, 200, 422, 200, 405, 204, 401, 200]
    assert [r["status"] for r in cases] == expected
    desc = [
        "Không có Bearer",
        "A đọc hồ sơ v1",
        "A đọc hồ sơ v2",
        "Tên chỉ có khoảng trắng",
        "Tên hợp lệ",
        "Kiểm tra phương thức",
        "A đăng xuất kèm Bearer",
        "A dùng lại JWT cũ",
        "B dùng JWT còn hạn",
    ]
    f = canvas(
        5,
        "Kiểm thử API  /  Identity",
        "9 phản hồi HTTP khớp với kết quả kỳ vọng",
        "Hai tài khoản thử nghiệm dùng chung ứng dụng Identity cô lập. Kho thu hồi phiên nằm trong bộ nhớ.",
        "Nguồn   •   Minh_chung/identity_run.json, mục checks    |    Phạm vi kiểm tra chỉ gồm Identity, chưa bao gồm Social và Chat.",
    )
    rect(f, 0.05, 0.636, 0.9, 0.062, NAVY)
    for x, t, ha in [
        (0.066, "Ca", "left"),
        (0.122, "Yêu cầu", "left"),
        (0.438, "Tình huống", "left"),
        (0.730, "Kỳ vọng", "center"),
        (0.826, "Thực tế", "center"),
        (0.908, "Kết luận", "center"),
    ]:
        label(f, x, 0.667, t, 12.8, WHITE, True, ha)
    for i, (r, e, detail) in enumerate(zip(cases, expected, desc)):
        y = 0.612 - 0.0448 * i
        rect(
            f,
            0.05,
            y - 0.0218,
            0.9,
            0.0436,
            "#DFF3EE" if i >= 6 else (LIGHT if i % 2 == 0 else "#FAFBFC"),
        )
        label(f, 0.066, y, f"{i + 1:02}", 12, GRAY, True)
        label(f, 0.122, y, r["method"] + "  " + r["path"], 12.4, NAVY, True)
        label(f, 0.438, y, detail, 12.4, NAVY)
        label(f, 0.73, y, str(e), 12.5, GRAY, False, "center")
        label(f, 0.826, y, str(r["status"]), 13, NAVY, True, "center")
        label(f, 0.908, y, "Đạt", 12.5, TEAL, True, "center")
    note(
        f,
        "Sau khi A đăng xuất, Identity từ chối JWT cũ của A (401). B vẫn đọc được hồ sơ của mình (200).",
    )
    save(f, "05_Kiem_thu_API_va_thu_hoi_JWT", pdf)


def locust(pdf):
    history = read(HERE.parent / "Test_Metrics_Report.md")
    matches = re.findall(
        r"\| \*\*(Load|Stress|Spike|Soak|Breakpoint)\*\* \("
        + r"\x60([^\x60]+) VUs\x60, ([\d.]+)s\) \| "
        r"\*\*([\d.]+) / ([\d.]+) / ([\d.]+) ms\*\* \| \x60(\d+)\x60 fails \| \*\*([\d.]+) RPS\*\*",
        history,
    )
    assert len(matches) == 5 and all(r[6] == "0" for r in matches)
    f = canvas(
        6,
        "Locust  /  Qua gateway",
        "Độ trễ p95 cao nhất khi tải tăng đột biến",
        "Tải hỗn hợp qua Identity, Social và Chat, gồm REST và WebSocket. Cả 5 kịch bản đều ghi nhận 0% lỗi.",
        "Nguồn   •   Test_Metrics_Report.md, mục 3    |    Docker trên Linux, Core i5-12450HX, RAM 19 GiB. Đây là các lượt đo ngắn.",
        True,
    )
    for x, t in [
        (0.05, "Kịch bản"),
        (0.20, "VU  /  thời lượng"),
        (0.398, "p95 (ms)"),
        (0.703, "Yêu cầu/giây"),
    ]:
        label(f, x, 0.677, t, 14.5, NAVY, True)
    rect(f, 0.05, 0.642, 0.9, 0.0015, GRID)
    for i, (name, vu, sec, _, p95, _, _, rps) in enumerate(matches):
        y = 0.592 - 0.081 * i
        label(f, 0.05, y, name, 14.5, NAVY, True)
        label(f, 0.20, y, vu + "  /  " + num(sec, 1) + " s", 12.5, GRAY)
        for x, val, scale, col in [
            (0.398, float(p95), 0.207 / 560, ORANGE if name == "Spike" else BLUE),
            (0.703, float(rps), 0.175 / 390, TEAL),
        ]:
            rect(f, x, y - 0.018, val * scale, 0.036, col)
            label(f, x + val * scale + 0.009, y, num(val, 1), 13.2, col, True)
    note(
        f,
        "Khi tải tăng đột biến, p95 cao gấp 19 lần tải đều. Đây là số liệu tổng hợp, chưa tách riêng thời gian gửi tin đến ACK.",
    )
    save(f, "06_Locust_lich_su", pdf)


def integration(pdf):
    old = read(HERE.parent / "Integration_Coverage_And_Issues_Report.md")
    rows = re.findall(
        r"\| \*\*(Identity|Social|Chat)\*\* \| [^|]+\| \*\*(\d+)%\*\* [^|]+\| \*\*(\d+)%\*\*", old
    )
    assert len(rows) == 3
    f = canvas(
        7,
        "Kiểm thử tích hợp  /  Qua gateway",
        "Độ phủ tích hợp tăng mạnh nhất ở Social",
        "So sánh trước và sau khi bổ sung hai kịch bản kiểm thử liên dịch vụ và gián đoạn dịch vụ phụ thuộc.",
        "Nguồn   •   Integration_Coverage_And_Issues_Report.md    |    Mã được kiểm thử tại 17477e6. Báo cáo được lưu ở 9cbb14d.",
        True,
    )
    for x, c, s in [(0.20, GRAY, "Trước khi bổ sung"), (0.436, TEAL, "Sau khi bổ sung")]:
        f.add_artist(
            Line2D([x], [0.679], marker="o", markersize=10, color=c, transform=f.transFigure)
        )
        label(f, x + 0.017, 0.679, s, 13, c, True)
    label(f, 0.94, 0.679, "Mức tăng", 13, GRAY, True, "right")
    ax = axis(f, [0.195, 0.292, 0.575, 0.318], 100, range(0, 101, 20), "%")
    ax.set_ylim(-0.42, 2.53)
    for i, (name, a, b) in enumerate(rows):
        y = 2 - i
        a, b = int(a), int(b)
        ax.plot([a, b], [y, y], color="#93C9C2", lw=5, solid_capstyle="round")
        ax.text(-24.5, y, name, size=15, weight="bold", va="center")
        for point, c, shift in [(a, GRAY, -0.22), (b, TEAL, 0.23)]:
            ax.scatter(point, y, s=140, color=c, zorder=4, ec=WHITE, lw=1.1)
            ax.text(
                point,
                y + shift,
                f"{point}%",
                ha="center",
                va="center",
                size=13,
                weight="bold",
                color=c,
            )
        ax.text(
            129,
            y,
            f"+{b - a} điểm %",
            color=TEAL,
            size=14.4,
            ha="right",
            va="center",
            weight="bold",
        )
    note(
        f,
        "Social tăng từ 29% lên 83%, tương ứng 54 điểm phần trăm. Độ phủ này chỉ tính các kiểm thử tích hợp qua gateway.",
    )
    save(f, "07_Do_phu_tich_hop_lich_su", pdf)


if __name__ == "__main__":
    with PdfPages(
        OUT / "WebChat_Metrics.pdf",
        metadata={"Title": "WebChat • Chỉ số kiểm thử tuần 15", "Author": "Nhóm 9"},
    ) as pdf:
        for func in (overview, missing, perf, distribution, checks, locust, integration):
            func(pdf)
