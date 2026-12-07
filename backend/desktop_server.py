from __future__ import annotations

import argparse
import asyncio
import hmac
import os
import socket
import sys
from pathlib import Path
from threading import Thread


def _configure_paths(root: Path) -> None:
    # 桌面进程固定使用应用目录，避免误读环境中配置的开发库。
    for name in (
        "STARSEEKER_INTRADAY_DATA_ROOT",
        "STARSEEKER_WATCHLIST_PATH",
        "STARSEEKER_REPLAY_PATH",
        "STARSEEKER_BLIND_REPLAY_PATH",
        "STARSEEKER_SELECTION_CONDITIONS_PATH",
    ):
        os.environ.pop(name, None)
    os.environ["STARSEEKER_PORTABLE_ROOT"] = str(root)
    os.environ["STARSEEKER_MARKET_DATA_ROOT"] = str(root / "data")
    os.environ["STARSEEKER_CACHE_ROOT"] = str(root / "cache" / "market")
    os.environ["STARSEEKER_DETAIL_CACHE_ROOT"] = str(root / "cache" / "detail")
    run = root / "run"
    temporary = run / "tmp"
    temporary.mkdir(parents=True, exist_ok=True)
    for name in ("TEMP", "TMP", "TMPDIR"):
        os.environ[name] = str(temporary)
    os.chdir(run)
    sys.dont_write_bytecode = True


def _local_path(root: Path, path: Path) -> Path:
    if not path.is_absolute() or not path.resolve().is_relative_to(root):
        raise ValueError("运行文件必须位于应用目录内。")
    return path.resolve()


def main() -> None:
    parser = argparse.ArgumentParser(description="觅星量化桌面服务")
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--frontend", type=Path, required=True)
    parser.add_argument("--port-file", type=Path, required=True)
    parser.add_argument("--token-file", type=Path)
    args = parser.parse_args()
    if not args.root.is_absolute() or not args.root.is_dir():
        parser.error("应用目录必须是已存在的绝对路径。")
    root = args.root.resolve(strict=True)
    frontend = _local_path(root, args.frontend)
    port_file = _local_path(root, args.port_file)
    if not (frontend / "index.html").is_file():
        parser.error("找不到已构建的前端页面。")
    token = _local_path(root, args.token_file).read_bytes().strip() if args.token_file else None
    if token is not None and not token:
        parser.error("桌面服务令牌不能为空。")
    _configure_paths(root)

    # 行情缓存和本地数据库在应用导入时读取桌面路径。
    from app.services.market_libraries import initialize_portable_demo

    initialize_portable_demo()

    from app.main import app
    from app.services.market_import_jobs import import_state
    from fastapi import Request
    from fastapi.responses import JSONResponse
    from fastapi.staticfiles import StaticFiles
    # Uvicorn 按名称加载生命周期和日志模块，打包时仍需包含它们。
    import uvicorn.lifespan.on
    import uvicorn.logging
    from uvicorn import Config, Server
    from uvicorn.protocols.http.h11_impl import H11Protocol

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]

        @app.middleware("http")
        async def authorize_desktop_request(request: Request, call_next):
            origin = f"http://127.0.0.1:{port}"
            if request.headers.get("host") != origin.removeprefix("http://"):
                return JSONResponse({"detail": "仅支持本机桌面连接。"}, status_code=403)
            if token is not None:
                supplied = request.headers.get("x-starseeker-desktop-token", "").encode()
                if not hmac.compare_digest(supplied, token):
                    return JSONResponse({"detail": "桌面服务令牌无效。"}, status_code=403)
            elif request.headers.get("origin", origin) != origin:
                return JSONResponse({"detail": "仅支持同源访问。"}, status_code=403)
            return await call_next(request)

        app.mount("/", StaticFiles(directory=frontend, html=True))

        class DesktopServer(Server):
            async def startup(self, sockets=None) -> None:
                await super().startup(sockets=sockets)
                if not self.started:
                    return
                port_file.parent.mkdir(parents=True, exist_ok=True)
                staging = port_file.with_name(f"{port_file.name}.tmp")
                staging.write_text(str(port), encoding="utf-8")
                staging.replace(port_file)

            async def shutdown(self, sockets=None) -> None:
                await super().shutdown(sockets=sockets)
                # 让接近完成的导入有机会提交。较长任务由桌面外壳的退出时限兜底。
                deadline = asyncio.get_running_loop().time() + 8
                while (import_state()["job"] or {}).get("status") == "running":
                    if asyncio.get_running_loop().time() >= deadline:
                        break
                    await asyncio.sleep(0.1)

        config = Config(
            app, host="127.0.0.1", port=port, http=H11Protocol, ws="none",
            lifespan="on", proxy_headers=False, access_log=False, timeout_graceful_shutdown=5,
        )
        server = DesktopServer(config)

        def wait_for_launcher() -> None:
            # Electron 退出时关闭 stdin。收到 EOF 后正常关闭连接和应用。
            while sys.stdin.buffer.read(8192):
                pass
            server.should_exit = True

        if sys.stdin is not None and not sys.stdin.isatty():
            Thread(target=wait_for_launcher, daemon=True).start()
        try:
            asyncio.run(server.serve(sockets=[listener]))
        finally:
            port_file.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
