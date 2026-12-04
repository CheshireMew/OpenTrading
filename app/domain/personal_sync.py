"""Opaque, client-encrypted personal-data snapshots."""

import base64
import binascii
from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_SYNC_BLOB_BYTES = 1024 * 1024
MAX_SYNC_MANIFEST_BYTES = 4 * 1024 * 1024
MAX_SYNC_BLOBS = 16384


def encrypted_bytes(value, maximum):
    try:
        decoded = base64.b64decode(value + "=" * ((4 - len(value) % 4) % 4), altchars=b"-_", validate=True)
        if not 28 <= len(decoded) <= maximum:
            raise ValueError()
        if base64.urlsafe_b64encode(decoded).decode().rstrip("=") != value:
            raise ValueError()
        return decoded
    except (ValueError, TypeError, binascii.Error):
        raise ValueError("同步密文格式或大小无效") from None


class PersonalSyncLimits(BaseModel):
    maxVaultBytes: int
    maxBlobBytes: int = MAX_SYNC_BLOB_BYTES
    maxManifestBytes: int = MAX_SYNC_MANIFEST_BYTES
    maxBlobs: int = MAX_SYNC_BLOBS


class PersonalSyncBlob(BaseModel):
    model_config = ConfigDict(extra="forbid")
    data: str = Field(max_length=(MAX_SYNC_BLOB_BYTES + 2) // 3 * 4)

    @field_validator("data")
    @classmethod
    def valid_ciphertext(cls, value):
        encrypted_bytes(value, MAX_SYNC_BLOB_BYTES)
        return value


class PersonalSyncCommit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expectedRevision: int = Field(ge=0)
    manifest: str = Field(max_length=(MAX_SYNC_MANIFEST_BYTES + 2) // 3 * 4)
    blobs: list[str] = Field(max_length=MAX_SYNC_BLOBS)

    @field_validator("manifest")
    @classmethod
    def valid_ciphertext(cls, value):
        encrypted_bytes(value, MAX_SYNC_MANIFEST_BYTES)
        return value

    @field_validator("blobs")
    @classmethod
    def valid_references(cls, value):
        import re

        if len(value) != len(set(value)) or any(not re.fullmatch("[a-f0-9]{64}", key) for key in value):
            raise ValueError("同步数据块引用无效")
        return value


class PersonalSyncState(BaseModel):
    revision: int
    manifest: str | None
    updatedAt: int
    bytesUsed: int


class PersonalSyncNotFound(KeyError):
    pass


class PersonalSyncConflict(ValueError):
    pass


class PersonalSyncLimit(ValueError):
    pass
