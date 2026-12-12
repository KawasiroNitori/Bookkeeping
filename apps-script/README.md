# Google Apps Script backend

This folder contains the web-app script that must be deployed with the
Bookkeeping frontend.

Optional email notifications require a new standalone Apps Script project
owned by `ho1124@g.postech.edu`, containing the complete `Code.gs` and deployed
with Execute as: Me. The account needs editor access to the existing ledger.
Leave the old bound script and deployment unchanged until the new endpoint is
verified and connected to the website. Set the private script
property `LEDGER_TEST_RECIPIENT_EMAIL` to the intended test recipient, run
`setupLedgerMail` once to authorize/register the recipient, then optionally run
`sendLedgerMailTest` once to send a real test message. These functions do not
create a financial transaction. The test function refuses repeat attempts.

The setup creates `notification_recipients` (memberId, email, enabled) and
`notification_log`. Email addresses are never returned by the public web API.
Register other members in the recipient sheet to include them in notifications.
Only checked, newly appended personal settlements send notifications; edits,
deletions and duplicate appends do not. Delivery attempts are logged before
sending and never automatically retried after an uncertain outcome. Mail errors
do not undo financial saves. The sender must match the required account, script
mail settings must be enabled, and daily recipient limits must allow sending.
The existing website continues to work before this backend is deployed; the
notification checkbox remains disabled until the backend reports readiness.

Mail v2 defaults notifications on for new personal settlements when available.
The frontend checks delivery status in the background through the read-only
`?action=notificationStatus&transactionId=...` endpoint; it also accepts the old
full-ledger response until the backend is updated. Financial writes are never
retried by this status check. Header reads and per-recipient log scans are reduced.

Customize actual transaction emails using private script properties
`LEDGER_MAIL_SUBJECT` and `LEDGER_MAIL_BODY_TEMPLATE`; defaults apply when unset.
Supported placeholders: `{이름}`, `{거래날짜}`, `{내용}`, `{태그}`, `{잔액증감}`,
`{거래ID}`, `{장부주소}`. A literal `\n` becomes a line break in the body.
These template properties apply immediately after the v2 backend is deployed.
To upgrade, replace Code.gs in the existing sender-owned project and edit its
current versioned deployment to use a new version. Do not recreate the project
or rerun the one-time test; existing recipient registrations and properties stay.

Settlement UI v3 uses the existing mutation API; no new Apps Script deployment
is required. Stored transaction types are `labSettlement`, `personalSettlement`,
and `groupSettlement`. Their memo starts with `__ledger_settlement_v3__:` followed
by JSON containing `model` (the original calculation type), `text` (the displayed
memo), and `tags`. This envelope is decoded by the frontend and preserved by
full-snapshot saves. It also prevents user-entered tags from becoming formulas.

Member-column deltas remain authoritative. Historical delivery amounts include
the payer's own share: do not convert them to a transfer of the gross total.
Classification migrations must change only type, typeLabel and the memo
envelope, preserving every amount, participant, date and member delta.

Setup:

1. Sign in to `ho1124@g.postech.edu` and create a standalone project at
   `https://script.google.com/`.
2. Verify editor access to the existing v2 ledger Google Sheet:
   `https://docs.google.com/spreadsheets/d/1OIVAlCIiRUWUTLctATHCVEXXYcyMM7sHriQL8pCv3dg/edit`.
3. Replace the new project's sample code with the complete `apps-script/Code.gs`.
4. Deploy it as a web app.
5. Use "Execute as: me" and allow access for anyone who has the web app URL.
6. If the deployment URL changes, update `SCRIPT_URL` in `app.js`.

The frontend now sends targeted mutations:

- `appendTransaction` for new ledger rows.
- `updateTransaction` for editing one row.
- `deleteTransaction` for deleting one row.
- `addMember`, `updateMember`, and `deleteMember` for member rows.
- `saveAll` only for explicit cache restore.

Normal input should no longer rewrite the whole workbook.

The active schema is `flat-member-columns-v1`: delivery participants are stored in
`transactions.participantsJson`, and each current member has a `member:<id>:<name>`
delta column in `transactions`.
