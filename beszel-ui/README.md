# Beszel UI port (1:1)

Frontend copied from [henrygd/beszel](https://github.com/henrygd/beszel)
`internal/site` (MIT, see `LICENSE.beszel`) and adapted to the
CF-Server-Monitor Workers API via `src/lib/cf-adapter.ts`, which presents
the PocketBase-shaped API the Beszel components expect, backed by
`/api/servers`, `/api/history/all`, `/api/extras`, `/api/monitors`,
`/api/alerts/*` and `/admin/api`. Fork-only sections (top processes,
connections, Docker control) live in
`src/components/routes/system/cf-extras.tsx`, built from Beszel's own
Card/Table components. The legacy Vue frontend remains at `/admin`.
