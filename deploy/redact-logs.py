#!/usr/bin/env python3
"""Cleans container log lines before they leave the server (N13, daily logs to the owner's Google Drive).
stdin -> stdout, line by line. Stricter than error-digest.sh: besides query strings and long tokens it also removes
e-mail addresses, phone numbers, Bearer / Basic credentials, key=value secrets, JWTs and cookies.
UUIDs (request / tenant ids) stay: they hold no personal data and are what an investigation needs.
Run with `python3 -I` (no imports from the current directory)."""
import re
import sys

R = [
    # URLs: drop the query string and fragment (OAuth codes, pay tokens, signed links)
    (re.compile(r'(https?://[^\s"\'?#]+|/[A-Za-z0-9_./%-]*)\?[^\s"\']*'), r'\1?[cut]'),
    # credentials in headers / text
    (re.compile(r'(?i)\b(bearer|basic|token|apikey)\s+[A-Za-z0-9._~+/=-]{8,}'), r'\1 [cut]'),
    (re.compile(r'(?i)("?(?:authorization|cookie|set-cookie|x-api-key|x-admin-session|x-one-signature|x-hub-signature(?:-256)?)"?\s*[:=]\s*)("[^"]*"|[^\s,}]+)'), r'\1"[cut]"'),
    # key=value / "key":"value" secrets
    (re.compile(r'(?i)("?(?:password|passwd|pass|secret|token|access_token|refresh_token|id_token|api[_-]?key|client_secret|code|pin|otp|signature|session|credential|private_key)"?\s*[:=]\s*)("[^"]*"|[^\s,}&]+)'), r'\1"[cut]"'),
    # JWTs
    (re.compile(r'\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b'), '[jwt]'),
    # e-mail addresses
    (re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}'), '[email]'),
    # phone numbers: +<country><number>, or 10–12 digit numbers (not part of a longer number, not a 13-digit epoch ms)
    (re.compile(r'\+\d[\d\s-]{8,15}\d'), '[phone]'),
    (re.compile(r'(?<![\w.-])\d{10,12}(?![\w.-])'), '[phone]'),
    # long opaque strings (keys, signed tokens, base64 / hex secrets) — UUIDs are kept
    (re.compile(r'(?<![A-Za-z0-9_\-+])(?![0-9a-fA-F]{8}-[0-9a-fA-F]{4}-)[A-Za-z0-9_\-+]{32,}={0,2}'), '[cut]'),
]


def clean(line: str) -> str:
    for rx, rep in R:
        line = rx.sub(rep, line)
    return line


def main() -> None:
    out = sys.stdout
    for line in sys.stdin:
        out.write(clean(line[:8000]))
        if not line.endswith('\n'):
            out.write('\n')


if __name__ == '__main__':
    main()
