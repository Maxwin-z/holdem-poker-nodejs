#!/usr/bin/env python3
"""策略库 HTTP 服务 —— 把常驻边车包成一个对外接口。

为什么要有这一层：游戏跑在 Cloudflare Worker/Durable Object 里，那里没有子进程、
没有本地文件系统、每个 isolate 只有 128 MB —— 一棵 23.7 MB 的树都装不下。所以库
必须待在一台真机上，游戏通过网络问它。

协议就是边车原来的逐行 JSON，只是换成了 HTTP：

    POST /q      body = {"op":"query","flop":"KhQh4h","scenario":"S1",...}
    GET  /health 无需鉴权，给反代和监控用

鉴权用共享密钥 HMAC，不用 IP 白名单 —— 调用方是 Cloudflare 的边缘节点，源 IP 不固定：

    X-Gto-Ts   unix 秒
    X-Gto-Sig  hex(HMAC-SHA256(secret, f"{ts}\\n{body}"))

时间戳超出 ±300s 直接拒。查询是只读且幂等的，重放一次只是多读一遍，所以不再额外
维护 nonce 表 —— 那会给一个无状态服务凭空加上状态。

限流是真正的防爬线，鉴权只挡随手抓：库有 5265 个解、单棵 S1 树就有 11294 个玩家
节点，拿到密钥后逐节点爬是可行的。而正常负载很低（100 张桌满跑约 1.8 QPS），所以
默认 20 QPS 既宽松又能把爬全库的时间拉到几十天。

用法：
    GTO_LIBRARY_SECRET=... python3 serve.py --lib /opt/gto-library/v1 --port 5310
"""

import argparse
import hashlib
import hmac
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sidecar import Sidecar  # noqa: E402

MAX_BODY = 1 << 20          # 1 MB;最大的合法请求（带长 history）不到 1 KB
MAX_CLOCK_SKEW = 300        # 秒


class TokenBucket:
    """按秒补充的令牌桶。单密钥单桶 —— 现在只有一个调用方。"""

    def __init__(self, qps: float, burst: float):
        self.qps = qps
        self.burst = burst
        self.tokens = burst
        self.updated = time.monotonic()
        self.lock = threading.Lock()

    def take(self) -> bool:
        with self.lock:
            now = time.monotonic()
            self.tokens = min(self.burst, self.tokens + (now - self.updated) * self.qps)
            self.updated = now
            if self.tokens < 1:
                return False
            self.tokens -= 1
            return True


