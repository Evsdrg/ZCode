#!/usr/bin/python3
"""本地 Overlay Ink 画屏工具（PyQt5）——借鉴 Skydive `computer.ink` 的 Guide 画屏体验。

完全本地运行：在屏幕上方放置一个全屏透明覆盖层，绘制方框、箭头与文字标签。
安全约束：
- 鼠标完全穿透（Qt WindowTransparentForInput + WA_TransparentForMouseEvents；Wayland 额外经
  wl_surface_set_input_region(surface, NULL) 置空输入区域）。
- 绝不接受键盘焦点、绝不激活窗口（WA_ShowWithoutActivating / WindowDoesNotAcceptFocus）。
- 每条标注默认 8000ms 后自动消失（ttl_ms=0 表示持久保留直到 clear）。
"""
import ctypes
import json
import math
import os
import signal
import socket
import subprocess
import sys
import time

SOCK_PATH = f"/tmp/cua-ink-{os.getuid()}.sock"
COLORS = {
    "blue": "#38bdf8", "cyan": "#00e5ff", "red": "#ff5252", "green": "#4ade80",
    "yellow": "#ffd740", "orange": "#ff9f43", "white": "#ffffff", "purple": "#c084fc",
}


def normalize_color(c):
    if not c or not isinstance(c, str):
        return "#00e5ff"
    return COLORS.get(c.lower(), c)


def client_main(payload):
    data = json.dumps(payload, ensure_ascii=False)
    need_spawn = False
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(2.0)
    try:
        s.connect(SOCK_PATH)
    except OSError:
        need_spawn = True
        s.close()

    if need_spawn:
        env = dict(os.environ)
        uid = os.getuid()
        env["HOME"] = env.get("HOME") or "/home/cepvor"
        if not env.get("XDG_RUNTIME_DIR"):
            env["XDG_RUNTIME_DIR"] = f"/run/user/{uid}"
        if not env.get("WAYLAND_DISPLAY") and os.path.exists(os.path.join(env["XDG_RUNTIME_DIR"], "wayland-0")):
            env["WAYLAND_DISPLAY"] = "wayland-0"
        if env.get("WAYLAND_DISPLAY") and os.path.exists(os.path.join(env["XDG_RUNTIME_DIR"], env["WAYLAND_DISPLAY"])):
            env["QT_QPA_PLATFORM"] = "wayland"
        elif not env.get("DISPLAY"):
            env["DISPLAY"] = ":0"
        if not env.get("DBUS_SESSION_BUS_ADDRESS") and os.path.exists(f"/run/user/{uid}/bus"):
            env["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path=/run/user/{uid}/bus"

        log_path = f"/tmp/cua-ink-{uid}.log"
        logf = open(log_path, "ab", buffering=0)
        subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--daemon"],
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=logf,
            stderr=logf,
            env=env,
        )
        deadline = time.time() + 5.0
        s = None
        while time.time() < deadline:
            try:
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.settimeout(3.0)
                s.connect(SOCK_PATH)
                break
            except OSError:
                if s is not None:
                    s.close()
                s = None
                time.sleep(0.08)
        if s is None:
            print(json.dumps({"ok": False, "error": "cua-ink daemon did not start"}, ensure_ascii=False))
            return 1
    try:
        s.sendall((data + "\n").encode("utf-8"))
        buf = b""
        while b"\n" not in buf:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
        s.close()
        rep = json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))
        print(json.dumps(rep, ensure_ascii=False))
        return 0 if rep.get("ok") else 1
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 1


def validate_cmd(payload):
    cmd = str(payload.get("cmd") or "").strip().lower()
    if cmd in ("ping", "clear", "list", "diag"):
        return cmd, None
    if cmd == "box":
        for k in ("x", "y", "w", "h"):
            if not isinstance(payload.get(k), (int, float)):
                return None, f"box requires numeric {k}"
        return cmd, None
    if cmd == "arrow":
        for k in ("x1", "y1", "x2", "y2"):
            if not isinstance(payload.get(k), (int, float)):
                return None, f"arrow requires numeric {k}"
        return cmd, None
    if cmd == "label":
        if not isinstance(payload.get("x"), (int, float)) or not isinstance(payload.get("y"), (int, float)):
            return None, "label requires numeric x, y"
        if not isinstance(payload.get("text"), str):
            return None, "label requires string text"
        return cmd, None
    return None, f"unsupported cmd: {cmd!r}"


