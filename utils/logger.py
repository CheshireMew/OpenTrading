import logging
import os
import sys
from pathlib import Path
from logging.handlers import RotatingFileHandler


def exception_location(exc: BaseException) -> str:
    """Keep the failure site without formatting exception values or local variables."""
    tb = exc.__traceback__
    if tb is None:
        return type(exc).__name__
    while tb.tb_next is not None:
        tb = tb.tb_next
    code = tb.tb_frame.f_code
    return f"{type(exc).__name__} at {Path(code.co_filename).name}:{tb.tb_lineno} ({code.co_name})"


def _http_log_filter(record: logging.LogRecord) -> bool:
    # These transports otherwise log the original query even after our handler
    # has redacted it. Uvicorn also logs the exception re-raised by Starlette.
    args = record.args
    if isinstance(args, tuple) and len(args) == 5:
        if record.name == "uvicorn.access":
            record.args = (*args[:2], str(args[2]).partition("?")[0], *args[3:])
        elif record.name == "httpx" and str(record.msg).startswith("HTTP Request:"):
            record.args = (args[0], getattr(args[1], "host", None) or "upstream", *args[2:])
    if (record.name == "uvicorn.error" and str(record.msg).startswith("Exception in ASGI application")
            and record.exc_info and record.exc_info[1] is not None):
        record.msg = "Exception in ASGI application: %s"
        record.args = (exception_location(record.exc_info[1]),)
        record.exc_info = record.exc_text = None
    return True


def install_http_log_filters() -> None:
    for name in ("uvicorn.access", "uvicorn.error", "httpx"):
        logging.getLogger(name).addFilter(_http_log_filter)


def setup_logger(name="AI-Guide"):
    """
    配置并返回一个标准的 logger
    支持: 控制台输出 + 可选文件输出（RotatingFileHandler）
    """
    logger = logging.getLogger(name)

    # 防止重复添加 handler
    if logger.handlers:
        return logger

    from config import settings
    level = getattr(logging, settings.LOG_LEVEL.upper(), logging.INFO)
    logger.setLevel(level)

    # 时区转换器
    from utils.time import now_in_timezone
    def time_converter(seconds):
        return now_in_timezone().timetuple()

    # 日志格式
    formatter = logging.Formatter(
        '%(asctime)s [%(levelname)s] - %(message)s',
        datefmt='%Y-%m-%d %H:%M:%S'
    )
    formatter.converter = time_converter

    # 1. 控制台 Handler（始终启用）
    console_handler = logging.StreamHandler(sys.stdout)
    console_handler.setLevel(level)
    console_handler.setFormatter(formatter)
    logger.addHandler(console_handler)

    # 2. 文件 Handler（可选，通过 LOG_FILE 环境变量启用）
    log_file = os.getenv("LOG_FILE", "")
    if log_file:
        log_path = Path(log_file)
        log_path.parent.mkdir(parents=True, exist_ok=True)

        file_handler = RotatingFileHandler(
            str(log_path),
            maxBytes=10 * 1024 * 1024,  # 10MB per file
            backupCount=5,
            encoding='utf-8',
        )
        file_handler.setLevel(level)
        file_handler.setFormatter(formatter)
        logger.addHandler(file_handler)

    return logger


# 全局单例 logger
logger = setup_logger()
