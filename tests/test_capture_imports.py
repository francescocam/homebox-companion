"""Verify the upload-only credential and browser claim boundaries."""

import hashlib
import secrets
from pathlib import Path

import httpx
import pytest

from homebox_companion import HomeboxClient
from homebox_companion.core.config import Settings
from server.app import create_app

ENDPOINT = "/api/capture/imports"
PHOTO = (Path(__file__).parent / "assets" / "single_item_single_image.jpg").read_bytes()


@pytest.mark.asyncio
async def test_photo_import_round_trip_keeps_upload_and_claim_separate(tmp_path):
    token = secrets.token_urlsafe(32)
    digest_file = tmp_path / "codex-upload.sha256"
    digest_file.write_text(hashlib.sha256(token.encode()).hexdigest())
    settings = Settings(_env_file=None, capture_import_token_digest_file=str(digest_file))
    app = create_app(settings)

    def upstream(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/users/self")
        credential = request.headers["authorization"]
        if credential == "Bearer browser-session":
            return httpx.Response(200, json={"id": "browser-owner"})
        if credential == "Bearer another-session":
            return httpx.Response(200, json={"id": "other-owner"})
        return httpx.Response(401)

    async with (
        HomeboxClient(base_url=settings.api_url, transport=httpx.MockTransport(upstream)) as homebox,
        httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://companion.test") as client,
    ):
        app.state.homebox_client = homebox
        files = [("files", ("front.jpg", PHOTO)), ("files", ("label.jpg", PHOTO))]
        data = {"group_sizes": "[2]"}

        assert (await client.post(ENDPOINT, files=files, data=data)).status_code == 401
        assert (
            await client.post(ENDPOINT, headers={"Authorization": "Bearer browser-session"}, files=files, data=data)
        ).status_code == 401
        upload = {"Authorization": f"Bearer {token}"}
        bad_groups = await client.post(ENDPOINT, files=files, data={"group_sizes": "[1]"}, headers=upload)
        assert bad_groups.status_code == 400
        bad_photo = await client.post(
            ENDPOINT, files=[("files", ("bad.jpg", b"invalid"))], data={"group_sizes": "[1]"}, headers=upload
        )
        assert bad_photo.status_code == 400
        staged = await client.post(ENDPOINT, files=files, data=data, headers=upload)
        assert staged.status_code == 201
        assert staged.headers["cache-control"] == "no-store"
        assert staged.json()["photo_count"] == 2
        claim = {"X-Capture-Import": staged.json()["id"]}

        assert (await client.post(f"{ENDPOINT}/claim", headers={**upload, **claim})).status_code == 401
        browser = {"Authorization": "Bearer browser-session", **claim}
        assert (await client.get(f"{ENDPOINT}/photos/0", headers=browser)).status_code == 404
        response = await client.post(f"{ENDPOINT}/claim", headers=browser)
        assert response.json() == {"names": ["front.jpg", "label.jpg"], "group_sizes": [2]}

        other = {"Authorization": "Bearer another-session", **claim}
        assert (await client.post(f"{ENDPOINT}/claim", headers=other)).status_code == 404
        assert (await client.get(f"{ENDPOINT}/photos/0", headers=other)).status_code == 404
        fetched = await client.get(f"{ENDPOINT}/photos/0", headers=browser)
        assert fetched.status_code == 200 and fetched.content == PHOTO
        assert fetched.headers["cache-control"] == "no-store"
        assert (await client.delete(ENDPOINT, headers=browser)).status_code == 204
        assert (await client.post(f"{ENDPOINT}/claim", headers=browser)).status_code == 404
