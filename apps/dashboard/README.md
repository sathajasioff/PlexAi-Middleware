# dashboard

Admin frontend (React + Vite, EN/FR). Talks only to admin-api.

Pages: Login · Overview (24 h numbers, failed count, events per day) · Events (search by email or
any id, filters, detail with the failure reason per job and **Retry**) · Connections (read-only
integration health) · Mappings (read-only GHL names) · Settings (language, change password).

## Run locally

```bash
npm run dev                      # backend incl. admin-api on :4100 (ADMIN_API_PORT)
npm run admin:create -- you@example.com
npm run dev:dashboard            # http://localhost:5173 - /api is proxied to admin-api
```

## Deploy (Vercel or Railway static)

`npm run build -w @plexai-mw/dashboard` → `apps/dashboard/dist`. Set `VITE_ADMIN_API_URL` to
admin-api's public URL at build time, and add the dashboard URL to admin-api's `DASHBOARD_ORIGIN`.
Serve `index.html` for unknown paths (client-side routes).

Notes: the session token is kept in `sessionStorage` (gone when the tab closes) and sent only as a
Bearer header to admin-api. Language is remembered in `localStorage`. Status is shown with an icon
and a label, never colour alone; the chart has a table view.
