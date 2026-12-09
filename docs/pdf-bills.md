# PDF Bill Import — controlled rollout

Navigate to Batch Actions → Import PDF Bills. This is separate from the existing spreadsheet import engine and does not change ResMan or Excel/CSV imports.

- Select the exact QuickBooks company first. One vendor invoice per PDF; up to 25 per selection, 4 MB per PDF; USD bills with category lines only. Not vendor credits, payment receipts, foreign currencies or item/inventory bills.
- Text-based PDF extraction runs in the browser using pinned PDF.js. Extraction is deliberately conservative; unfamiliar layouts and image-only/scanned PDFs require manual transcription from the original, not invented values. Confirm every document, underlying entity, amount and category. Vendor names are suggested only when unambiguous; vendor GL suggestions are optional, approved, per-company and stored after successful completion.
- Before creating, the server verifies current company, active references, dates, line totals, USD settings, and existing vendor + bill number. It saves the immutable approved intent and encrypted original PDF in MongoDB. The original is deleted from the staging record once the attachment is verified.
- Bill creation and PDF attachment are separate recoverable steps. If creation is uncertain, Resume checks the original intent and QuickBooks before replaying the same request ID. The attachment is linked using the verified Bill ID; the filename includes a short PDF fingerprint. Attachment retry never creates a bill. Manual-review records require human investigation. Duplicate detection is mandatory; there is no override.
- PDF import history records bill and attachment IDs, and links to the bill. Existing spreadsheet rollback does not apply to this separate import history. Correct/delete a PDF-imported bill in QuickBooks only after review; the importer does not automatically undo or pay bills.
- The original PDF is stored encrypted only for staging and recovery; rejected/review records may still retain it. Establish retention/cleanup and document access policy before production. PDF.js currently loads from a version-pinned CDN; self-host and test PDF.js before processing production confidential documents. Do not put client PDFs or secrets in GitHub.

## Release gate

Production writes are blocked by default even if the page is deployed. Do NOT set PDF_BILLS_PRODUCTION_ENABLED=1 until the acceptance tests below are actually passed in a separate Intuit sandbox and the data-retention and dependency review is complete. Use the existing sandbox OAuth app and sandbox-only Mongo database/environment; do not point the sandbox deployment at production tokens or DB. Mock mode supports preview only, not live attachment posting.

## Acceptance checklist

1. Upload two synthetic or authorized sample PDF bills with different invoice numbers, same amount. Confirm both dates, entity allocation, distinct document numbers and sum.
2. Select actual vendor and GL references; post in sandbox. Verify each distinct Bill ID, amounts/GL lines, and open the original attachment in the QuickBooks UI. No live company.
3. Upload identical PDF and a different PDF with same vendor/number; both must be blocked or return original history, never create another bill. Different vendors with the same invoice number should be reviewed separately.
4. Interrupt after bill creation and resume. Verify only one bill and one attachment. Simulate failed attachment; retry must not recreate the bill.
5. Switch selected company during review; stale submission and stale resume must fail. Test wrong GL, unbalanced total, missing dates, non-USD vendor, credit memo and scanned PDF.
6. Run npm test, npm run typecheck, npm run build and test existing Excel imports. Verify actual sandbox behavior, not just fixture tests.
