#!/usr/bin/env python3
"""
test_server_launch.py - 专门测试 server.py 启动 6324 端口服务及处理请求的能力
"""

import sys
import unittest
from unittest import mock
import http.client
import urllib.error
import urllib.request
import threading
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

import server


class TestServerLaunch(unittest.TestCase):
    """测试 server.py 绑定 6324 端口、响应 200 及 COOP/COEP 的启动能力"""

    @classmethod
    def setUpClass(cls):
        cls.port = 6324
        cls.host = "127.0.0.1"

        # 如果端口目前空闲，则启动测试服务
        if server.port_is_free(cls.host, cls.port):
            cls.httpd_started = True
            handler = server.functools.partial(
                server.MultiProcessStaticHandler, directory=str(PROJECT_ROOT)
            )
            cls.httpd = server.ThreadingHTTPServer((cls.host, cls.port), handler)
            cls.server_thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
            cls.server_thread.start()
            time.sleep(0.3)
        else:
            cls.httpd_started = False

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "httpd_started", False) and hasattr(cls, "httpd"):
            cls.httpd.shutdown()
            cls.httpd.server_close()

    def test_launch_and_fetch_index(self):
        """测试 6324 端口服务器响应 index.html 200 OK"""
        url = f"http://{self.host}:{self.port}/index.html"
        req = urllib.request.Request(url)
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)

    def test_launch_coop_coep_headers(self):
        """测试 6324 端口服务器返回 WASM 跨源隔离响应头"""
        url = f"http://{self.host}:{self.port}/index.html"
        req = urllib.request.Request(url)
        with urllib.request.urlopen(req) as resp:
            headers = resp.headers
            self.assertEqual(headers.get("Cross-Origin-Opener-Policy"), "same-origin")
            self.assertEqual(headers.get("Cross-Origin-Embedder-Policy"), "require-corp")

    # ---------------- /api/asr 安全守卫 ----------------

    def _post_asr(self, body=b'{"audio_base64":"AAAA","mime":"audio/wav"}',
                  headers=None, declared_length=None, host_header=None, timeout=5):
        """向 /api/asr 发 POST，返回 HTTP 状态码"""
        conn = http.client.HTTPConnection(self.host, self.port, timeout=timeout)
        try:
            conn.putrequest("POST", "/api/asr", skip_host=(host_header is not None))
            if host_header is not None:
                conn.putheader("Host", host_header)
            for key, value in (headers or {}).items():
                conn.putheader(key, value)
            conn.putheader("Content-Length", str(len(body) if declared_length is None else declared_length))
            conn.endheaders()
            if body:
                conn.send(body)
            resp = conn.getresponse()
            resp.read()
            return resp.status
        finally:
            conn.close()

    def test_asr_rejects_foreign_origin(self):
        """第三方网页不得借本机服务的 API Key 消耗额度"""
        status = self._post_asr(headers={
            "Content-Type": "application/json",
            "Origin": "http://evil.example",
        })
        self.assertEqual(status, 403, "跨源 Origin 应被拒绝")

    def test_asr_rejects_foreign_host(self):
        """Host 非本机时拒绝（防止 --host 0.0.0.0 时被局域网借用 Key）"""
        status = self._post_asr(
            headers={"Content-Type": "application/json"},
            host_header="evil.example",
        )
        self.assertEqual(status, 403, "非本机 Host 应被拒绝")

    def test_asr_rejects_non_json_content_type(self):
        """只接受 application/json（text/plain 简单请求可绕过预检，必须服务端拒绝）"""
        status = self._post_asr(headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 415, "非 JSON Content-Type 应被拒绝")

    def test_asr_rejects_oversized_body(self):
        """超大请求体必须在读取前就被拒绝"""
        status = self._post_asr(
            body=b"",
            headers={"Content-Type": "application/json"},
            declared_length=server.MAX_ASR_BODY_BYTES + 1,
            timeout=3,
        )
        self.assertEqual(status, 413, "超过上限的请求体应被拒绝")

    def test_asr_allows_same_origin_without_key(self):
        """本机页面正常调用时守卫不得拦截（未配置 Key 时应返回 503）"""
        status = self._post_asr(headers={
            "Content-Type": "application/json",
            "Origin": f"http://{self.host}:{self.port}",
        })
        self.assertEqual(status, 503, "同源请求应通过守卫，落到未配置 Key 的 503")

    def test_asr_allows_request_without_origin(self):
        """非浏览器客户端（curl / 测试）不带 Origin 时应放行"""
        status = self._post_asr(headers={"Content-Type": "application/json"})
        self.assertEqual(status, 503, "无 Origin 的本机请求应通过守卫")

    # ---------------- 静态资源暴露面 ----------------

    def test_directory_listing_disabled(self):
        """目录列表必须关闭（否则整个仓库可被浏览）"""
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(f"http://{self.host}:{self.port}/js/")
        self.assertEqual(ctx.exception.code, 403, "目录列表应返回 403")

    def test_git_directory_not_exposed(self):
        """.git 不得被静态服务暴露"""
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(f"http://{self.host}:{self.port}/.git/config")
        self.assertEqual(ctx.exception.code, 403, ".git 应返回 403")

    def test_root_still_serves_index(self):
        """关闭目录列表后，根路径仍应正常返回 index.html"""
        with urllib.request.urlopen(f"http://{self.host}:{self.port}/") as resp:
            self.assertEqual(resp.status, 200)


class TestPostJsonTarget(unittest.TestCase):
    """_post_json 发出的请求目标必须保留 query string（不发真实网络请求）"""

    def _run_post_json(self, url):
        created = []

        class FakeResponse:
            status = 200

            def read(self):
                return b'{"output": {}}'

        class FakeConnection:
            def __init__(self, netloc, timeout=None):
                self.netloc = netloc
                self.timeout = timeout
                self.requests = []
                self.closed = False
                created.append(self)

            def request(self, method, target, body=None, headers=None):
                self.requests.append((method, target, body, headers))

            def getresponse(self):
                return FakeResponse()

            def close(self):
                self.closed = True

        # BaseHTTPRequestHandler.__init__ 需要 socket/请求流，这里只要 _post_json 本身
        handler = object.__new__(server.MultiProcessStaticHandler)
        handler.asr_api_key = "TEST_KEY_NOT_USED"
        with mock.patch.object(server.http.client, "HTTPSConnection", FakeConnection):
            result = handler._post_json(url, {"audio_base64": "AAAA"})

        self.assertEqual(len(created), 1, "应只建立一个连接")
        self.assertTrue(created[0].closed, "连接必须被关闭")
        return created[0], result

    def test_query_string_is_preserved(self):
        """URL 带 query 时必须原样发给上游，否则版本/参数会被静默丢弃"""
        conn, _ = self._run_post_json("https://example.invalid/api/v1/asr?version=2&x=1")
        method, target, _, _ = conn.requests[0]
        self.assertEqual(method, "POST")
        self.assertEqual(target, "/api/v1/asr?version=2&x=1", "query string 不得被静默丢弃")

    def test_target_unchanged_without_query(self):
        """当前生产 URL 无 query，请求目标不得被改写（对照）"""
        conn, _ = self._run_post_json(server.DASHSCOPE_NATIVE_URL)
        _, target, _, _ = conn.requests[0]
        self.assertEqual(target, "/api/v1/services/aigc/multimodal-generation/generation")


if __name__ == "__main__":
    unittest.main(verbosity=2)
