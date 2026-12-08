---
name: awesome-design-md
description: Browse and apply 130+ curated DESIGN.md brand design systems (Linear, Stripe, Apple, Vercel, Notion, Figma, Anthropic, OpenAI, Supabase, Raycast, etc.) when generating or styling UI, web apps, or design specs.
source: bundled
---

# Awesome DESIGN.md Design System Library

This workspace bundles the full `VoltAgent/awesome-design-md` repository at:
`vendor/awesome-design-md/design-md/`

## When to use this skill
- When the user asks to design or build a web page, app, dashboard, or component inspired by a well-known brand aesthetic (e.g., Linear, Stripe, Vercel, Notion, Apple, Figma, Raycast, Supabase, Anthropic, Claude, OpenAI, Airbnb, Spotify, PostHog, Sentry, Tailwind CSS).
- When creating or refining a project's `DESIGN.md`, Tailwind theme, CSS variables, typography scale, or component styling.

## How to use
1. List available brand folders under `vendor/awesome-design-md/design-md/` (or inspect `vendor/awesome-design-md/README.md` for categorized previews).
2. Read the target brand's `vendor/awesome-design-md/design-md/<brand>/DESIGN.md` file using `read_file`.
3. Extract the exact color palette, typography hierarchy, spacing rhythm, border radius, elevation rules, and component patterns from that `DESIGN.md`.
4. Apply those design tokens consistently when writing HTML/CSS/React/Tailwind code or creating a project-specific `DESIGN.md`.
5. If the user wants to browse design styles interactively, present a curated shortlist inside an ```` ```openui ```` card or table so they can click to pick a direction.
