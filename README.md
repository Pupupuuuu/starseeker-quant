# 觅星量化 StarSeeker Quant

在本机回放历史 K 线，练习看盘和模拟买卖。你可以选择一只股票从指定日期开始，也可以随机开启匿名盲测，随着行情逐步揭晓做出判断。练习结束后，在图上回看成交、核对每笔盈亏并记录笔记。

**Windows x64 便携版内置 5 只虚构标的一年行情，解压即可开始练习。**

![交易复盘画面，K 线上的阶梯盈亏色带连接两笔买入与一次卖出，右侧显示单局结果](document/images/trade-review.jpg)

*交易复盘。标的行情来自内置虚构样例，成交来自模拟练习。*

## Windows 便携版

1. 版本发布后，从 [GitHub Releases](https://github.com/Pupupuuuu/starseeker-quant/releases) 下载 `StarSeeker-Quant-<版本>-windows-x64.zip`，完整解压到可写目录。
2. 双击 `StarSeeker Quant.exe`。应用直接打开「个股」，可点击示例标的看图。
3. 从侧栏进入「盲测 → 开始盲测」。想用自己的行情，可在「账户 → 数据配置 → 行情数据库」添加并切换行情库，再导入 CSV。

[示例行情与导入说明](document/market-data.md) · [从源码启动](document/architecture.md#从源码在-windows-启动) · [构建便携版](document/architecture.md#构建-windows-便携版)

## 功能亮点

### 匿名盲测与多周期回放

随机抽取标的和历史区间，训练中隐藏标的身份。日线和分钟图随同一个模拟时点更新，行情逐步揭晓。也可从个股详情针对指定日期练习。

![匿名盲测中并排显示日线和 5 分钟线，右侧为模拟买卖面板](document/images/anonymous-replay.jpg)

*同一模拟时点的日线与 5 分钟线。行情来自内置虚构样例。*

### 逐笔交易复盘

通过图上的买卖点和阶梯盈亏色带，看清一次卖出对应哪些买入批次。可给 K 线或成交添加笔记，留住当时的判断。

### 跨场次训练统计

比较账户收益和标的同期表现，查看回撤、胜率和历史场次，回到对应的复盘查看细节。

![训练总览展示三局练习的胜率、回撤、收益分布和同期标的对比](document/images/training-overview.jpg)

*三局模拟练习的训练总览。行情来自内置虚构样例。*

## 仓库结构

阅读代码可以从 `frontend/src/main.tsx`、`backend/app/main.py` 和 `desktop/main.cjs` 三个入口开始。桌面窗口复用同一套前端与本地 API。行情存储使用 DuckDB，自选与训练记录使用 SQLite。

| 路径 | 内容与入口 |
| --- | --- |
| [`frontend/`](frontend/) | React、TypeScript 与 ECharts。应用入口 [`src/main.tsx`](frontend/src/main.tsx)，盲测、训练总览等页面在 [`src/pages/`](frontend/src/pages/)，图表与交易组件在 [`src/components/`](frontend/src/components/)。 |
| [`backend/`](backend/) | Python 与 FastAPI。入口 [`app/main.py`](backend/app/main.py)，HTTP 路由在 [`app/api/`](backend/app/api/)，行情导入、回放和模拟成交逻辑在 [`app/services/`](backend/app/services/)。 |
| [`desktop/`](desktop/) | Electron 桌面入口 [`main.cjs`](desktop/main.cjs)，构建脚本 [`Build-Desktop.ps1`](desktop/Build-Desktop.ps1)。桌面后端入口是 [`backend/desktop_server.py`](backend/desktop_server.py)。 |
| [`examples/market-data/`](examples/market-data/) | 虚构示例行情的 CSV 压缩包和生成脚本。 |
| [`document/`](document/) | 功能说明、行情导入、工程架构和路线图。正式截图在 [`images/`](document/images/)。 |

`dist/` 保存本地打包产物，`data/` 和 `.cache/` 保存本地行情及缓存，`.local/` 保存临时工作材料。这些目录由 Git 忽略。

## 详细文档

- [功能说明](document/features.md)
- [行情数据与导入](document/market-data.md)
- [工程架构与构建](document/architecture.md)
- [路线图](document/roadmap.md)

## 使用说明

本项目用于历史行情学习与模拟交易练习，不连接券商或提交真实委托。示例标的与行情均为虚构。模拟成交和统计结果仅供回顾练习，不代表真实市场成交或未来表现，也不构成投资建议。导入自有行情时，请遵守数据来源的使用与分发条款。

## 开源许可

觅星量化的自有代码、文档和内置虚构示例行情采用 [MIT 许可证](LICENSE)。第三方组件继续适用各自的许可证，用户自行导入的行情适用其数据来源的条款。
