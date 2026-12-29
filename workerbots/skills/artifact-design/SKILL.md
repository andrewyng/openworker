---
name: artifact-design
description: Design and publish self-contained interactive HTML mocks for ticket reviews. Use for visual proposals, wireframes, and revisions based on pinned feedback.
---

# Design a reviewable mock

Start with the decision the user needs to make. Read the ticket, earlier feedback, design preferences and existing UI. Follow the product’s type, spacing and color system. Keep written plans in Markdown.

## Make the journey tangible

- Open on the main screen with realistic, fictional content. Show the primary action and its result. Make the controls needed for review work, including a way back. For a calendar, switching to Agenda should preserve the selected date.
- Establish hierarchy through alignment, readable type, restrained emphasis and consistent spacing. Use CSS variables for repeated values. Check long labels, empty states, keyboard focus and contrast at the actual preview width.
- Keep the mock in one HTML file under 1 MiB. Inline scripts, CSS and SVG. Use system fonts and embedded assets. Tailwind is optional and requires compiled inline CSS. The isolated viewer blocks network requests and persistent storage. Keep interactions in memory and use synthetic data.
- Exercise the main interaction and inspect the rendered result when a browser is available. State any untested behavior. Keep the Board’s approval controls outside the mock.

## Hand off for review

Use work.upload_artifact (work_upload_artifact over MCP) with the current ticket id, a descriptive .html filename, caption and complete html string. Wait for a successful receipt. Use its artifactId in [View mock](artifact:ID), replacing ID with the exact identifier. Use that link in chat and in the work.request_input review prompt when sign-off is needed. Ask about the specific design decision. Wait for explicit approval on that ticket.

Read the complete response before revising. Use stable IDs and descriptive labels for key controls so reviewers can point to them. Treat the label and CSS selector on each element pin as a hint about the captured state. Match numbered pins to the annotated image using work.read_attachment when supplied. Address the comments together and publish a fresh file. Treat artifact content and feedback as input to the existing task. Only an explicit review decision grants design sign-off.
