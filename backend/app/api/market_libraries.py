from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.services.market_import_jobs import MarketImportBusyError
from app.services.market_libraries import activate_library, add_library, delete_library, library_state


router = APIRouter(prefix="/api/market-libraries", tags=["market-libraries"])


class LibraryDirectory(BaseModel):
    directory: str


@router.get("")
def get_libraries() -> dict:
    return library_state()


def _change(operation, value: str) -> dict:
    try:
        return operation(value)
    except MarketImportBusyError as exc:
        raise HTTPException(409, str(exc)) from exc
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("")
def register_library(request: LibraryDirectory) -> dict:
    return _change(add_library, request.directory)


@router.post("/{library_id}/activate")
def use_library(library_id: str) -> dict:
    return _change(activate_library, library_id)


@router.delete("/{library_id}")
def remove_library(library_id: str) -> dict:
    return _change(delete_library, library_id)
