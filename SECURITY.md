# Security Policy

## Supported Versions

Security fixes are applied to the latest code on the `main` branch and the most recent tagged release.

| Version | Supported |
| ------- | --------- |
| `main` / latest release | Yes |
| Older commits | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities, access-control bypasses, or data-exposure issues in public GitHub issues or pull requests.

Instead, report them privately via GitHub Security Advisories:

- Open **Security -> Advisories -> Report a vulnerability** on `https://github.com/jayehzzz/my-church-tracker/security/advisories/new`.

Please include:
- A clear description of the vulnerability and its potential impact.
- Minimal reproduction steps or proof of concept using synthetic/demo data only.
- The affected file(s), Convex function(s), or route(s) if known.

You can expect an initial acknowledgement within **7 days**, followed by status updates as the issue is investigated and patched.

## Scope & Data Protection

Because this project handles sensitive church attendance, guest follow-up, and pastoral care records:

- Access control and role boundaries are enforced server-side in `convex/access.ts` alongside Auth0 authentication.
- Test and demo data must remain completely synthetic (`VITE_APP_MODE=demo`).
- Do not test against or probe live production church deployments without explicit written authorization from the maintainer.
