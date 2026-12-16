# Controlled generated programme pages

[Issue #145](https://github.com/r-scheele/Neo/issues/145) adds a shared web
renderer for programme dashboards, forms and status views. The existing
compiler resolves component and capability bindings. The renderer needs to
turn those bindings into a page with the same permissions as the source data.

## Page contract

- Keep the published definition and digest as the source of each page. Preview
  compiles the authorised draft and renders sample or empty states. Published
  pages resolve the programme's pinned version and render its current data.
- Extend the component contract through a closed registry. Each type declares
  its supported bindings, required capabilities and permission. It translates
  validated configuration into a fixed view model and markup. Unsupported
  types, layouts and bindings produce deterministic errors.
- Use scoped programme, record and form services for the loaders. Record tables
  page and filter on the server. Status, chart, board, payment and report
  components use the owning records and summaries. Build navigation from pages
  the same viewer can open. Escape all labels and cell values.
- Render forms and upload controls from the published rendering schema. Form
  writes, uploads and payment actions go through their existing service
  contracts. [#147](https://github.com/r-scheele/Neo/issues/147) owns the
  applicant routes and their public-session lifecycle.

## Authority and data

The workspace entry point uses an existing verified WhatsApp web session.
The seller entry point also accepts the existing signed seller session. The public
projection validates a scoped public grant for the applicant routes. Workspace,
programme, definition and submission references must agree before a loader
runs. Published staff views enforce each component's permissions. Public
projection admits only the requested registration or own status scope. The
renderer uses fixed first-party routes and excludes private file URLs, payment
provider data and secret values. Write routes retain their own CSRF,
confirmation and token-use checks.

Keep old published definitions readable and retain their digest. Additional
component types and bindings are opt-in. No storage migration is required.
