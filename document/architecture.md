# 工程架构

觅星量化是本机单人使用的历史行情练习工具。React 前端通过本地 API 读取行情和保存练习操作，FastAPI 后端负责导入、查询、指标计算和模拟交易。桌面版复用同一套前后端。

## 运行入口

| 方式 | 从哪里启动 | 如何运行 |
| --- | --- | --- |
| Windows 源码版 | 仓库根目录的 `启动觅星量化.cmd` | `StarSeeker.ps1` 启动 FastAPI 和 Vite，使用本机浏览器打开 `http://127.0.0.1:5173/`。双击 `关闭觅星量化.cmd` 停止服务。 |
| Windows x64 便携版 | 将 ZIP 完整解压到可写目录，双击 `StarSeeker Quant.exe` | Electron 打开桌面窗口，启动随包分发的 FastAPI 服务并转发界面与 API 请求。服务只监听本机回环地址。关闭窗口时应用会停止后台服务。 |

解压与首次使用见[项目 README](../README.md#windows-便携版)。

## 从源码在 Windows 启动

安装 `uv` 和带 npm 的 Node.js，双击仓库根目录的 `启动觅星量化.cmd`。启动器按 `uv.lock` 和 `pnpm-lock.yaml` 准备依赖，在后台启动本地 API 和 Vite，并打开 `http://127.0.0.1:5173/`。首次需要下载依赖，启动器会在需要时用 npm 获取项目指定版本的 pnpm。双击 `关闭觅星量化.cmd` 停止服务。

启动器默认把后端 Python 环境安装到 `%LOCALAPPDATA%\StarSeeker Quant\backend-venv`。如果设置了 `UV_PROJECT_ENVIRONMENT`，则沿用指定路径。已有工作区的低完整性标签可能限制其内部的后端可执行文件写入盲测记录库，因此默认使用用户目录。

如需手动启动，先在 `backend/` 运行后端：

```powershell
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

再用另一终端进入 `frontend/` 运行前端：

```powershell
pnpm install
pnpm dev --host 127.0.0.1
```

前端的 pnpm 存储默认在项目根目录的 `.cache/pnpm-store/`。

## 构建 Windows 便携版

在装有 `uv` 和带 npm 的 Node.js 的 Windows x64 环境中，从仓库根目录运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\Build-Desktop.ps1 -Archive
```

版本号取自 `desktop/package.json`。默认将应用目录和 ZIP 输出到 `dist/<版本>/`。同版本重打包可用 `-OutputDirectory` 指定一个新的应用目录，ZIP 会输出到该目录的上一级。便携包包含运行所需的前后端和运行环境。

### 便携版发布流程

在 Windows x64 上使用 PowerShell 7，确认 Git、`uv` 和 Node.js 可用。脚本使用当前仓库的 `origin`，通过 Git Credential Manager 已保存的 GitHub 登录读取发布状态和上传附件。

由主 agent 审阅改动、整理更新说明和汇总验收。明确收到发布要求后，常规版本通过验收即可公开。若升级涉及已有数据迁移或使用方式变化，先核对升级安排。

1. 核对计划。脚本默认只预览版本与发布目标。未指定 `-Version` 时，以上一公开正式版为基准将修订号加 1。

   ```powershell
   pwsh -NoProfile -File .\desktop\Release-Desktop.ps1 -Action Plan
   ```

2. 构建和验收。从干净的 `main` 工作区在 PowerShell 7 会话中运行下列命令。脚本复用 `Build-Desktop.ps1`，将 ZIP 和校验记录放在 `dist/<版本>/`，打包时沿用当前源码提交。只打包时到此结束。

   ```powershell
   .\desktop\Release-Desktop.ps1 -Action Build
   ```

   固定验收包括 ZIP 完整性、包内版本、许可文件、无个人数据，以及从独立解压的副本检查包内后端启动、前端资源和 5 只示例标的。根据本版改动加 `-Check selection` 或 `-Check replay`，两项都需要时用 `-Check selection,replay`。Electron 桌面交互有改动时，还要用隔离副本实际打开窗口检查。

3. 公开发布。根据上一正式版之后的实际改动，在 `.local/` 整理 Markdown 更新说明。脚本复用已验收且与当前提交和检查范围匹配的包，必要时先构建，再提交桌面版本号、推送 `main` 和版本标签。ZIP 上传到 GitHub 草稿，附件大小和 SHA-256 一致后公开发布，最后核对下载链接。

   ```powershell
   .\desktop\Release-Desktop.ps1 -Action Publish -Version 0.1.2 -NotesPath .\.local\release-0.1.2.md
   ```

   中途失败时，修正原因后用同一 `-Version` 重跑对应命令。若源码已变更，先移走与旧提交对应的 ZIP 和 `release-state.json`，再重新构建。若 GitHub 草稿中有未传完的 ZIP 或其他附件，先核对并清理后再重试。核对返回的发布页、下载链接和校验值。

## 代码分工

| 目录 | 职责 |
| --- | --- |
| `frontend/` | React、TypeScript、Vite 与 ECharts。`src/app/` 管理入口、布局及 API 调用，`src/pages/` 和 `src/components/` 组织页面与交互。 |
| `backend/` | Python 与 FastAPI。`app/api/` 提供 HTTP 接口，`app/services/` 实现业务，`app/core/` 管理配置与运行状态。 |
| `desktop/` | Electron 桌面入口、便携版构建脚本与打包依赖。构建时将网页和由 PyInstaller 打包的后端一起放入 App。 |

行情保存在 DuckDB。应用一次读取一套行情库。自选、个股复盘和匿名盲测记录分别使用独立的 SQLite 文件。选股服务从 `daily_bars` 和 `calendar_bars` 读取各周期 K 线；自定义条件定义单独保存在本机 JSON 文件，单次扫描结果只保留在页面状态，不写入历史记录。详情页继续复用共用的个股详情路由和图表；选股导航上下文额外携带首次命中日期与命中区间。训练场次保存所属行情库的标识，以便恢复时使用对应的行情。CSV 的目录配置与行情库的选择分别存储。

同一进程内，日线、分钟线查询和导入使用相同的 DuckDB 连接配置。建立连接时依次执行，避免 DuckDB 1.5.6 在最后一个连接关闭时发生并发开库的句柄冲突。查询、导入事务和外部文件锁重试等待均在这把锁之外。

个股复盘和匿名盲测的 SQLite 表结构在服务启动时统一初始化并按 `PRAGMA user_version` 迁移；普通读取使用只读连接，不在请求中建表、改索引或创建目录。写请求仍使用事务和锁等待，启动迁移失败时相关记录接口返回存储不可用。

匿名盲测的开局弹窗只读取当前行情库的进行中场次。新开局和续练直接使用已返回的本局状态。历史复盘、笔记定位和场次刷新按场次标识读取本局，由后端按揭晓规则返回行情和交易记录。

推进时，同一次图表发布会让适用周期共享已校验的分钟会话，并按周期查找下一决策事件；条件单仍按时间顺序检查推进区间内的事件。优化不改变事件顺序或交易事务边界。

### 用户策略与记录

可选的 V1 日线策略放在人工盲测库旁的 `strategies/v1/`。目录含 `__init__.py`、`v1_daily_signals.py` 和 `v1_daily_strategy.py`，由 `__init__.py` 导出 `DailyBar` 和 `run_strategy`。点击「运行 V1」时后端读取并执行该目录的本地脚本，保存执行时的脚本校验值。策略目录归数据用户目录管理。

策略记录保存在与人工盲测库同目录的独立 SQLite。后端只读提取配对样本，按批次事务写入策略校验值、原场次标识、逐局成交、统计及复盘所用日线。已有记录可独立查看或删除。普通人工训练继续从人工库计算随机选局覆盖。

## 数据保存位置

源码版的全新默认行情库是项目下的 `data/market/market.duckdb`。如有旧版数据，应用可继续登记原库。CSV 目录设置和个人记录写入数据根目录。其优先顺序是 `STARSEEKER_MARKET_DATA_ROOT`、已存在的 `E:\StarSeeker Quant Data`、系统用户数据目录。库列表默认保存在 `%LOCALAPPDATA%\StarSeeker Quant\data\market\libraries.json`，显式设置数据根后随该目录保存。两类默认缓存位于项目的 `.cache/market/` 和 `.cache/detail/`，绘图等界面状态由浏览器保存。源码启动器的日志位于 `%LOCALAPPDATA%\StarSeeker Quant\logs\`。

自定义选股条件、用户策略、自选及训练记录存放在数据根下的 `user/`。界面偏好和绘图保存在浏览器用户配置中。Git 和公开发行包只收录公共源码、文档、测试及公共示例。公开示例使用独立的样例文件。

便携版以下路径均相对于 `StarSeeker Quant.exe` 所在目录。

| 路径 | 内容 |
| --- | --- |
| `data/market/` | 行情库列表 `libraries.json`、CSV 目录设置 `import-settings.json`、默认路径下的行情库与 `demo/` 下的示例工作库。 |
| `data/user/` | 自定义选股条件、用户策略、自选、策略记录、个股复盘及匿名盲测。训练笔记随盲测记录保存。 |
| `cache/market/`、`cache/detail/` | 行情列表快照和个股详情缓存。 |
| `profile/` | 界面设置、绘图和桌面浏览器状态。 |
| `logs/`、`run/`、`temp/` | 日志、后台服务的运行信息和临时文件。 |

打包时，桌面构建脚本通过应用的 CSV 导入流程生成示例库，将库和标的名称放进 `resources/app/examples/market-data/`。全新启动时，本地服务在 `data/market/demo/` 建立工作副本并选中示例库。后续启动沿用已有的行情库登记。删除示例库后，重启会保留删除结果。

迁移便携版时先退出 App，再移动整个应用目录。目录内的行情库以相对路径登记，搬家后仍使用同一库标识。应用目录之外的行情库及已保存的 CSV 来源使用原绝对路径。CSV 来源随目录移动后，在数据配置中重新选择来源。要继续使用与外部库关联的场次，保留该库原路径。

缓存可由行情重新生成。「账户 → 数据配置 → 缓存配置」可以查看、打开目录或清理所选缓存，行情库、自选、训练记录和绘图会保留。

参阅[当前功能](features.md)和[行情数据与导入](market-data.md)。
