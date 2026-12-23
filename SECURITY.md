# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| 0.1.x | Yes |
| < 0.1 | No |

## Deployment Security Notes

* **HTTPS required beyond localhost:** The development servers bind to `127.0.0.1` over HTTP for local development only. Put ShopBear behind HTTPS before exposing it to LAN or remote clients.
* **Authentication secret:** Generate `AUTH_SECRET` once with `openssl rand -hex 32` and store it outside the repository. Rotating it invalidates existing PINs and badges.
* **Brute-force lockouts:** Sign-in locks for 15 minutes after five failed attempts per client address and method. PIN sign-in also locks organization-wide for 15 minutes after five failed PIN attempts within a rolling 15-minute window; a valid PIN does not reset that shared budget.
* **Elevated actions:** Password sign-in is required to modify branding settings or manage users.
* **Secrets & audit logs:** Passwords, PINs, badges, session tokens, and API keys are hashed or excluded from append-only `audit_logs`.

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/Aureustaur/ShopBear/security/advisories/new) instead of opening a public issue. Include reproduction steps, affected version, and potential impact.
