from __future__ import annotations

import duckdb

from app.core.config import instrument_data_path


def load_instrument_names(connection: duckdb.DuckDBPyConnection) -> dict[str, str]:
    path = instrument_data_path()
    if not path.is_file():
        return {}

    return dict(
        connection.execute("SELECT symbol, name FROM read_parquet(?)", [str(path)]).fetchall()
    )
