# Neo #161 document generation

The document service issues printable HTML from existing programme registrations, verified payment allocations and workspace billing invoices. The workspace name supplies the brand. Each kind uses a fixed, versioned template. Template fields are bounded plain text and are HTML-escaped. The service accepts source references and an operation key. It does not accept template code, document text, amounts, serials or download recipients.

| Document | Authoritative source |
| --- | --- |
| Payment receipt | Allocated #149 provider receipt with matching immutable ledger event and intent, plus linked refund allocations |
| Payment statement | Published programme instalments and #149 payment balances, with unlinked ledger entries rejected |
| Billing invoice | Immutable #166 invoice and matching verified billing receipt in the same workspace |
| Confirmation, approval letter and certificate | Approved programme application and its decision date |
| Student ID | Approved programme application with a stored name and identifier. The published record must bind a text field as its name and define exactly one identifier field. Older academy definitions without a name binding fall back to `student_name`. The issuance serial is printed as the document number |
| Completion checklist | Approved application and its validated published form |

A generated document has one serial for its workspace, kind and source. A database sequence supplies unique numbers and may leave gaps after a rollback. Each version captures the exact HTML, digest, template version, actor and generation time. A regeneration names the current revision and adds a new immutable version with the same serial. A retry of the same operation returns the original version. A stale regeneration or a reused key with different revision intent fails. Generation and its workspace audit event commit together.

Staff must have document and source permissions for the owning application. Billing documents are owner-only. An authorized issuer can prepare a one-use download grant with a maximum lifetime of 15 minutes for an exact generated version of an eligible programme document. A general-purpose grant with similar scope does not authorize access by itself. Programme and membership locks keep authorization in step with underlying changes. A public grant is checked and consumed in the same transaction as the download. The attachment uses private, no-store headers and a sandbox policy. Historical versions remain available to authorized staff. The recipient grant is a bearer credential and must be delivered through the verified recipient's messaging channel.

This slice uses HTML as the portable print format. It uses the existing workspace name and published record definition rather than introducing a separate template or branding editor. The download endpoint accepts a session or an Authorization bearer header. The application messaging capability from #158 can deliver a grant via its approved channel once integrated. The patch does not initiate a send. The checklist summarizes form submission and approval. Per-file review from #148 requires its own integration once that source is available.
