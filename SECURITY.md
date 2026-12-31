# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this project (for example, an authentication bypass, secret disclosure, XSS vector, or SSRF issue), **please do not open a public GitHub Issue** containing exploit details, credentials, or logs.

Instead, report it privately via **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab).

Please include:
- A concise description of the vulnerability and affected file(s) or endpoint(s).
- Minimal steps to reproduce using dummy keys and placeholder URLs only.
- Your assessment of potential impact and any suggested remediation.

We will acknowledge and triage reports on a best-effort basis through the private advisory thread.

---

## Built-in Security Controls

The Cloudflare Pages Worker (`public/_worker.js`) implements the following baseline protections:

- **Admin authentication:** `PBKDF2-SHA256` salted hashing (100,000 iterations) stored in `TRANSLATE_KV`, with constant-time comparison.
- **Rate limiting:** In-memory + KV best-effort sliding window (`10` failed attempts per `5` minutes per hashed IP) on `/api/admin`, `/api/key`, `/api/config` (`POST`), `/api/ui-config` (`PUT`), and `/api/probe-proxy`.
- **Fail-closed API key dispatch:** When a server-side Gemini API key is configured without an access code (`accessCode`), `/api/key` refuses anonymous key retrieval (`403`) unless `ALLOW_OPEN_KEY=1` is explicitly set.
- **Hidden proxy routes:** `GET /api/config` returns only redacted route metadata (`{ id, name }`). Actual proxy URLs are released solely via `POST /api/key` after access-code verification and are not persisted to `localStorage`.
- **CMS XSS protection:** `PUT /api/ui-config` enforces a `64 KB` size limit, strict key/language/icon allowlists, prototype-pollution guards, and rejection of HTML/script/data-URI payloads.
- **SSRF protection:** Proxy route validation and `/api/probe-proxy` block loopback, link-local, RFC 1918 private IPv4/IPv6 ranges, embedded credentials, and non-HTTP/WS schemes.

---

## Deployment Security Checklist

1. **Always set an admin password (6–128 characters)** and a strong **access code** in `/admin.html` immediately after binding `TRANSLATE_KV`.
2. **Never set `ALLOW_OPEN_KEY=1`** on any publicly reachable deployment.
3. **Never commit secrets**: keep real Gemini API keys, access codes, `.env` files, private proxy URLs, and raw recordings out of version control.
4. **Rotate keys promptly** if a key is suspected of exposure—revoke it in Google AI Studio and update it in `/admin.html` (or use the clear-key action in the admin panel).
5. **Review `direct_lab/` scripts before running**: experimental scripts are intended for local diagnostics with your own environment variables and dummy fixtures in automated tests.

---

## Supported Versions

Security fixes are applied on the default branch (`main`). Users running a deployed copy should re-pack and re-upload `dist/deploy.zip` after updating.
