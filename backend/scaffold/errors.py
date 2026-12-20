"""Errors whose messages are written for the caller.

A service or tool raises PublicValidationError when the caller can act on the
message: a bad argument, a refused state, a missing row. The MCP transport
shows that message to the tool caller. Any other exception — including a
plain ValueError from deep inside a library or a result builder — is an
unexpected failure: the transport answers with its generic error and keeps
the detail in the server log, so an internal message cannot leak just
because it happened to be raised as a ValueError.

It subclasses ValueError so existing `except ValueError` handling in HTTP
routers and service callers keeps working unchanged.
"""


class PublicValidationError(ValueError):
    """An intentional, caller-facing validation failure."""