class Service:
    """边车 + 一把锁。

    Gtof 的 LRU 是可变状态，而 ThreadingHTTPServer 会并发进来，所以查询串行化。
    这不是性能妥协：边车本来就是单进程串行的（`for line in sys.stdin`），锁只是把
    同样的语义搬到 HTTP 上。热查询 0.06 ms、冷加载约 50 ms，串行足够。
    """

    def __init__(self, sidecar: Sidecar, secret: bytes, bucket: TokenBucket):
        self.sidecar = sidecar
        self.secret = secret
        self.bucket = bucket
        self.lock = threading.Lock()
        self.started = time.time()
        self.counts = {"ok": 0, "query_error": 0, "auth_fail": 0, "rate_limited": 0}

    def authenticate(self, ts_header: str, sig_header: str, body: bytes) -> bool:
        if not ts_header or not sig_header:
            return False
        try:
            ts = int(ts_header)
        except ValueError:
            return False
        if abs(time.time() - ts) > MAX_CLOCK_SKEW:
            return False
        expected = hmac.new(
            self.secret, f"{ts}\n".encode() + body, hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(expected, sig_header.strip().lower())

    def handle(self, req: dict) -> dict:
        t0 = time.time()
        try:
            with self.lock:
                resp = self.sidecar.handle(req)
        except Exception as e:  # 单条查询失败不能拖垮服务,牌局还在跑
            self.counts["query_error"] += 1
            resp = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        else:
            self.counts["ok" if resp.get("ok") else "query_error"] += 1
        resp["id"] = req.get("id")
        resp["latency_ms"] = round((time.time() - t0) * 1000, 2)
        return resp


def make_handler(service: Service):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "gto-library/1"
        sys_version = ""

        def _send(self, code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.rstrip("/").endswith("/health"):
                self._send(200, {
                    "ok": True,
                    "uptime_s": round(time.time() - service.started),
                    "counts": dict(service.counts),
                    "stats": dict(service.sidecar.stats),
                })
                return
            self._send(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            if not self.path.rstrip("/").endswith("/q"):
                self._send(404, {"ok": False, "error": "not found"})
                return

            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                self._send(400, {"ok": False, "error": "bad content-length"})
                return
            body = self.rfile.read(length)

            if not service.authenticate(
                self.headers.get("X-Gto-Ts", ""), self.headers.get("X-Gto-Sig", ""), body
            ):
                service.counts["auth_fail"] += 1
                self._send(401, {"ok": False, "error": "unauthorized"})
                return

            if not service.bucket.take():
                service.counts["rate_limited"] += 1
                self.send_response(429)
                self.send_header("Retry-After", "1")
                payload = json.dumps({"ok": False, "error": "rate limited"}).encode()
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            try:
                req = json.loads(body)
            except json.JSONDecodeError as e:
                self._send(400, {"ok": False, "error": f"报文不是合法 JSON: {e}"})
                return

            # 查询层面的失败（手牌不在范围、终局节点）返回 200 + ok:false ——
            # 调用方看的是 body 里的 ok,HTTP 码留给传输层的问题。
            self._send(200, service.handle(req))

        def log_message(self, fmt, *args):  # 默认实现往 stderr 刷每一条请求
            pass

    return Handler


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lib", default=os.environ.get("GTO_LIBRARY_DIR", "/opt/gto-library/v1"))
    ap.add_argument("--pipeline-scripts",
                    default=os.environ.get("GTO_PIPELINE_SCRIPTS", "/opt/gto-library/reader"))
    ap.add_argument("--cache-size", type=int, default=int(os.environ.get("GTO_TREE_CACHE", "4")))
    ap.add_argument("--host", default=os.environ.get("GTO_BIND_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("GTO_BIND_PORT", "5310")))
    ap.add_argument("--qps", type=float, default=float(os.environ.get("GTO_RATE_QPS", "20")))
    ap.add_argument("--burst", type=float, default=float(os.environ.get("GTO_RATE_BURST", "40")))
    args = ap.parse_args()

    secret = os.environ.get("GTO_LIBRARY_SECRET", "")
    if len(secret) < 32:
        print("GTO_LIBRARY_SECRET 缺失或过短（要求 ≥32 字符）", file=sys.stderr)
        sys.exit(2)
    if not Path(args.lib).is_dir():
        print(f"策略库目录不存在：{args.lib}", file=sys.stderr)
        sys.exit(2)

    sidecar = Sidecar(args.lib, args.pipeline_scripts, args.cache_size)
    service = Service(sidecar, secret.encode(), TokenBucket(args.qps, args.burst))

    # 启动就把三个剧本的元数据读出来:库不可读要在这里炸,而不是等第一个玩家。
    for scenario in ("S1", "S2", "S3"):
        meta = sidecar.scenario_meta(scenario)
        print(f"[gto-library] {scenario}: {meta['faces']} 面, "
              f"底池 {meta['starting_pot_bb']}bb / 后手 {meta['effective_stack_bb']}bb", flush=True)

    server = ThreadingHTTPServer((args.host, args.port), make_handler(service))
    server.daemon_threads = True
    print(f"[gto-library] 监听 {args.host}:{args.port}  "
          f"LRU {args.cache_size} 棵  限流 {args.qps}/s(burst {args.burst})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
