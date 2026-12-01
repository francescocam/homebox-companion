"""Stage photos from local tools and claim them with a verified Companion session."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel
from starlette.datastructures import UploadFile

from homebox_companion.ai.images import validate_image_bytes

from ..dependencies import get_authenticated_user, validate_file_size
from ..services.capture_imports import CaptureImports, ImportPhoto
from ..services.image_processing import run_image_processing

router = APIRouter(prefix="/capture/imports")
NO_STORE = {"Cache-Control": "no-store"}


class StagedImport(BaseModel):
    id: str
    photo_count: int


class ClaimedImport(BaseModel):
    names: list[str]
    group_sizes: list[int]


async def require_upload_token(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
) -> None:
    digest_file = request.app.state.settings.capture_import_token_digest_file
    if not digest_file:
        raise HTTPException(404, "Photo uploads from Codex are disabled.")
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        raise HTTPException(401, "A valid Companion upload token is required.")
    try:
        expected = Path(digest_file).read_bytes().strip()
    except OSError as exc:
        raise HTTPException(503, "The Companion upload credential is unavailable.") from exc
    # A random 256-bit bearer token leaves only its SHA-256 verifier on Companion.
    actual = hashlib.sha256(token.encode("ascii")).hexdigest().encode("ascii")
    if not hmac.compare_digest(actual, expected):
        raise HTTPException(401, "A valid Companion upload token is required.")


def _owner(user: dict[str, object]) -> str:
    identity = user.get("id")
    if not isinstance(identity, str) or not identity:
        raise HTTPException(401, "A verified Homebox user is required.")
    return identity


def _group_sizes(raw: object, count: int) -> list[int]:
    try:
        sizes = json.loads(raw) if isinstance(raw, str) else None
    except ValueError:
        sizes = None
    if (
        not isinstance(sizes, list)
        or not sizes
        or any(type(size) is not int or size < 1 for size in sizes)
        or sum(sizes) != count
    ):
        raise HTTPException(400, "The photo groups must account for every uploaded file.")
    return sizes


async def _photo(file: UploadFile, request: Request) -> ImportPhoto:
    settings = request.app.state.settings
    contents = await validate_file_size(file, settings)
    if len(contents) > settings.capture_max_file_size_mb * 1024 * 1024:
        raise HTTPException(413, f"Photo exceeds the Capture limit of {settings.capture_max_file_size_mb}MB.")
    # HEIC/HEIF originals are decoded and converted by the existing Capture validator.
    is_heif = contents[4:8] == b"ftyp" and contents[8:12] in {
        b"heic",
        b"heix",
        b"hevc",
        b"hevx",
        b"mif1",
        b"msf1",
    }
    try:
        mime = "image/heic" if is_heif else await run_image_processing(validate_image_bytes, contents)
    except ValueError as exc:
        raise HTTPException(400, "Choose valid JPEG, PNG, WebP, GIF or HEIC/HEIF photos.") from exc
    name = Path((file.filename or "").replace("\\", "/")).name[:200] or "Photo"
    return ImportPhoto(name, mime, contents)


@router.post("", status_code=201, dependencies=[Depends(require_upload_token)])
async def stage_import(request: Request, response: Response) -> StagedImport:
    # Parse the multipart body only after authenticating the upload-only credential.
    if request.headers.get("content-type", "").split(";", 1)[0].lower() != "multipart/form-data":
        raise HTTPException(415, "Send photos as multipart form data.")
    async with request.form(max_files=request.app.state.settings.capture_max_images, max_fields=1) as form:
        entries = form.getlist("files")
        sizes = _group_sizes(form.get("group_sizes"), len(entries))
        photos: list[ImportPhoto] = []
        for entry in entries:
            if not isinstance(entry, UploadFile):
                raise HTTPException(400, "Expected an image file.")
            photos.append(await _photo(entry, request))
    imports: CaptureImports = request.app.state.capture_imports
    response.headers.update(NO_STORE)
    return StagedImport(id=imports.stage(photos, sizes), photo_count=len(photos))


@router.post("/claim")
async def claim_import(
    request: Request,
    response: Response,
    user: Annotated[dict[str, object], Depends(get_authenticated_user)],
    x_capture_import: Annotated[str, Header()],
) -> ClaimedImport:
    imports: CaptureImports = request.app.state.capture_imports
    batch = imports.get(x_capture_import, _owner(user), claim=True)
    response.headers.update(NO_STORE)
    return ClaimedImport(names=[photo.name for photo in batch.photos], group_sizes=batch.group_sizes)


@router.get("/photos/{index}")
async def download_photo(
    index: int,
    request: Request,
    user: Annotated[dict[str, object], Depends(get_authenticated_user)],
    x_capture_import: Annotated[str, Header()],
) -> Response:
    imports: CaptureImports = request.app.state.capture_imports
    batch = imports.get(x_capture_import, _owner(user))
    if not 0 <= index < len(batch.photos):
        raise HTTPException(404, "Photo not found.")
    photo = batch.photos[index]
    return Response(photo.contents, media_type=photo.mime, headers=NO_STORE)


@router.delete("", status_code=204)
async def complete_import(
    request: Request,
    user: Annotated[dict[str, object], Depends(get_authenticated_user)],
    x_capture_import: Annotated[str, Header()],
) -> Response:
    imports: CaptureImports = request.app.state.capture_imports
    imports.complete(x_capture_import, _owner(user))
    return Response(status_code=204, headers=NO_STORE)
