from __future__ import annotations

from copy import deepcopy
from pathlib import Path
from typing import Any

from app.services.config_file import mask_secret, read_json_object, write_json_object
from config import settings


LLM_PROVIDER_PRESETS: dict[str, dict[str, Any]] = {
    "deepseek": {
        "id": "deepseek",
        "label": "DeepSeek",
        "baseUrl": "https://api.deepseek.com/v1",
        "defaultModel": "deepseek-chat",
        "supportsReasoning": True,
        "structuredOutputMode": "json_object",
    },
    "openai": {
        "id": "openai",
        "label": "OpenAI",
        "baseUrl": "https://api.openai.com/v1",
        "defaultModel": "gpt-5.2-chat-latest",
        "supportsReasoning": False,
        "structuredOutputMode": "json_schema",
    },
    "gemini": {
        "id": "gemini",
        "label": "Google Gemini",
        "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai/",
        "defaultModel": "gemini-2.5-pro",
        "supportsReasoning": False,
        "structuredOutputMode": "json_schema",
    },
    "anthropic": {
        "id": "anthropic",
        "label": "Anthropic Claude",
        "baseUrl": "https://api.anthropic.com/v1",
        "defaultModel": "claude-opus-4-6",
        "supportsReasoning": False,
        "structuredOutputMode": "anthropic_json_schema",
    },
    "glm": {
        "id": "glm",
        "label": "GLM",
        "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
        "defaultModel": "GLM-5.1",
        "supportsReasoning": False,
        "structuredOutputMode": "json_object",
    },
    "siliconflow": {
        "id": "siliconflow",
        "label": "SiliconFlow",
        "baseUrl": "https://api.siliconflow.cn/v1",
        "defaultModel": "deepseek-ai/DeepSeek-V3.2",
        "supportsReasoning": False,
        "structuredOutputMode": "json_object",
    },
    "minimax": {
        "id": "minimax",
        "label": "MiniMax",
        "baseUrl": "https://api.minimaxi.com/v1",
        "defaultModel": "MiniMax-M2.7",
        "supportsReasoning": False,
        "structuredOutputMode": "json_object",
    },
    "custom": {
        "id": "custom",
        "label": "Custom / Local",
        "baseUrl": "",
        "defaultModel": "",
        "supportsReasoning": False,
        "structuredOutputMode": "json_object",
    },
}


class LlmConfigService:
    def __init__(self, config_path: Path | None = None) -> None:
        self.config_path = config_path or settings.LLM_CONFIG_PATH

    def list_presets(self) -> list[dict[str, Any]]:
        return [deepcopy(item) for item in LLM_PROVIDER_PRESETS.values()]

    def read_config(self) -> dict[str, Any]:
        resolved = self.read_effective_config()

        return {
            "provider": resolved["provider"],
            "apiKey": "",
            "apiKeySet": bool(resolved["apiKey"]),
            "apiKeyPreview": mask_secret(resolved["apiKey"]),
            "baseUrl": resolved["baseUrl"],
            "modelId": resolved["modelId"],
            "reasoningEnabled": resolved["reasoningEnabled"],
            "presets": self.list_presets(),
        }

    def read_effective_config(self) -> dict[str, Any]:
        raw = read_json_object(self.config_path)
        provider = self._resolve_provider(raw.get("provider"))
        preset = LLM_PROVIDER_PRESETS[provider]
        reasoning_enabled = bool(raw.get("reasoningEnabled", settings.AI_MODEL == "deepseek-reasoner"))
        api_key = (
            str(raw.get("apiKey") or "").strip()
            if "apiKey" in raw
            else (str(settings.DEEPSEEK_API_KEY or "").strip() if provider == "deepseek" else "")
        )

        if provider == "custom":
            base_url = str(raw.get("baseUrl") or "").strip()
            model_id = str(raw.get("modelId") or "").strip()
            structured_output_mode = self._resolve_structured_output_mode(raw.get("structuredOutputMode"))
        else:
            base_url = preset["baseUrl"]
            model_id = self._preset_model(provider, reasoning_enabled)
            structured_output_mode = str(preset["structuredOutputMode"])

        return {
            "provider": provider,
            "apiKey": api_key,
            "baseUrl": base_url,
            "modelId": model_id,
            "reasoningEnabled": reasoning_enabled if provider == "deepseek" else False,
            "structuredOutputMode": structured_output_mode,
        }

    def save_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self.read_effective_config()
        provider = self._resolve_provider(payload.get("provider"))
        preset = LLM_PROVIDER_PRESETS[provider]
        reasoning_enabled = bool(payload.get("reasoningEnabled")) if provider == "deepseek" else False

        if provider == "custom":
            base_url = str(payload.get("baseUrl") or "").strip()
            model_id = str(payload.get("modelId") or "").strip()
            structured_output_mode = self._resolve_structured_output_mode(payload.get("structuredOutputMode"))
        else:
            base_url = preset["baseUrl"]
            model_id = self._preset_model(provider, reasoning_enabled)
            structured_output_mode = str(preset["structuredOutputMode"])

        # Null means "keep" only for the same destination. Never route a
        # preset credential (including an environment key) to a different URL.
        same_target = (
            existing["provider"] == provider
            and existing["baseUrl"].rstrip("/") == base_url.rstrip("/")
        )
        api_key = existing["apiKey"] if same_target else ""
        if payload.get("apiKey") is not None:
            api_key = str(payload["apiKey"]).strip()

        saved = {
            "provider": provider,
            "apiKey": api_key,
            "baseUrl": base_url,
            "modelId": model_id,
            "reasoningEnabled": reasoning_enabled,
            "structuredOutputMode": structured_output_mode,
        }
        write_json_object(self.config_path, saved)
        return self.read_config()

    def _resolve_provider(self, value: Any) -> str:
        return str(value) if value in LLM_PROVIDER_PRESETS else "deepseek"

    def _preset_model(self, provider: str, reasoning_enabled: bool) -> str:
        if provider == "deepseek" and reasoning_enabled:
            return "deepseek-reasoner"
        return str(LLM_PROVIDER_PRESETS[provider]["defaultModel"])

    def _resolve_structured_output_mode(self, value: Any) -> str:
        resolved = str(value or "json_object")
        if resolved not in {"json_schema", "json_object"}:
            return "json_object"
        return resolved
