"""用独立副本验收 Windows x64 便携包和包内服务。"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import time
from pathlib import Path, PureWindowsPath
from tempfile import TemporaryDirectory
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile


APP_NAME = "StarSeeker Quant"
APP_DIRECTORY = "resources/app"
FRONTEND = f"{APP_DIRECTORY}/frontend"
SERVER = f"{APP_DIRECTORY}/backend/StarSeekerServer.exe"
DEMO = f"{APP_DIRECTORY}/examples/market-data"
DEMO_SYMBOLS = {f"{code}.SH" for code in range(609991, 609996)}
CONDITIONS = "/api/selection/conditions"
BLIND_REPLAY = "/api/blind-replay"
RUNTIME_DIRS = {"cache", "data", "logs", "profile", "run", "temp"}
PRIVATE_DATABASES = {
    "selection.sqlite3", "watchlist.sqlite3", "replay.sqlite3", "blind-replay.sqlite3", "strategy-replay.sqlite3",
}
PRIVATE_NAMES = {
    ".env", ".git", ".local", "server.token", "server.port",
    "selection-conditions.json", "import-settings.json", "v1_daily_signals.py", "v1_daily_strategy.py",
    *PRIVATE_DATABASES,
    *(f"{database}{suffix}" for database in PRIVATE_DATABASES for suffix in ("-journal", "-shm", "-wal")),
}


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def inspect_archive(archive: Path, version: str, destination: Path) -> Path:
    require(archive.name == f"StarSeeker-Quant-{version}-windows-x64.zip", f"包名与版本不符：{archive.name}")
    with ZipFile(archive) as bundle:
        files: set[str] = set()
        names: set[str] = set()
        for member in bundle.infolist():
            item = PureWindowsPath(member.filename)
            parts = item.parts
            require(
                bool(parts) and not item.anchor and parts[0] == APP_NAME
                and all(part.rstrip(" .") == part and not re.search(r'[<>:"|?*\x00-\x1f]', part) for part in parts)
                and not stat.S_ISLNK(member.external_attr >> 16),
                f"压缩包含非预期路径：{member.filename}",
            )
            normalized = item.as_posix().casefold()
            require(normalized not in names, f"压缩包有重复成员：{member.filename}")
            names.add(normalized)
            relative = PureWindowsPath(*parts[1:])
            if len(parts) > 1:
                require(
                    parts[1].casefold() not in RUNTIME_DIRS
                    and not any(part.casefold() in PRIVATE_NAMES for part in parts[1:]),
                    f"压缩包含运行数据或个人文件：{relative}",
                )
            if not member.is_dir():
                files.add(relative.as_posix())

        required = {
            f"{APP_NAME}.exe", "LICENSE.StarSeeker-Quant.txt", "LICENSES.chromium.html",
            f"{APP_DIRECTORY}/main.cjs", f"{APP_DIRECTORY}/package.json",
            f"{FRONTEND}/index.html", SERVER,
            f"{DEMO}/market.duckdb", f"{DEMO}/instruments.parquet",
        }
        missing = sorted(required - files)
        require(not missing, f"压缩包缺少文件：{missing}")
        for component in ("frontend", "python"):
            require(any(path.startswith(f"third-party-licenses/{component}/") for path in files),
                    f"缺少 {component} 第三方依赖许可证")
        manifest = json.loads(bundle.read(f"{APP_NAME}/{APP_DIRECTORY}/package.json"))
        require(manifest.get("version") == version, f"包内版本与 {version} 不一致")
        corrupt = bundle.testzip()
        require(corrupt is None, f"ZIP CRC 校验失败：{corrupt}")
        bundle.extractall(destination)
    print("通过：ZIP 完整性、版本、运行文件、示例行情及许可证，且未发现个人运行文件。", flush=True)
    return destination / APP_NAME


class PackagedApi:
    def __init__(self, port: int, token: str) -> None:
        self.base_url = f"http://127.0.0.1:{port}"
        self.token = token
        self.opener = build_opener(ProxyHandler({}))

    def request(self, path: str, *, body: dict | None = None, expected: int = 200) -> bytes:
        headers = {"X-StarSeeker-Desktop-Token": self.token}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        try:
            with self.opener.open(Request(self.base_url + path, data=data, headers=headers), timeout=12) as response:
                require(response.status == expected, f"{path} 返回 HTTP {response.status}，预期 {expected}")
                return response.read()
        except HTTPError as error:
            raise ValueError(f"{path} 返回 HTTP {error.code}，预期 {expected}") from None

    def json(self, path: str, *, body: dict | None = None, expected: int = 200) -> dict:
        return json.loads(self.request(path, body=body, expected=expected))


def wait_for_backend(process: subprocess.Popen, port_file: Path, token: str) -> PackagedApi:
    deadline = time.monotonic() + 50
    while time.monotonic() < deadline:
        require(process.poll() is None, f"包内服务提前退出（{process.returncode}）")
        try:
            port = int(port_file.read_text(encoding="utf-8").strip())
            require(0 < port < 65536, "包内服务的回环端口无效")
            api = PackagedApi(port, token)
            if api.json("/api/health")["status"] == "ok":
                return api
        except (FileNotFoundError, URLError):
            pass
        time.sleep(0.2)
    raise TimeoutError("等待包内服务就绪超时")


def check_selection(api: PackagedApi, app: Path, guard: Path) -> None:
    chunks = list((app / FRONTEND / "assets").glob("SelectionPage-*.js"))
    require(len(chunks) == 1, "缺少或存在多个选股页面前端资源")
    require(b"/api/selection/scan" in api.request(f"/assets/{chunks[0].name}"), "选股页面前端资源不可用")
    catalog = api.json(CONDITIONS)
    require(any(item["id"] == "builtin_sma_cross_up" for item in catalog["fixed"]) and catalog["custom"] == [],
            "选股条件列表不符合全新解压的预期")
    run = api.json("/api/selection/scan", body={
        "start_date": "2025-01-01",
        "end_date": "2025-12-31",
        "start_conditions": [{"condition_id": "builtin_sma_cross_up", "period": "daily"}],
    })
    results = run["results"]
    require(bool(results) and all(row["symbol"] in DEMO_SYMBOLS and row["hits"] for row in results),
            "示例库选股没有命中，或命中非示例标的")
    require(run["statistics"]["3"]["sample_count"] > 0, "未返回 3 日收益样本")

    created = api.json(CONDITIONS, expected=201, body={
        "name": "便携包验收条件",
        "code": 'def evaluate(context):\n    return [False for value in context["close"]]',
    })["item"]
    definitions = json.loads((app / "data/user/selection-conditions.json").read_text(encoding="utf-8"))
    require(any(item["id"] == created["id"] for item in definitions), "自定义条件未保存在应用目录内")
    require(not guard.exists(), "便携包写入了外部自定义条件路径")
    print(f"通过：历史选股命中 {len(results)} 只示例标的，并验证了条件文件的存储隔离。", flush=True)


def check_replay(api: PackagedApi) -> None:
    started = api.json(f"{BLIND_REPLAY}/start", body={"period": "year", "initial_cash": 100000})
    require(started["phase"] == "ready" and started["test_period"] == "year", "未能创建示例盲测")
    endpoint = f"{BLIND_REPLAY}/{started['id']}/action"
    opened = api.json(endpoint, body={"revision": started["revision"], "action": "advance"})
    require(opened["timestamp"] == "1000000001T09:30:00" and "1min" in opened["available_periods"],
            "盲测未进入匿名开盘，或缺少分钟行情")
    advanced = api.json(endpoint, body={
        "revision": opened["revision"], "action": "advance", "interval": "1min", "steps": 3,
    })
    require(advanced["revision"] > opened["revision"] and advanced["timestamp"] == "1000000001T09:32:00",
            "盲测未按分钟行情推进至 09:32")
    print("通过：示例盲测从 09:30 推进至 09:32。", flush=True)


def verify_backend(app: Path, workspace: Path, checks: set[str]) -> None:
    run = app / "run"
    run.mkdir()
    port_file = run / "server.port"
    token_file = run / "server.token"
    token = secrets.token_hex(32)
    token_file.write_text(token, encoding="ascii")
    guard = workspace / "outside-selection-conditions.json"
    log_path = workspace / "packaged-server.log"
    environment = {key: value for key, value in os.environ.items() if not key.upper().startswith("STARSEEKER_")}
    if "selection" in checks:
        environment["STARSEEKER_SELECTION_CONDITIONS_PATH"] = str(guard)
    command = [
        str(app / SERVER), "--root", str(app), "--frontend", str(app / FRONTEND),
        "--port-file", str(port_file), "--token-file", str(token_file),
    ]
    with log_path.open("wb") as log, subprocess.Popen(
        command, cwd=app, env=environment, stdin=subprocess.PIPE, stdout=log,
        stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW,
    ) as process:
        try:
            api = wait_for_backend(process, port_file, token)
            require(b'<div id="root"' in api.request("/"), "无法获取包内前端首页")
            symbols = [item["symbol"] for item in api.json("/api/market/instruments")["items"]]
            require(len(symbols) == 5 and set(symbols) == DEMO_SYMBOLS, f"示例行情列表错误：{symbols}")
            print("通过：包内后端启动，前端首页正常，示例行情显示 5 只虚构标的。", flush=True)
            if "selection" in checks:
                check_selection(api, app, guard)
            if "replay" in checks:
                check_replay(api)
        finally:
            if process.stdin is not None:
                process.stdin.close()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)
    require(process.returncode == 0 and not port_file.exists(), "包内服务未正常退出")
    print("通过：包内服务正常退出。", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--check", action="append", choices=("selection", "replay"), default=[])
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("请在 Windows 上运行验收")
    if not re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", args.version, flags=re.ASCII):
        parser.error("版本号格式应为 X.Y.Z")
    archive = args.archive.resolve(strict=True)
    repository = Path(__file__).resolve().parent.parent
    local = repository / ".local"
    local.mkdir(exist_ok=True)
    require(local.resolve() == local, "验收目录不能重定向到工程之外")
    with TemporaryDirectory(prefix="verify-portable-", dir=local) as directory:
        workspace = Path(directory)
        try:
            app = inspect_archive(archive, args.version, workspace)
            verify_backend(app, workspace, set(args.check))
        except Exception:
            log = workspace / "packaged-server.log"
            if log.is_file():
                failure_log = local / f"{workspace.name}.log"
                shutil.copyfile(log, failure_log)
                print(f"包内服务日志：{failure_log}", flush=True)
            raise
    with archive.open("rb") as stream:
        print(f"SHA-256 {hashlib.file_digest(stream, 'sha256').hexdigest()}", flush=True)


if __name__ == "__main__":
    main()