def run_daemon():
    os.environ["QT_ACCESSIBILITY"] = "0"
    from PyQt5.QtCore import QPointF, QRectF, Qt, QTimer
    from PyQt5.QtGui import QColor, QFont, QPainter, QPen, QPolygonF
    from PyQt5.QtWidgets import QApplication, QWidget

    app = QApplication(sys.argv[:1])
    app.setApplicationName("cua-ink-overlay")
    app.setDesktopFileName("cua-ink-overlay")
    app.setQuitOnLastWindowClosed(False)

    # 单实例保护（清理崩溃遗留的死 socket，若确有活守护进程则退出）
    if os.path.exists(SOCK_PATH):
        try:
            s_test = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s_test.settimeout(0.5)
            s_test.connect(SOCK_PATH)
            s_test.sendall(b'{"cmd":"ping"}\n')
            probe = s_test.recv(256)
            s_test.close()
            if b'"pong": true' in probe or b'"pong":true' in probe:
                return 0
        except Exception:
            pass
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK_PATH)
    os.chmod(SOCK_PATH, 0o600)
    srv.listen(16)

    def _sig_exit(signum, frame):
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass
        os._exit(0)
    signal.signal(signal.SIGTERM, _sig_exit)
    signal.signal(signal.SIGINT, _sig_exit)

    screen = app.primaryScreen().geometry()

    class InkOverlay(QWidget):
        def __init__(self):
            super().__init__(None)
            self.items = []
            self.setWindowFlags(
                Qt.FramelessWindowHint
                | Qt.WindowStaysOnTopHint
                | Qt.Window
                | Qt.WindowDoesNotAcceptFocus
            )
            self.setWindowFlag(Qt.WindowTransparentForInput, True)
            self.setAttribute(Qt.WA_TranslucentBackground, True)
            self.setAttribute(Qt.WA_TransparentForMouseEvents, True)
            self.setAttribute(Qt.WA_ShowWithoutActivating, True)
            self.setWindowTitle("cua-ink-overlay")
            self.setGeometry(screen)
            self.timer = QTimer(self)
            self.timer.timeout.connect(self.tick_expire)
            self.timer.start(100)

        def showEvent(self, ev):
            super().showEvent(ev)
            QTimer.singleShot(80, self.enforce_mouse_transparency)

        def enforce_mouse_transparency(self):
            try:
                if "wayland" in QApplication.platformName().lower():
                    wid = int(self.winId())
                    if wid:
                        lib = ctypes.CDLL("libwayland-client.so.0")
                        lib.wl_surface_set_input_region.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
                        lib.wl_surface_set_input_region.restype = None
                        lib.wl_surface_set_input_region(ctypes.c_void_p(wid), None)
            except Exception:
                pass

        def add_item(self, cmd, p):
            item = {
                "kind": cmd,
                "color": normalize_color(p.get("color")),
                "label": p.get("label") if isinstance(p.get("label"), str) else "",
                "ttl_ms": int(p.get("ttl_ms", 8000) if p.get("ttl_ms") is not None else 8000),
                "created": time.monotonic() * 1000.0,
            }
            if cmd == "box":
                item.update(x=float(p["x"]), y=float(p["y"]), w=float(p["w"]), h=float(p["h"]))
            elif cmd == "arrow":
                item.update(x1=float(p["x1"]), y1=float(p["y1"]), x2=float(p["x2"]), y2=float(p["y2"]))
            elif cmd == "label":
                item.update(x=float(p["x"]), y=float(p["y"]), text=p["text"])
            self.items.append(item)
            if not self.isVisible():
                self.show()
            self.raise_()
            self.update()
            return len(self.items)

        def tick_expire(self):
            now = time.monotonic() * 1000.0
            before = len(self.items)
            self.items = [
                it for it in self.items
                if not (it["ttl_ms"] > 0 and now - it["created"] > it["ttl_ms"])
            ]
            if len(self.items) != before:
                self.update()

        def draw_label_pill(self, qp, x, y, text, color):
            if not text:
                return
            qp.setFont(QFont("Sans", 14, QFont.Bold))
            fm = qp.fontMetrics()
            tw = fm.horizontalAdvance(text) + 20
            th = 30
            qp.setPen(QPen(QColor(color), 2))
            bg = QColor("#0b1220")
            bg.setAlpha(220)
            qp.setBrush(bg)
            qp.drawRoundedRect(QRectF(x, y, tw, th), 6, 6)
            qp.setPen(QColor(color))
            qp.drawText(QRectF(x, y, tw, th), Qt.AlignCenter, text)

        def paintEvent(self, ev):
            qp = QPainter(self)
            qp.setRenderHint(QPainter.Antialiasing, True)
            ox = self.geometry().x() - screen.x()
            oy = self.geometry().y() - screen.y()
            for it in self.items:
                col = QColor(it["color"])
                if it["kind"] == "box":
                    qp.setBrush(Qt.NoBrush)
                    qp.setPen(QPen(col, 4))
                    rx, ry = it["x"] - ox, it["y"] - oy
                    qp.drawRoundedRect(QRectF(rx, ry, it["w"], it["h"]), 8, 8)
                    self.draw_label_pill(qp, rx, ry - 36, it.get("label") or "", it["color"])
                elif it["kind"] == "arrow":
                    x1, y1 = it["x1"] - ox, it["y1"] - oy
                    x2, y2 = it["x2"] - ox, it["y2"] - oy
                    qp.setPen(QPen(col, 6, Qt.SolidLine, Qt.RoundCap, Qt.RoundJoin))
                    qp.setBrush(Qt.NoBrush)
                    dx, dy = x2 - x1, y2 - y1
                    dist = max(1.0, math.hypot(dx, dy))
                    ux, uy = dx / dist, dy / dist
                    qp.drawLine(QPointF(x1, y1), QPointF(x2 - ux * 12.0, y2 - uy * 12.0))
                    ang = math.atan2(dy, dx)
                    a1 = ang + math.radians(152)
                    a2 = ang - math.radians(152)
                    poly = QPolygonF([
                        QPointF(x2, y2),
                        QPointF(x2 + 24 * math.cos(a1), y2 + 24 * math.sin(a1)),
                        QPointF(x2 + 24 * math.cos(a2), y2 + 24 * math.sin(a2)),
                    ])
                    qp.setPen(QPen(col, 2))
                    qp.setBrush(col)
                    qp.drawPolygon(poly)
                    lbl = it.get("label") or ""
                    if lbl:
                        self.draw_label_pill(qp, x1 - 20, y1 - 44, lbl, it["color"])
                elif it["kind"] == "label":
                    self.draw_label_pill(qp, it["x"] - ox, it["y"] - oy, it.get("text") or "", it["color"])
            qp.end()

    overlay = InkOverlay()
    overlay.show()

    srv.setblocking(False)
    clients = []

    def pump_socket():
        try:
            while True:
                conn, _ = srv.accept()
                conn.setblocking(False)
                clients.append({"conn": conn, "buf": b""})
        except BlockingIOError:
            pass
        except OSError:
            pass

        for st in list(clients):
            conn = st["conn"]
            if st.get("closed"):
                clients.remove(st)
                continue
            try:
                data = conn.recv(65536)
                if not data:
                    conn.close()
                    clients.remove(st)
                    continue
                st["buf"] += data
                if len(st["buf"]) > 1 << 20:
                    conn.close()
                    clients.remove(st)
                    continue
                while b"\n" in st["buf"]:
                    line, st["buf"] = st["buf"].split(b"\n", 1)
                    try:
                        p = json.loads(line.decode("utf-8"))
                        cmd, err = validate_cmd(p)
                        if err:
                            rep = {"ok": False, "error": err}
                        elif cmd == "ping":
                            rep = {"ok": True, "pong": True, "items": len(overlay.items)}
                        elif cmd == "diag":
                            rep = {
                                "ok": True,
                                "visible": overlay.isVisible(),
                                "platform": QApplication.platformName(),
                                "geometry": [overlay.geometry().x(), overlay.geometry().y(), overlay.geometry().width(), overlay.geometry().height()],
                                "items": len(overlay.items),
                            }
                        elif cmd == "clear":
                            overlay.items = []
                            overlay.update()
                            rep = {"ok": True, "cleared": True}
                        elif cmd == "list":
                            rep = {"ok": True, "count": len(overlay.items), "kinds": [it["kind"] for it in overlay.items]}
                        else:
                            n = overlay.add_item(cmd, p)
                            rep = {"ok": True, "active_items": n}
                    except Exception as e:
                        rep = {"ok": False, "error": str(e)}
                    try:
                        conn.sendall((json.dumps(rep, ensure_ascii=False) + "\n").encode("utf-8"))
                    except OSError:
                        pass
            except BlockingIOError:
                continue
            except OSError:
                try:
                    conn.close()
                except OSError:
                    pass
                if st in clients:
                    clients.remove(st)

    sock_timer = QTimer()
    sock_timer.timeout.connect(pump_socket)
    sock_timer.start(25)

    rc = app.exec_()
    try:
        os.unlink(SOCK_PATH)
    except OSError:
        pass
    return rc


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--daemon":
        return run_daemon()
    if len(sys.argv) < 2:
        print("usage: cua-ink '<json command>'", file=sys.stderr)
        return 2
    payload = json.loads(sys.argv[1])
    cmd, err = validate_cmd(payload)
    if err:
        print(json.dumps({"ok": False, "error": err}, ensure_ascii=False))
        return 2
    return client_main(payload)


if __name__ == "__main__":
    sys.exit(main())
