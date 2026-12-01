"""Short-lived photo batches waiting to be imported into a browser scan."""

from __future__ import annotations

import secrets
import time
from dataclasses import dataclass

from fastapi import HTTPException

IMPORT_TTL_SECONDS = 24 * 60 * 60
MAX_PENDING_BYTES = 192 * 1024 * 1024
MAX_PENDING_BATCHES = 32


@dataclass(frozen=True)
class ImportPhoto:
    name: str
    mime: str
    contents: bytes


@dataclass
class CaptureBatch:
    photos: list[ImportPhoto]
    group_sizes: list[int]
    expires_at: float
    size: int
    owner: str | None = None


class CaptureImports:
    """Keep staged photos out of persistent settings and backups."""

    def __init__(self) -> None:
        self.batches: dict[str, CaptureBatch] = {}

    def expire(self) -> None:
        now = time.monotonic()
        for key in [key for key, batch in self.batches.items() if batch.expires_at <= now]:
            del self.batches[key]

    def stage(self, photos: list[ImportPhoto], group_sizes: list[int]) -> str:
        self.expire()
        size = sum(len(photo.contents) for photo in photos)
        if (
            len(self.batches) >= MAX_PENDING_BATCHES
            or sum(batch.size for batch in self.batches.values()) + size > MAX_PENDING_BYTES
        ):
            raise HTTPException(503, "The photo import queue is full. Open existing imports before trying again.")
        key = secrets.token_urlsafe(32)
        self.batches[key] = CaptureBatch(photos, group_sizes, time.monotonic() + IMPORT_TTL_SECONDS, size)
        return key

    def get(self, key: str, owner: str, *, claim: bool = False) -> CaptureBatch:
        self.expire()
        batch = self.batches.get(key)
        if batch and claim and batch.owner is None:
            batch.owner = owner
        if batch is None or batch.owner != owner:
            raise HTTPException(404, "This photo import is unavailable. Send the photos from Codex again.")
        return batch

    def complete(self, key: str, owner: str) -> None:
        self.get(key, owner)
        del self.batches[key]
