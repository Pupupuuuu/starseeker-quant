from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging

import duckdb
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.cache import router as cache_router
from app.api.data_import import router as data_import_router
from app.api.market import router as market_router
from app.api.market_libraries import router as market_libraries_router
from app.api.detail import router as detail_router
from app.api.blind_replay import router as blind_replay_router, service as blind_replay_service
from app.api.replay import router as replay_router, service as replay_service
from app.api.selection import router as selection_router
from app.api.strategy_replay import router as strategy_replay_router
from app.api.training_account import router as training_account_router
from app.api.watchlist import router as watchlist_router
from app.core.config import load_market_libraries, market_data_path, use_market_libraries
from app.services.market_snapshot import MarketSnapshotError, market_snapshot_cache
from app.services.market_source import MarketDatabaseBusyError, daily_source
from app.services.replay_service import ReplayStorageUnavailableError


logger = logging.getLogger(__name__)


class _MarketRequestGate:
    def __init__(self) -> None:
        self.condition = asyncio.Condition()
        self.readers = 0
        self.changes = 0
        self.changing = False

    @asynccontextmanager
    async def request(self, changing: bool = False):
        # 删除前等在途读取结束。已排队的变更也挡住后续读取，防止它一直等不到空档。
        async with self.condition:
            if changing:
                self.changes += 1
                try:
                    await self.condition.wait_for(lambda: not self.readers and not self.changing)
                    self.changing = True
                finally:
                    self.changes -= 1
                    self.condition.notify_all()
            else:
                await self.condition.wait_for(lambda: not self.changing and not self.changes)
                self.readers += 1
        try:
            yield
        finally:
            async with self.condition:
                if changing:
                    self.changing = False
                else:
                    self.readers -= 1
                self.condition.notify_all()


def _prepare_market_cache() -> None:
    try:
        path, _ = daily_source(market_data_path())
        if path is not None and path.is_file():
            market_snapshot_cache.get()
    except (MarketSnapshotError, MarketDatabaseBusyError, OSError, ValueError, duckdb.Error):
        logger.exception("启动时准备行情缓存失败，读取行情时可重试")


def _prepare_replay_storage() -> None:
    for name, service in (("个股盲测", replay_service), ("匿名盲测", blind_replay_service)):
        try:
            service.initialize_storage()
        except ReplayStorageUnavailableError:
            logger.exception("启动时初始化%s存储失败，相关请求暂不可用", name)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.market_requests = _MarketRequestGate()

    # 结构迁移只在启动阶段执行，避免普通 GET 请求触发 DDL 或目录写入。
    await asyncio.to_thread(_prepare_replay_storage)
    async def warm_market():
        async with app.state.market_requests.request():
            await asyncio.to_thread(_prepare_market_cache)

    # 先提供页面服务，首次行情请求与启动预热共用同一份构建。
    warmup = asyncio.create_task(warm_market())
    try:
        yield
    finally:
        await warmup


app = FastAPI(title="觅星量化 API", version="0.1.0", lifespan=lifespan)
app.state.market_requests = _MarketRequestGate()


@app.middleware("http")
async def pin_market_library(request: Request, call_next):
    path = request.url.path.rstrip("/")
    if not path.startswith("/api/") or path == "/api/health" or request.method == "OPTIONS":
        return await call_next(request)
    changing = path.startswith("/api/market-libraries") and request.method in {"POST", "DELETE"}
    async with request.app.state.market_requests.request(changing):
        try:
            libraries = await asyncio.to_thread(load_market_libraries)
        except (OSError, ValueError) as exc:
            return JSONResponse(status_code=503, content={"detail": f"无法读取行情库配置：{exc}"})
        with use_market_libraries(libraries):
            return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5173", "http://localhost:5173"],
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["*"],
)
app.include_router(market_router)
app.include_router(market_libraries_router)
app.include_router(cache_router)
app.include_router(data_import_router)
app.include_router(detail_router)
app.include_router(watchlist_router)
app.include_router(blind_replay_router)
app.include_router(replay_router)
app.include_router(selection_router)
app.include_router(strategy_replay_router)
app.include_router(training_account_router)


@app.exception_handler(MarketDatabaseBusyError)
async def market_database_busy(_request: Request, error: MarketDatabaseBusyError) -> JSONResponse:
    logger.warning("打开行情数据库时遇到文件锁：%s", error.__cause__)
    return JSONResponse(status_code=503, content={"detail": str(error)})


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
