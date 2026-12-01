"""Keep stream tokens out of uvicorn's access log.

<audio> and HLS cannot send an Authorization header, so every stream URL carries its token as
`?token=`, and uvicorn's access log prints the whole request target. A WebKit listener on a mix
adds a playlist refresh and a segment request every few seconds. The filter rewrites the value
before any handler formats the record; the rest of the line is untouched."""
import logging
import re

_TOKEN = re.compile(r"([?&]token=)[^&\s\"']+")


class RedactTokens(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(_TOKEN.sub(r"\1…", a) if isinstance(a, str) else a for a in record.args)
        if isinstance(record.msg, str):
            record.msg = _TOKEN.sub(r"\1…", record.msg)
        return True


def install() -> None:
    log = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, RedactTokens) for f in log.filters):
        log.addFilter(RedactTokens())
