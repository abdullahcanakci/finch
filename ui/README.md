# Finch panel

React, TypeScript and Vite. The rules are in `../CLAUDE.md`, "Panel (`ui/`)".

```sh
npm run dev         # http://localhost:5173/admin/, with the API of `wrangler dev` on port 8787
npm run build       # into dist/, which the Worker serves under /admin/
npm test
npm run typecheck
```

| Path | Contents |
| --- | --- |
| `src/App.tsx` | Providers and routes |
| `src/api/` | `client.ts` (every call), `hooks.ts` (queries, changes and what they make stale), `types.ts` (the backend's) |
| `src/shell/` | The header and dock, `PageHeader`, the sign-in check |
| `src/components/` | Shared pieces: `Row`, `Section`, `StatusChip`, `Field`, `Button`, `ConfirmDialog`, ... |
| `src/lib/` | Dates and durations, words for the API's codes, form errors, push and installing (`pwa.ts`), small hooks |
| `src/screens/` | One folder for each area: dashboard, monitors, projects, alerts, agents |
| `src/styles/` | `tokens.css` first; then elements, components, layout, screens |
| `public/` | Served as they are: the service worker, the manifest, the mark, and in `icons/` the icons made from it, which the Worker serves to anyone at `/icons/` |
| `test/` | Vitest in jsdom. `utils.tsx` has the fake API and the sample data |

`tsconfig.api.json` turns the backend's types into declarations (`.api-types/`), so that Worker code is not
checked against the browser's types.
