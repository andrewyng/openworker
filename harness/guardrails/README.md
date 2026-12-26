# openworker-guardrails

Part of the OpenWorker Rust harness. See the [SDK guide](https://github.com/andrewyng/openworker/tree/openworker-harness-sdk/docs/harness/guides) for installation and examples.

### Reporting partial withholding

An enforcing `AfterTool` handler can return `Decision::AllowWithBlockedItems { blocked_items: 2 }`
(TypeScript `{ action: "allowWithBlockedItems", blockedItems: 2 }`) **only after the application
has withheld those items**. The result itself passes through unchanged. For example, return
only totals from a document tool and inspect private document text separately. Block the whole
result if it still contains unsafe data. Later checks still apply.

The journal records `allow`, `CONTENT_WITHHELD` and a positive `matchCount`. The
`safety.check` span reports a denied check with the sum of reported counts in
`openworker.safety.blocked_items`. The count measures reports, without deduplicating across
handlers. A tool can succeed even when its guard withholds content.
