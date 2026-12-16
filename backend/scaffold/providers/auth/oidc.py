"""Generic OIDC auth provider — works with any standards-compliant IdP.

Configure via OIDC_PROVIDERS environment variable (JSON array):

  [
    {
      "name": "google",
      "label": "Google",
      "client_id": "...",
      "client_secret": "...",
      "discovery_url": "https://accounts.google.com/.well-known/openid-configuration"
    },
    {
      "name": "azure",
      "label": "Azure AD",
      "client_id": "...",
      "client_secret": "...",
      "discovery_url": "https://login.microsoftonline.com/{tenant}/v2.0/.well-known/openid-configuration",
      "subject_claim": "oid"
    }
  ]

subject_claim defaults to "sub". Set to "oid" for Azure Entra ID, where the
object ID is the stable per-user identifier across client apps.

prompt defaults to "select_account" so a user who is signed into more than one
account at the IdP always gets the account chooser instead of being silently
logged straight back in as whoever they were before. Set it to "" to omit the
parameter entirely, or to any other OIDC prompt value ("login", "consent", ...).
"""

import json
import os
from dataclasses import dataclass, field
from urllib.parse import urlencode

import httpx
from joserfc import jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet
from joserfc.jwt import JWTClaimsRegistry

from .base import UserIdentity

# Process-lifetime caches — refreshed on restart (sufficient for cert rotation windows)
_oidc_config_cache: dict[str, dict] = {}
_jwks_cache: dict[str, KeySet] = {}


class ProviderUnavailable(Exception):
    """Discovery or signing metadata cannot be used for this attempt."""


def _metadata(url: str) -> dict:
    resp = httpx.get(url, timeout=10)
    resp.raise_for_status()
    try:
        data = resp.json()
    except ValueError:
        raise ProviderUnavailable from None
    if not isinstance(data, dict):
        raise ProviderUnavailable
    return data


def _fetch_oidc_config(discovery_url: str) -> dict:
    if discovery_url not in _oidc_config_cache:
        data = _metadata(discovery_url)
        required = ("issuer", "authorization_endpoint", "token_endpoint", "jwks_uri")
        if not all(isinstance(data.get(k), str) and data[k].strip() for k in required):
            raise ProviderUnavailable
        try:
            endpoints = [httpx.URL(data[k]) for k in required]
        except httpx.InvalidURL:
            raise ProviderUnavailable from None
        if any(url.scheme not in ("http", "https") or not url.host for url in endpoints):
            raise ProviderUnavailable
        algorithms = data.get("id_token_signing_alg_values_supported", ["RS256"])
        if not isinstance(algorithms, list) or not algorithms or not all(isinstance(a, str) and a for a in algorithms):
            raise ProviderUnavailable
        _oidc_config_cache[discovery_url] = data
    return _oidc_config_cache[discovery_url]


def _fetch_jwks(jwks_uri: str, force: bool = False) -> KeySet:
    if force or jwks_uri not in _jwks_cache:
        data = _metadata(jwks_uri)
        keys = data.get("keys")
        if not isinstance(keys, list) or not keys or not all(isinstance(k, dict) for k in keys):
            raise ProviderUnavailable
        try:
            _jwks_cache[jwks_uri] = KeySet.import_key_set(data)
        except (JoseError, KeyError, TypeError, ValueError):
            raise ProviderUnavailable from None
    return _jwks_cache[jwks_uri]


@dataclass
class OIDCProviderConfig:
    name: str
    client_id: str
    discovery_url: str
    client_secret: str = ""
    label: str = ""
    scopes: list[str] = field(default_factory=lambda: ["openid", "email", "profile"])
    subject_claim: str = "sub"
    prompt: str = "select_account"

    def __post_init__(self):
        if not self.label:
            self.label = self.name.capitalize()


class OIDCProvider:
    def __init__(self, config: OIDCProviderConfig):
        self.config = config

    def _oidc(self) -> dict:
        return _fetch_oidc_config(self.config.discovery_url)

    def get_authorization_url(self, state: str, code_challenge: str, redirect_uri: str) -> str:
        params = {
            "client_id": self.config.client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": " ".join(self.config.scopes),
            "state": state,
            "code_challenge": code_challenge,
            "code_challenge_method": "S256",
            "response_mode": "query",
        }
        # Without this the IdP silently reuses the browser's existing session, so
        # signing out and back in never offers the account chooser.
        if self.config.prompt:
            params["prompt"] = self.config.prompt
        return self._oidc()["authorization_endpoint"] + "?" + urlencode(params)

    def exchange_code(self, code: str, code_verifier: str, redirect_uri: str) -> UserIdentity:
        payload: dict = {
            "code": code,
            "client_id": self.config.client_id,
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
            "code_verifier": code_verifier,
        }
        if self.config.client_secret:
            payload["client_secret"] = self.config.client_secret
        resp = httpx.post(self._oidc()["token_endpoint"], data=payload, timeout=10)
        resp.raise_for_status()
        if resp.status_code != 200:
            raise ValueError("Token exchange failed")
        body = resp.json()
        id_token = body.get("id_token") if isinstance(body, dict) else None
        if not isinstance(id_token, str) or not id_token:
            raise ValueError("No id_token in token response")
        return self._verify_id_token(id_token)

    def _verify_id_token(self, id_token: str, _force_jwks: bool = False) -> UserIdentity:
        oidc = self._oidc()
        # Strict algorithm whitelist from the provider's metadata — prevents confusion attacks.
        allowed_algs = oidc.get("id_token_signing_alg_values_supported") or ["RS256"]

        key_set = _fetch_jwks(oidc["jwks_uri"], force=_force_jwks)

        try:
            token = jwt.decode(id_token, key_set, algorithms=allowed_algs)
        except JoseError:
            if not _force_jwks:
                # Unknown kid — provider may have rotated keys; retry with a fresh JWKS fetch.
                return self._verify_id_token(id_token, _force_jwks=True)
            raise ValueError("JWT verification failed") from None

        registry = JWTClaimsRegistry(
            iss={"essential": True, "value": oidc.get("issuer")},
            aud={"essential": True, "value": self.config.client_id},
            exp={"essential": True},
        )
        try:
            registry.validate(token.claims)
        except JoseError as exc:
            raise ValueError(f"JWT claims invalid: {exc}") from exc

        sub = token.claims.get(self.config.subject_claim)
        email = token.claims.get("email")
        if not isinstance(sub, str) or not sub.strip():
            raise ValueError("Invalid subject claim")
        # email_verified applies only to email, never to preferred_username.
        if not isinstance(email, str) or not email.strip() or email != email.strip():
            raise ValueError("Invalid email claim")
        for field_name in ("name", "picture"):
            value = token.claims.get(field_name)
            if value is not None and not isinstance(value, str):
                raise ValueError("Invalid profile claim")

        return UserIdentity(
            provider_name=self.config.name,
            provider_sub=sub,
            email=email,
            email_verified=token.claims.get("email_verified") is True,
            name=token.claims.get("name"),
            picture=token.claims.get("picture"),
        )


def get_providers() -> list[OIDCProvider]:
    """Parse OIDC_PROVIDERS env var and return configured provider instances."""
    raw = os.getenv("OIDC_PROVIDERS", "")
    if not raw:
        return []
    try:
        configs = json.loads(raw)
    except json.JSONDecodeError as e:
        raise ValueError(f"OIDC_PROVIDERS is not valid JSON: {e}") from e
    return [OIDCProvider(OIDCProviderConfig(**c)) for c in configs]
