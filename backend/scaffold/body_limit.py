"""A cap on the request body, applied before anything reads it.

Without one, a multipart POST is fully spooled by the parser before the
endpoint's dependencies run — so before authentication, before the rate limit,
and before the per-file 5 MB check inside the handler. An anonymous caller can
make the server write megabytes to disk for every request and collect a 401 for
it, and file parts an endpoint does not even declare are spooled just the same,
because the parser reads the whole body before FastAPI decides which fields it
wanted.

The cap therefore has to live above the application, in the ASGI layer:

  * A declared Content-Length over the limit is refused outright — nothing is
    read at all, which is the case that matters for a flood.
  * A chunked request declares no length, so its body is read here, counted,
    and abandoned the moment it goes over. At most `limit` bytes are ever
    held, and the endpoint is never entered.
  * A request that fits is passed through with its receive channel untouched,
    so the multipart parser still streams and still spools to disk rather than
    being buffered whole in memory.

The global ceiling matches Caddy; it also applies to all Railway HTTP
methods, including bodies sent without a declared Content-Length.
"""
import logging

logger = logging.getLogger(__name__)

# DELETE is here because this app has one that carries a body
# (DELETE /api/push/subscribe); the ceiling costs it nothing.
GLOBAL_BODY_LIMIT = 16_000_000  # Caddy 16 MB (decimal)
_BODY_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


class BodyLimitMiddleware:
    """Reject a request body larger than the limit for its path.

    `limits` is (path prefix, max bytes), longest prefix wins; `default` covers
    everything else.
    """

    def __init__(self, app, limits: tuple[tuple[str, int], ...] = (), default: int = 1024 * 1024,
                 *, preflight_only: bool = False):
        self.app = app
        self.limits = tuple(sorted(limits, key=lambda item: len(item[0]), reverse=True))
        self.default = default
        self.preflight_only = preflight_only

    def limit_for(self, path: str) -> int:
        for prefix, limit in self.limits:
            if path == prefix or path.startswith(prefix):
                return min(limit, GLOBAL_BODY_LIMIT)
        return min(self.default, GLOBAL_BODY_LIMIT)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        if self.preflight_only:
            names = {key for key, _ in scope.get("headers", [])}
            if scope.get("method") != "OPTIONS" or not {b"origin", b"access-control-request-method"} <= names:
                await self.app(scope, receive, send)
                return

        limit = (self.limit_for(scope.get("path", ""))
                 if scope.get("method") in _BODY_METHODS else GLOBAL_BODY_LIMIT)
        lengths = [v for k, v in scope.get("headers", []) if k == b"content-length"]
        if len(lengths) > 1:
            await self._too_large(scope, send, limit)
            return
        raw_length = lengths[0] if lengths else None

        if raw_length is not None:
            try:
                if not raw_length.isdigit():
                    raise ValueError
                declared = int(raw_length)
            except ValueError:
                await self._too_large(scope, send, limit)
                return
            if declared > limit:
                await self._too_large(scope, send, limit)
                return
            # The server enforces the length it was given, so nothing more than
            # `declared` bytes can arrive. Leave the stream alone.
            await self.app(scope, receive, send)
            return

        # No declared length: chunked. Read it here so the count is ours, then
        # replay it to the app if it stayed under the limit.
        buffered, over = await self._buffer(receive, limit)
        if over:
            await self._too_large(scope, send, limit)
            return
        await self.app(scope, _replay(buffered, receive), send)

    @staticmethod
    async def _buffer(receive, limit: int) -> tuple[list[dict], bool]:
        messages: list[dict] = []
        total = 0
        while True:
            message = await receive()
            if message["type"] != "http.request":
                messages.append(message)  # http.disconnect — hand it on as-is
                return messages, False
            total += len(message.get("body", b""))
            if total > limit:
                return messages, True
            messages.append(message)
            if not message.get("more_body", False):
                return messages, False

    async def _too_large(self, scope, send, limit: int) -> None:
        logger.warning(
            "Refused an oversized request body on %s %s (limit %d bytes)",
            scope.get("method"), scope.get("path"), limit,
        )
        body = (
            b'{"detail":"Request body too large (limit '
            + str(limit // (1024 * 1024) if limit != GLOBAL_BODY_LIMIT else 16).encode()
            + b' MB)"}'
        )
        await send({
            "type": "http.response.start",
            "status": 413,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
                (b"connection", b"close"),
            ],
        })
        await send({"type": "http.response.body", "body": body})


def _replay(messages: list[dict], downstream_receive):
    """Hand the buffered messages back to the app, in order."""
    async def receive():
        if messages:
            return messages.pop(0)
        return await downstream_receive()
    return receive
