"""Small verified public archives; never downloads tick files or writes ZIPs."""
from __future__ import annotations

import asyncio
import hashlib
import io
import zipfile

import httpx


class BinanceDerivativesArchive:
    BASE = "https://data.binance.vision/"

    def __init__(self, transport=None):
        self.client = httpx.AsyncClient(timeout=25, transport=transport, limits=httpx.Limits(max_connections=3))
        self.semaphore = asyncio.Semaphore(3)

    async def read(self, path):
        async with self.semaphore:
            async with self.client.stream("GET", self.BASE + path) as response:
                if response.status_code == 404:
                    return None
                response.raise_for_status()
                chunks, size = [], 0
                async for chunk in response.aiter_bytes():
                    size += len(chunk)
                    if size > 2_000_000:
                        raise ValueError("Hourly archive exceeds the bounded download size")
                    chunks.append(chunk)
            data = b"".join(chunks)
            checksum = await self.client.get(self.BASE + path + ".CHECKSUM")
            checksum.raise_for_status()
            expected = checksum.text.split()[0].lower()
            digest = hashlib.sha256(data).hexdigest()
            if digest != expected:
                raise ValueError("Binance archive checksum mismatch")
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                files = archive.infolist()
                if len(files) != 1 or files[0].file_size > 10_000_000:
                    raise ValueError("Unexpected Binance archive contents")
                content = archive.read(files[0]).decode("utf-8-sig")
            return content, digest

    async def close(self):
        await self.client.aclose()
