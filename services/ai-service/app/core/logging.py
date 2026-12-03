from contextvars import ContextVar
import json
import logging
import re
from datetime import datetime, timezone

request_id_ctx: ContextVar[str] = ContextVar("request_id", default="-")

_SECRET_PATTERN = re.compile(
    r"(?i)(x-internal-token|authorization|api[_-]?key|token|secret)\s*[:=]\s*([^\s,;]+)"
)


def redact_secrets(text: str) -> str:
    """Mask accidental secret values inside log strings."""
    return _SECRET_PATTERN.sub(r"\1=[REDACTED]", text)


class JsonLogFormatter(logging.Formatter):
    """Structured single-line JSON log formatter with request_id correlation."""

    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "request_id": request_id_ctx.get(),
            "message": redact_secrets(record.getMessage()),
        }
        return json.dumps(payload, ensure_ascii=True)


def configure_logging(level: str = "INFO") -> None:
    """Configure root logger for structured JSON output."""
    handler = logging.StreamHandler()
    handler.setFormatter(JsonLogFormatter())

    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(level)
