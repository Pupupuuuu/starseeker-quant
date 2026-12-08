from __future__ import annotations

import sys
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
from importlib.machinery import ModuleSpec
from importlib.util import module_from_spec
from pathlib import Path
from types import ModuleType
from typing import Any
from uuid import uuid4

from app.services.replay_service import ReplayConflictError, ReplayNotFoundError, ReplayStorageUnavailableError


_V1_COMPONENTS = ("v1_daily_signals.py", "v1_daily_strategy.py", "__init__.py")


@dataclass(frozen=True, slots=True)
class UserStrategy:
    daily_bar: Callable[..., Any]
    run: Callable[..., Any]
    fingerprint: str


def v1_available(directory: Path) -> bool:
    try:
        return all((directory / name).is_file() for name in _V1_COMPONENTS)
    except OSError:
        return False


@contextmanager
def load_v1(directory: Path) -> Iterator[UserStrategy]:
    sources = []
    digest = sha256()
    for name in _V1_COMPONENTS:
        path = directory / name
        try:
            source = path.read_bytes()
        except (FileNotFoundError, NotADirectoryError, IsADirectoryError) as exc:
            raise ReplayNotFoundError("用户目录的 V1 策略文件不完整，无法运行新记录。") from exc
        except OSError as exc:
            raise ReplayStorageUnavailableError(f"无法读取用户目录的 V1 策略文件：{name}。") from exc
        digest.update(name.encode("utf-8") + b"\0")
        digest.update(len(source).to_bytes(8, "big"))
        digest.update(source)
        sources.append((path, source))

    package_name = f"_starseeker_user_v1_{uuid4().hex}"
    package = _module(package_name, directory / "__init__.py", is_package=True)
    module_names = [package_name]
    sys.modules[package_name] = package
    try:
        for path, source in sources:
            if path.name == "__init__.py":
                module = package
            else:
                name = f"{package_name}.{path.stem}"
                module = _module(name, path)
                module_names.append(name)
                sys.modules[name] = module
                setattr(package, path.stem, module)
            try:
                exec(compile(source, str(path), "exec", dont_inherit=True), vars(module))
            except Exception as exc:
                raise ReplayConflictError(f"用户 V1 策略加载失败（{path.name}）：{exc}") from exc
        daily_bar = getattr(package, "DailyBar", None)
        run = getattr(package, "run_strategy", None)
        if not callable(daily_bar) or not callable(run):
            raise ReplayConflictError("用户 V1 策略须从 __init__.py 导出 DailyBar 和 run_strategy。")
        yield UserStrategy(daily_bar, run, digest.hexdigest())
    finally:
        for name in reversed(module_names):
            sys.modules.pop(name, None)


def _module(name: str, path: Path, *, is_package: bool = False) -> ModuleType:
    # 不将用户策略目录加入 Python 搜索路径，也不复用旧字节码。
    module = module_from_spec(ModuleSpec(name, loader=None, origin=str(path), is_package=is_package))
    module.__file__ = str(path)
    return module
