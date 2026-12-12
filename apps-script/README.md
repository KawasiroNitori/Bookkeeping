# Google Apps Script backend

This folder contains the web-app script that must be deployed with the
Bookkeeping frontend.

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

1. Open the v2 ledger Google Sheet:
   `https://docs.google.com/spreadsheets/d/1OIVAlCIiRUWUTLctATHCVEXXYcyMM7sHriQL8pCv3dg/edit`
2. Go to Extensions > Apps Script.
3. Replace the script with `apps-script/Code.gs`.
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
