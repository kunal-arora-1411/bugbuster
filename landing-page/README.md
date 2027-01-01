# BugBuster landing page

Run these commands from `BugBuster/landing-page` with Node.js 22.15 or later.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

Open `http://localhost:3000`. Run `corepack pnpm lint` and `corepack pnpm build` to check the site.

## Layout

- `src/app/page.tsx` — every section, top to bottom
- `src/app/globals.css` — design tokens (colors, fonts) at the top, then one block per section
- `src/app/demo/route.ts` — the live demo at `/demo`: the real dashboard from `packages/dashboard`,
  with `src/demo/browser-backend.js` answering its requests in the browser from recorded sample data
- `src/components/` — header, carousel, install tabs, CTA button, image wrapper

## Artwork

`public/images/` contains the BugBuster cutouts, dashboard captures and stack icons.
The display headings use the local Buster Block font in `src/app/fonts/`.
