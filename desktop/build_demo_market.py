"""在打包时用应用的 CSV 导入规则生成示例行情库。"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import duckdb


PERIODS = ("daily", "weekly", "monthly", "1min", "5min", "15min", "30min", "60min")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
    from app.services.market_import import import_folder

    output = args.output.resolve()
    output.mkdir(parents=True)
    database = output / "market.duckdb"

    with TemporaryDirectory(dir=output.parent) as scratch, ZipFile(args.archive) as archive:
        source = Path(scratch)
        archive.extractall(source)
        for period in PERIODS:
            report = import_folder(
                database, period, source / period, lambda _: None, legacy_daily=None, legacy_intraday=None,
            )
            if report["files_done"] != 5 or report["errors"] or not report["added"]:
                raise ValueError(f"示例行情 {period} 导入不完整：{report}")
            print(f"示例行情 {period}：{report['added']} 根 K 线", flush=True)

        with duckdb.connect() as connection:
            names = connection.read_csv(str(source / "names.csv"), header=True, all_varchar=True)
            if names.columns != ["symbol", "name"] or len(names.fetchall()) != 5:
                raise ValueError("示例行情缺少完整的证券代码和名称。")
            names.write_parquet(str(output / "instruments.parquet"))


if __name__ == "__main__":
    main()
