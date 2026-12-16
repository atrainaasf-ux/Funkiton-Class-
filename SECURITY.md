# Security Policy — Funkiton Class

Copyright (c) 2026 Funkiton Games.

## Reporting a vulnerability

Please do not publish passwords, session cookies, API keys, personal data, or a working exploit in a public issue.

Report suspected security problems privately to the repository owner through GitHub's private vulnerability reporting feature, if enabled for this repository. Include:
- the affected page or API route;
- a short description of the issue;
- steps to reproduce using a test account and non-sensitive data;
- the potential impact.

Do not access, modify, or download other users' data while testing.

## Security notes

- Never commit API keys, database URLs, session secrets, setup tokens, or user passwords.
- Keep secrets in Vercel Environment Variables, not in browser JavaScript or repository files.
- Server-side authorization must be enforced by API routes; hiding a menu item in the browser is not access control.
- Rate limits and bot protection reduce abuse but cannot guarantee that every attack is blocked.
- The proprietary license in `LICENSE` governs reuse of this repository's original code and assets. Third-party services and components retain their own terms.
