# Status domain contract

How a product serves `status.<domain>` and how the status hub decides that domain is verified. `createStatusDomainHandler` meets all of it, and `checkStatusDomainResponse` / `probeStatusDomain` are the check. `src/statusDomain.ts` must stay in sync with this file.

## The redirect

A status domain answers `https://status.<domain>/` (and every other path) like this:

| Request          | Answer                                       |
| ---------------- | -------------------------------------------- |
| `GET` or `HEAD`  | `302`, no body, with the three headers below |
| any other method | `405` with `Allow: GET, HEAD`                |

| Header                 | Value                                                    |
| ---------------------- | -------------------------------------------------------- |
| `Location`             | `<status site origin>/products/<product slug>`, absolute |
| `x-b4m-status-product` | the product slug                                         |
| `Cache-Control`        | `no-store`                                               |

`no-store` keeps a removed or retargeted domain from looking verified after the change.

## Verification signal

The check requests `https://<status domain>/` with `GET`, does not follow redirects, and reads the domain as **verified** only when all of these hold:

1. The status is `301`, `302`, `303`, `307` or `308`.
2. `Location` is an absolute URL equal (after URL normalisation) to `<status site origin>/products/<product slug>`.
3. `x-b4m-status-product` equals the product slug.

Otherwise it reports one reason:

| Reason           | Meaning                                                     |
| ---------------- | ----------------------------------------------------------- |
| `unreachable`    | the request failed: DNS, TLS, connection or the 5s timeout  |
| `not_redirect`   | it answered, but not with a redirect                        |
| `wrong_target`   | no `Location`, a relative one, or one pointing elsewhere    |
| `missing_marker` | the redirect is right but carries no `x-b4m-status-product` |
| `wrong_product`  | the marker names another product                            |

The marker is what separates a deliberate status domain from any redirect that happens to land on the page, so a hand-rolled redirect (a CDN rule, nginx) must send it too.

## Badge

The product's badge image is `<status site origin>/data/v1/ecosystem/badges/<product slug>.svg`, served by the hosted status site. `productBadgeUrl` builds it and the `StatusBadge` React component in `@bike4mind/status-kit/react` renders it, linked to the product page.
