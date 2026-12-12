const LEDGER_SPREADSHEET_ID = "1OIVAlCIiRUWUTLctATHCVEXXYcyMM7sHriQL8pCv3dg";
const BACKEND_VERSION = "20261212-ledger-mail-v2";
const SCHEMA_VERSION = "flat-member-columns-v1";
const REVIEW_TXN_PREFIX = "__restaurant_review__:";
const MAIL_SENDER = "ho1124@g.postech.edu";
const MAIL_ENABLED_PROPERTY = "LEDGER_MAIL_ENABLED";
const MAIL_DAILY_RECIPIENT_LIMIT = 80;
const MAIL_RECIPIENTS_SHEET = { name: "notification_recipients", headers: ["memberId", "email", "enabled"] };
const MAIL_LOG_SHEET = { name: "notification_log", headers: ["transactionId", "memberId", "status", "updatedAt", "detail"] };

const MEMBERS_SHEET = {
  name: "members",
  headers: ["id", "name", "balance", "active", "notes"],
};

const TRANSACTIONS_SHEET = {
  name: "transactions",
  baseHeaders: [
    "id",
    "transactionDate",
    "createdAt",
    "type",
    "typeLabel",
    "memo",
    "amount",
    "memberId",
    "memberIds",
    "fromMemberId",
    "toMemberId",
    "payerId",
    "sharedAmount",
    "amountPerPerson",
    "participantsJson",
    "restaurantReviewJson",
    "deltaTotal",
  ],
};

function doGet(e) {
  const ss = ledgerSpreadsheet_();
  if (e && e.parameter && e.parameter.action === "notificationStatus") {
    const transactionId = clean_(e.parameter.transactionId).slice(0, 200);
    if (!transactionId) return json_({ ok: false, error: "Transaction id required." });
    return json_({ ok: true, transactionId: transactionId, mail: publicMailStatus_(ss, transactionId) });
  }
  ensureLedgerSheets_(ss);

  const members = readMembers_(ss);
  ensureMemberTransactionColumns_(ss, members);

  return json_({
    ok: true,
    backendVersion: BACKEND_VERSION,
    schemaVersion: SCHEMA_VERSION,
    capabilities: [
      "appendTransaction",
      "appendTransactions",
      "updateTransaction",
      "deleteTransaction",
      "addMember",
      "updateMember",
      "deleteMember",
    ],
    members: members,
    transactions: readTransactions_(ss, members),
    mail: publicMailStatus_(ss),
  });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  let locked = false;

  try {
    lock.waitLock(30000);
    locked = true;

    const payload = parsePayload_(e);
    const action = String(payload.action || "saveAll");
    const ss = ledgerSpreadsheet_();
    ensureLedgerSheets_(ss);

    if (action === "saveAll") {
      replaceAll_(ss, payload.members || [], payload.transactions || []);
      return json_({ ok: true, action: action, schemaVersion: SCHEMA_VERSION });
    }

    if (action === "appendTransaction") {
      const appended = appendTransactionIfMissing_(ss, payload.transaction, payload.memberDeltas || []);
      if (appended) applyMemberDeltas_(ss, payload.memberDeltas || []);
      let notification = null;
      if (appended && payload.notifyParticipants === true) {
        try {
          const saved = readTransactions_(ss, readMembers_(ss)).filter(function (txn) { return txn.id === clean_(payload.transaction.id); })[0];
          notification = notifySavedTransaction_(ss, saved);
        } catch (error) {
          // A mail failure must never roll back or retry the financial mutation.
          notification = { status: "unavailable" };
        }
      }
      return json_({ ok: true, action: action, appended: appended, notification: notification });
    }

    if (action === "appendTransactions") {
      let appendedCount = 0;
      (payload.transactions || []).forEach(function (txn) {
        if (appendTransactionIfMissing_(ss, txn, txn.memberDeltas || [])) appendedCount += 1;
      });
      if (appendedCount > 0 && payload.memberDeltas) applyMemberDeltas_(ss, payload.memberDeltas);
      return json_({ ok: true, action: action, appended: appendedCount });
    }

    if (action === "updateTransaction") {
      upsertTransaction_(ss, payload.transaction);
      applyMemberDeltas_(ss, payload.memberDeltas || []);
      return json_({ ok: true, action: action });
    }

    if (action === "deleteTransaction") {
      deleteTransaction_(ss, payload.transactionId);
      applyMemberDeltas_(ss, payload.memberDeltas || []);
      return json_({ ok: true, action: action });
    }

    if (action === "addMember") {
      upsertMember_(ss, payload.member);
      ensureMemberTransactionColumns_(ss, readMembers_(ss));
      return json_({ ok: true, action: action });
    }

    if (action === "updateMember") {
      upsertMember_(ss, payload.member);
      ensureMemberTransactionColumns_(ss, readMembers_(ss));
      return json_({ ok: true, action: action });
    }

    if (action === "deleteMember") {
      deleteRowsByValue_(sheet_(ss, MEMBERS_SHEET), MEMBERS_SHEET.headers, "id", payload.memberId);
      return json_({ ok: true, action: action, preservedTransactionColumn: true });
    }

    throw new Error("Unknown action: " + action);
  } catch (error) {
    return json_({
      ok: false,
      error: error && error.message ? error.message : String(error),
    });
  } finally {
    if (locked) lock.releaseLock();
  }
}

function mailSenderMatches_() {
  try { return String(Session.getEffectiveUser().getEmail() || "").toLowerCase() === MAIL_SENDER; }
  catch (error) { return false; }
}

function mailAvailable_() {
  return mailSenderMatches_() && PropertiesService.getScriptProperties().getProperty(MAIL_ENABLED_PROPERTY) === "true";
}

function assertMailSender_() {
  if (!mailSenderMatches_()) throw new Error("ho1124@g.postech.edu 계정으로 실행해 주세요. 현재 실행 계정이 다르므로 메일을 발송하지 않았습니다.");
}

function configuredTestRecipient_() {
  const email = clean_(PropertiesService.getScriptProperties().getProperty("LEDGER_TEST_RECIPIENT_EMAIL")).trim();
  if (!validRecipientEmail_(email)) throw new Error("프로젝트 설정의 스크립트 속성 LEDGER_TEST_RECIPIENT_EMAIL에 테스트 수신 주소를 설정해 주세요.");
  return email;
}

function mailRows_(ss, spec) {
  const target = ss.getSheetByName(spec.name);
  return target ? readObjects_(target, spec.headers) : [];
}

function validRecipientEmail_(email) {
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) && email.length <= 254;
}

function mailDirectory_(ss) {
  const directory = {};
  mailRows_(ss, MAIL_RECIPIENTS_SHEET).forEach(function (row) {
    const email = clean_(row.email).trim();
    if (String(row.enabled).toLowerCase() === "true" && validRecipientEmail_(email)) directory[clean_(row.memberId)] = email;
  });
  return directory;
}

function publicMailStatus_(ss, transactionId) {
  const available = mailAvailable_();
  return {
    supported: true,
    available: available,
    sender: MAIL_SENDER,
    configuredMemberIds: available ? Object.keys(mailDirectory_(ss)) : [],
    deliveries: mailRows_(ss, MAIL_LOG_SHEET).filter(function (row) { return !transactionId || row.transactionId === transactionId; }).map(function (row) {
      return { transactionId: clean_(row.transactionId), memberId: clean_(row.memberId), status: clean_(row.status) };
    }),
  };
}

function mailEntry_(ss, transactionId, memberId, status, detail) {
  const target = sheet_(ss, MAIL_LOG_SHEET);
  const entries = target.getLastRow() > 1 ? target.getRange(2, 1, target.getLastRow() - 1, 2).getValues() : [];
  const index = entries.findIndex(function (row) { return row[0] === transactionId && row[1] === memberId; });
  const entry = { transactionId: transactionId, memberId: memberId, status: status, updatedAt: new Date().toISOString(), detail: detail || "" };
  if (index >= 0) writeObject_(target, MAIL_LOG_SHEET.headers, index + 2, entry);
  else appendObject_(target, MAIL_LOG_SHEET.headers, entry);
}

function mailLogWriter_(ss) {
  const target = sheet_(ss, MAIL_LOG_SHEET);
  const lastRow = target.getLastRow();
  const entries = lastRow > 1 ? target.getRange(2, 1, lastRow - 1, 2).getValues() : [];
  const positions = {};
  entries.forEach(function (row, index) { positions[JSON.stringify([row[0], row[1]])] = index + 2; });
  let nextRow = lastRow + 1;
  return function (transactionId, memberId, status, detail) {
    const key = JSON.stringify([transactionId, memberId]);
    const entry = { transactionId: transactionId, memberId: memberId, status: status, updatedAt: new Date().toISOString(), detail: detail || "" };
    if (positions[key]) writeObject_(target, MAIL_LOG_SHEET.headers, positions[key], entry);
    else { appendObject_(target, MAIL_LOG_SHEET.headers, entry); positions[key] = nextRow++; }
  };
}

function mailTemplates_() {
  const props = PropertiesService.getScriptProperties();
  return {
    subject: props.getProperty("LEDGER_MAIL_SUBJECT") || "[연구실 장부] 개인 간 정산 알림",
    body: props.getProperty("LEDGER_MAIL_BODY_TEMPLATE") || [
      "{이름} 님, 개인 간 정산이 장부에 등록되었습니다.",
      "거래 날짜: {거래날짜}", "내용: {내용}", "태그: {태그}",
      "본인 장부 잔액 증감: {잔액증감}", "거래 ID: {거래ID}", "{장부주소}",
      "이 알림은 장부 잔액 정산 안내이며, 별도 계좌이체 요청이 아닙니다.",
    ].join("\n"),
  };
}

function formatMailTemplate_(template, values) {
  return String(template).replace(/\\n/g, "\n").replace(/\{(이름|거래날짜|내용|태그|잔액증감|거래ID|장부주소)\}/g, function (_, key) { return values[key]; });
}

function notifySavedTransaction_(ss, txn) {
  if (!txn || !(txn.type === "personalSettlement" || txn.type === "transfer" || (txn.type === "delivery" && txn.payerId && txn.payerId !== "lab"))) return { status: "not-applicable" };
  const changes = normalizeDeltas_(txn.memberDeltas || []);
  const directory = mailDirectory_(ss);
  const members = readMembers_(ss);
  const logs = mailRows_(ss, MAIL_LOG_SHEET);
  const writeLog = mailLogWriter_(ss);
  const available = mailAvailable_();
  let remainingQuota = available ? MailApp.getRemainingDailyQuota() : 0;
  const templates = mailTemplates_();
  let memo = txn.memo;
  let tags = [];
  if (memo.indexOf("__ledger_settlement_v3__:") === 0) {
    try { const meta = JSON.parse(memo.slice("__ledger_settlement_v3__:".length)); memo = clean_(meta.text); tags = Array.isArray(meta.tags) ? meta.tags.map(clean_) : []; } catch (error) { memo = ""; }
  }
  const today = dateOnly_(new Date());
  let used = logs.filter(function (row) {
    const date = new Date(row.updatedAt);
    return ["attempted", "sent", "failed"].indexOf(row.status) >= 0 && !isNaN(date.getTime()) && dateOnly_(date) === today;
  }).length;
  changes.forEach(function (change) {
    const member = members.filter(function (item) { return item.id === change.memberId && item.active; })[0];
    if (!member || !change.delta) return;
    if (logs.some(function (row) { return row.transactionId === txn.id && row.memberId === member.id; })) return;
    if (!available) { writeLog(txn.id, member.id, "unavailable", "Sender setup required"); return; }
    if (!directory[member.id]) { writeLog(txn.id, member.id, "unregistered", "Recipient not registered"); return; }
    if (used >= MAIL_DAILY_RECIPIENT_LIMIT || remainingQuota < 1) { writeLog(txn.id, member.id, "quota", "Daily limit"); return; }
    // Record the attempt first: uncertain delivery is not automatically resent.
    writeLog(txn.id, member.id, "attempted", "Do not automatically retry");
    SpreadsheetApp.flush();
    used++;
    remainingQuota--;
    const values = {
      "이름": member.name, "거래날짜": txn.transactionDate, "내용": memo || "개인 간 정산",
      "태그": tags.length ? tags.join(", ") : "미지정",
      "잔액증감": (change.delta >= 0 ? "+" : "") + change.delta.toLocaleString("ko-KR") + "원",
      "거래ID": txn.id, "장부주소": "https://kawasironitori.github.io/Bookkeeping/",
    };
    const body = formatMailTemplate_(templates.body, values);
    const subject = formatMailTemplate_(templates.subject, values).replace(/[\r\n]/g, " ");
    try {
      MailApp.sendEmail({ to: directory[member.id], subject: subject, body: body, name: "연구실 장부", replyTo: MAIL_SENDER });
    } catch (error) { writeLog(txn.id, member.id, "failed", "Mail send failed; inspect Apps Script executions"); return; }
    writeLog(txn.id, member.id, "sent", "");
  });
  return { status: "processed" };
}

// Run in the Apps Script editor, signed in as MAIL_SENDER. No email is sent.
function setupLedgerMail() {
  assertMailSender_();
  const testEmail = configuredTestRecipient_();
  const quota = MailApp.getRemainingDailyQuota();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ss = ledgerSpreadsheet_();
    const member = readMembers_(ss).filter(function (item) { return item.id === "mnmjrzthjzs" && item.name === "이동호"; })[0];
    if (!member) throw new Error("이동호 멤버 ID와 이름을 확인해 주세요.");
    const target = sheet_(ss, MAIL_RECIPIENTS_SHEET);
    const row = findRowByValue_(target, MAIL_RECIPIENTS_SHEET.headers, "memberId", member.id);
    const entry = { memberId: member.id, email: testEmail, enabled: true };
    if (row) writeObject_(target, MAIL_RECIPIENTS_SHEET.headers, row, entry);
    else appendObject_(target, MAIL_RECIPIENTS_SHEET.headers, entry);
    sheet_(ss, MAIL_LOG_SHEET);
    PropertiesService.getScriptProperties().setProperty(MAIL_ENABLED_PROPERTY, "true");
    console.log("설정 완료. 발신: " + MAIL_SENDER + ", 이동호 테스트 수신: " + testEmail + ", 남은 수신자 한도: " + quota + ". 아직 메일은 보내지 않았습니다.");
  } finally { lock.releaseLock(); }
}

// Run once manually; this sends one real test email without a ledger entry.
function sendLedgerMailTest() {
  assertMailSender_();
  const testEmail = configuredTestRecipient_();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    if (!mailAvailable_()) throw new Error("setupLedgerMail을 먼저 실행해 주세요.");
    const ss = ledgerSpreadsheet_();
    const memberId = "mnmjrzthjzs";
    if (mailDirectory_(ss)[memberId] !== testEmail) throw new Error("테스트 수신 주소가 일치하지 않습니다.");
    const testId = "__mail_setup_test_v1__";
    if (mailRows_(ss, MAIL_LOG_SHEET).some(function (row) { return row.transactionId === testId; })) throw new Error("테스트 발송을 이미 시도했습니다. notification_log와 수신함을 확인해 주세요. 중복 발송하지 않았습니다.");
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error("오늘 메일 발송 한도가 부족합니다.");
    mailEntry_(ss, testId, memberId, "attempted", "Manual setup test");
    SpreadsheetApp.flush();
    try {
      MailApp.sendEmail({ to: testEmail, subject: "[연구실 장부] 메일 알림 연결 테스트", body: "이동호 님, 연구실 장부 메일 알림 테스트입니다.\n발신 계정: " + MAIL_SENDER + "\n거래 기록과 잔액은 변경하지 않았습니다.\nhttps://kawasironitori.github.io/Bookkeeping/", name: "연구실 장부", replyTo: MAIL_SENDER });
    } catch (error) { mailEntry_(ss, testId, memberId, "failed", "Test send failed"); throw new Error("테스트 발송 실패. Apps Script 실행 기록을 확인해 주세요."); }
    mailEntry_(ss, testId, memberId, "sent", "");
    console.log("테스트 발송 완료: " + testEmail + ". 받은편지함과 스팸함에서 실제 수신을 확인해 주세요.");
  } finally { lock.releaseLock(); }
}

function ledgerSpreadsheet_() {
  return SpreadsheetApp.openById(LEDGER_SPREADSHEET_ID);
}

function parsePayload_(e) {
  const contents = e && e.postData && e.postData.contents ? e.postData.contents : "{}";
  return JSON.parse(contents || "{}");
}

function json_(value) {
  return ContentService
    .createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}

function ensureLedgerSheets_(ss) {
  sheet_(ss, MEMBERS_SHEET);
  const transactions = ss.getSheetByName(TRANSACTIONS_SHEET.name) || ss.insertSheet(TRANSACTIONS_SHEET.name);
  ensureHeaders_(transactions, TRANSACTIONS_SHEET.baseHeaders);
}

function sheet_(ss, spec) {
  let target = ss.getSheetByName(spec.name);
  if (!target) target = ss.insertSheet(spec.name);
  ensureHeaders_(target, spec.headers);
  return target;
}

function ensureHeaders_(target, requiredHeaders) {
  if (target.getLastRow() === 0 || target.getLastColumn() === 0) {
    ensureColumnCapacity_(target, requiredHeaders.length);
    target.getRange(1, 1, 1, requiredHeaders.length).setValues([requiredHeaders]);
    return requiredHeaders.slice();
  }

  const width = Math.max(target.getLastColumn(), 1);
  const existing = target.getRange(1, 1, 1, width).getDisplayValues()[0].map(clean_);
  const hasAnyHeader = existing.some(Boolean);

  if (!hasAnyHeader) {
    ensureColumnCapacity_(target, requiredHeaders.length);
    target.getRange(1, 1, 1, requiredHeaders.length).setValues([requiredHeaders]);
    return requiredHeaders.concat(Array(Math.max(0, width - requiredHeaders.length)).fill(""));
  }

  const missing = requiredHeaders.filter(function (header) {
    return existing.indexOf(header) < 0;
  });
  if (!missing.length) return existing;

  ensureColumnCapacity_(target, existing.length + missing.length);
  target.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
  return existing.concat(missing);
}

function ensureColumnCapacity_(target, requiredColumnCount) {
  const missing = requiredColumnCount - target.getMaxColumns();
  if (missing > 0) target.insertColumnsAfter(target.getMaxColumns(), missing);
}

function transactionSheet_(ss) {
  const target = ss.getSheetByName(TRANSACTIONS_SHEET.name) || ss.insertSheet(TRANSACTIONS_SHEET.name);
  ensureHeaders_(target, TRANSACTIONS_SHEET.baseHeaders);
  return target;
}

function headers_(target, fallbackHeaders) {
  return ensureHeaders_(target, fallbackHeaders);
}

function readObjects_(target, fallbackHeaders) {
  const headerValues = headers_(target, fallbackHeaders);
  const lastRow = target.getLastRow();
  if (lastRow < 2) return [];

  return target
    .getRange(2, 1, lastRow - 1, headerValues.length)
    .getValues()
    .filter(function (row) {
      return row.some(function (value) {
        return clean_(value) !== "";
      });
    })
    .map(function (row) {
      const obj = {};
      headerValues.forEach(function (header, index) {
        if (header) obj[header] = row[index];
      });
      return obj;
    });
}

function readMembers_(ss) {
  return readObjects_(sheet_(ss, MEMBERS_SHEET), MEMBERS_SHEET.headers)
    .filter(function (row) {
      return clean_(row.id);
    })
    .map(function (row) {
      return {
        id: clean_(row.id),
        name: clean_(row.name),
        balance: number_(row.balance),
        active: row.active === "" ? true : String(row.active).toLowerCase() !== "false",
      };
    });
}

function readTransactions_(ss, members) {
  const target = transactionSheet_(ss);
  const headerValues = headers_(target, TRANSACTIONS_SHEET.baseHeaders);
  const memberColumnMap = memberColumnsFromHeaders_(headerValues);

  return readObjects_(target, TRANSACTIONS_SHEET.baseHeaders)
    .filter(function (row) {
      return clean_(row.id);
    })
    .map(function (row) {
      const memberDeltas = [];
      Object.keys(memberColumnMap).forEach(function (header) {
        const memberId = memberColumnMap[header];
        const delta = number_(row[header]);
        if (delta) memberDeltas.push({ memberId: memberId, delta: delta });
      });

      const txn = {
        id: clean_(row.id),
        transactionDate: dateOnly_(row.transactionDate),
        createdAt: isoDateTime_(row.createdAt),
        date: isoDateTime_(row.createdAt) || dateOnly_(row.transactionDate),
        type: clean_(row.type || "shared"),
        amount: number_(row.amount),
        memo: clean_(row.memo),
        memberId: clean_(row.memberId),
        memberIds: splitIds_(row.memberIds),
        amountPerPerson: number_(row.amountPerPerson),
        fromMemberId: clean_(row.fromMemberId),
        toMemberId: clean_(row.toMemberId),
        payerId: clean_(row.payerId),
        sharedAmount: number_(row.sharedAmount),
        participants: parseParticipants_(row.participantsJson),
        memberDeltas: memberDeltas,
      };

      if (!txn.memberDeltas.length) txn.memberDeltas = computeMemberDeltas_(txn);
      return txn;
    });
}

function replaceAll_(ss, membersInput, transactionsInput) {
  const membersSheet = sheet_(ss, MEMBERS_SHEET);
  const transactionsSheet = transactionSheet_(ss);
  const members = membersInput.map(normalizeMember_);

  resetSheet_(membersSheet, MEMBERS_SHEET.headers);
  members.forEach(function (member) {
    appendObject_(membersSheet, MEMBERS_SHEET.headers, member);
  });

  const transactionHeaders = TRANSACTIONS_SHEET.baseHeaders.concat(members.map(memberHeader_));
  resetSheet_(transactionsSheet, transactionHeaders);
  transactionsInput.map(function (txn) {
    return normalizeTransaction_(txn, members);
  }).forEach(function (txn) {
    appendObject_(transactionsSheet, transactionHeaders, transactionRowObject_(txn, members));
  });
}

function resetSheet_(target, headerValues) {
  target.clearContents();
  ensureColumnCapacity_(target, headerValues.length);
  target.getRange(1, 1, 1, headerValues.length).setValues([headerValues]);
}

function appendTransactionIfMissing_(ss, input, balanceDeltas) {
  const members = readMembers_(ss);
  ensureMemberTransactionColumns_(ss, members);

  const txn = normalizeTransaction_(input, members, balanceDeltas);
  if (!txn.id) throw new Error("Transaction id is required.");

  const target = transactionSheet_(ss);
  if (findRowByValue_(target, TRANSACTIONS_SHEET.baseHeaders, "id", txn.id)) return false;

  appendObject_(target, headers_(target, TRANSACTIONS_SHEET.baseHeaders), transactionRowObject_(txn, members));
  return true;
}

function upsertTransaction_(ss, input) {
  const members = readMembers_(ss);
  ensureMemberTransactionColumns_(ss, members);

  const txn = normalizeTransaction_(input, members);
  if (!txn.id) throw new Error("Transaction id is required.");

  const target = transactionSheet_(ss);
  const rowNumber = findRowByValue_(target, TRANSACTIONS_SHEET.baseHeaders, "id", txn.id);
  const headerValues = headers_(target, TRANSACTIONS_SHEET.baseHeaders);
  const rowObject = transactionRowObject_(txn, members);

  if (rowNumber) {
    writeObject_(target, headerValues, rowNumber, rowObject);
  } else {
    appendObject_(target, headerValues, rowObject);
  }
}

function deleteTransaction_(ss, transactionId) {
  const id = clean_(transactionId);
  if (!id) return;
  deleteRowsByValue_(transactionSheet_(ss), TRANSACTIONS_SHEET.baseHeaders, "id", id);
}

function upsertMember_(ss, input) {
  const member = normalizeMember_(input);
  if (!member.id) throw new Error("Member id is required.");

  const target = sheet_(ss, MEMBERS_SHEET);
  const rowNumber = findRowByValue_(target, MEMBERS_SHEET.headers, "id", member.id);
  const headerValues = headers_(target, MEMBERS_SHEET.headers);

  if (rowNumber) {
    writeObject_(target, headerValues, rowNumber, member);
  } else {
    appendObject_(target, headerValues, member);
  }
}

function ensureMemberTransactionColumns_(ss, members) {
  const target = transactionSheet_(ss);
  let headerValues = headers_(target, TRANSACTIONS_SHEET.baseHeaders);
  const existingByMemberId = {};

  headerValues.forEach(function (header, index) {
    const memberId = memberIdFromHeader_(header);
    if (memberId) existingByMemberId[memberId] = { header: header, index: index };
  });

  const missingHeaders = [];
  members.forEach(function (member) {
    const expected = memberHeader_(member);
    const existing = existingByMemberId[member.id];
    if (existing) {
      if (existing.header !== expected) {
        target.getRange(1, existing.index + 1).setValue(expected);
      }
    } else {
      missingHeaders.push(expected);
    }
  });

  if (missingHeaders.length) {
    headerValues = headers_(target, TRANSACTIONS_SHEET.baseHeaders);
    ensureColumnCapacity_(target, headerValues.length + missingHeaders.length);
    target.getRange(1, headerValues.length + 1, 1, missingHeaders.length).setValues([missingHeaders]);
  }
}

function memberHeader_(member) {
  return "member:" + clean_(member.id) + ":" + clean_(member.name);
}

function memberIdFromHeader_(header) {
  const match = clean_(header).match(/^member:([^:]+):/);
  return match ? match[1] : "";
}

function memberColumnsFromHeaders_(headerValues) {
  const result = {};
  headerValues.forEach(function (header) {
    const memberId = memberIdFromHeader_(header);
    if (memberId) result[header] = memberId;
  });
  return result;
}

function applyMemberDeltas_(ss, deltas) {
  if (!deltas || !deltas.length) return;

  const target = sheet_(ss, MEMBERS_SHEET);
  const headerValues = headers_(target, MEMBERS_SHEET.headers);
  const balanceIndex = headerValues.indexOf("balance");
  if (balanceIndex < 0) throw new Error("members.balance header is missing.");

  deltas.forEach(function (item) {
    const memberId = clean_(item.memberId);
    const delta = number_(item.delta);
    if (!memberId || !delta) return;

    const rowNumber = findRowByValue_(target, MEMBERS_SHEET.headers, "id", memberId);
    if (!rowNumber) return;

    const cell = target.getRange(rowNumber, balanceIndex + 1);
    cell.setValue(number_(cell.getValue()) + delta);
  });
}

function appendObject_(target, headerValues, obj) {
  target.appendRow(rowForHeaders_(headerValues, obj));
}

function writeObject_(target, headerValues, rowNumber, obj) {
  target.getRange(rowNumber, 1, 1, headerValues.length).setValues([rowForHeaders_(headerValues, obj)]);
}

function rowForHeaders_(headerValues, obj) {
  return headerValues.map(function (header) {
    if (!header) return "";
    const value = obj[header];
    return value === undefined || value === null ? "" : value;
  });
}

function findRowByValue_(target, fallbackHeaders, headerName, value) {
  const targetValue = clean_(value);
  if (!targetValue) return 0;

  const headerValues = headers_(target, fallbackHeaders);
  const columnIndex = headerValues.indexOf(headerName);
  const lastRow = target.getLastRow();
  if (columnIndex < 0 || lastRow < 2) return 0;

  const values = target.getRange(2, columnIndex + 1, lastRow - 1, 1).getDisplayValues();
  for (let index = 0; index < values.length; index += 1) {
    if (String(values[index][0]) === targetValue) return index + 2;
  }
  return 0;
}

function deleteRowsByValue_(target, fallbackHeaders, headerName, value) {
  const targetValue = clean_(value);
  if (!targetValue) return 0;

  const headerValues = headers_(target, fallbackHeaders);
  const columnIndex = headerValues.indexOf(headerName);
  const lastRow = target.getLastRow();
  if (columnIndex < 0 || lastRow < 2) return 0;

  const values = target.getRange(2, columnIndex + 1, lastRow - 1, 1).getDisplayValues();
  let deleted = 0;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (String(values[index][0]) === targetValue) {
      target.deleteRow(index + 2);
      deleted += 1;
    }
  }
  return deleted;
}

function normalizeMember_(input) {
  const member = input || {};
  return {
    id: clean_(member.id),
    name: clean_(member.name),
    balance: number_(member.balance),
    active: member.active === undefined ? true : Boolean(member.active),
    notes: clean_(member.notes),
  };
}

function normalizeTransaction_(input, members, fallbackDeltas) {
  const txn = input || {};
  const normalized = {
    id: clean_(txn.id || Utilities.getUuid()),
    transactionDate: dateOnly_(txn.transactionDate || txn.date || new Date()),
    createdAt: isoDateTime_(txn.createdAt || txn.date || new Date()),
    type: clean_(txn.type || "shared"),
    memo: clean_(txn.memo),
    amount: number_(txn.amount),
    memberId: clean_(txn.memberId),
    memberIds: splitIds_(txn.memberIds),
    fromMemberId: clean_(txn.fromMemberId),
    toMemberId: clean_(txn.toMemberId),
    payerId: clean_(txn.payerId),
    sharedAmount: number_(txn.sharedAmount),
    amountPerPerson: number_(txn.amountPerPerson),
    participants: parseParticipants_(txn.participants),
    memberDeltas: normalizeDeltas_(txn.memberDeltas && txn.memberDeltas.length ? txn.memberDeltas : fallbackDeltas),
  };

  if (!normalized.memberDeltas.length) {
    normalized.memberDeltas = computeMemberDeltas_(normalized, members);
  }
  return normalized;
}

function transactionRowObject_(txn, members) {
  const memberDeltasById = {};
  normalizeDeltas_(txn.memberDeltas).forEach(function (item) {
    memberDeltasById[item.memberId] = (memberDeltasById[item.memberId] || 0) + item.delta;
  });
  const deltaTotal = Object.keys(memberDeltasById).reduce(function (sum, memberId) {
    return sum + memberDeltasById[memberId];
  }, 0);
  const participantsJson = txn.participants && txn.participants.length ? JSON.stringify(txn.participants) : "";
  const restaurantReviewJson = restaurantReviewJson_(txn);

  const row = {
    id: txn.id,
    transactionDate: txn.transactionDate,
    createdAt: txn.createdAt,
    type: txn.type,
    typeLabel: typeLabel_(txn.type),
    memo: txn.memo,
    amount: txn.amount,
    memberId: txn.memberId,
    memberIds: txn.memberIds.join(","),
    fromMemberId: txn.fromMemberId,
    toMemberId: txn.toMemberId,
    payerId: txn.payerId,
    sharedAmount: txn.sharedAmount,
    amountPerPerson: txn.amountPerPerson,
    participantsJson: participantsJson,
    restaurantReviewJson: restaurantReviewJson,
    deltaTotal: deltaTotal,
  };

  members.forEach(function (member) {
    row[memberHeader_(member)] = memberDeltasById[member.id] || 0;
  });
  return row;
}

function computeMemberDeltas_(txn) {
  switch (txn.type) {
    case "deposit":
      return [{ memberId: txn.memberId, delta: number_(txn.amount) }].filter(function (item) { return item.memberId; });
    case "withdraw":
      return [{ memberId: txn.memberId, delta: -number_(txn.amount) }].filter(function (item) { return item.memberId; });
    case "transfer":
      return [
        { memberId: txn.fromMemberId, delta: -number_(txn.amount) },
        { memberId: txn.toMemberId, delta: number_(txn.amount) },
      ].filter(function (item) { return item.memberId; });
    case "shared": {
      const ids = txn.memberIds || [];
      const per = ids.length ? number_(txn.amount) / ids.length : 0;
      return ids.map(function (memberId) {
        return { memberId: memberId, delta: -per };
      });
    }
    case "delivery": {
      const participants = txn.participants || [];
      const sharedPer = participants.length ? number_(txn.sharedAmount) / participants.length : 0;
      const total = number_(txn.amount);
      const payerId = txn.payerId && txn.payerId !== "lab" ? txn.payerId : "";
      return participants.map(function (part) {
        const cost = number_(part.amount) + sharedPer;
        return { memberId: part.id, delta: -cost + (part.id === payerId ? total : 0) };
      });
    }
    default:
      return [];
  }
}

function normalizeDeltas_(deltas) {
  const totals = {};
  (deltas || []).forEach(function (item) {
    const memberId = clean_(item.memberId);
    if (!memberId) return;
    totals[memberId] = (totals[memberId] || 0) + number_(item.delta);
  });
  return Object.keys(totals).map(function (memberId) {
    return { memberId: memberId, delta: totals[memberId] };
  }).filter(function (item) {
    return item.delta;
  });
}

function restaurantReviewJson_(txn) {
  const memo = clean_(txn.memo);
  if (!memo.startsWith(REVIEW_TXN_PREFIX)) return "";
  return memo.slice(REVIEW_TXN_PREFIX.length);
}

function parseParticipants_(value) {
  let raw = value;
  if (Array.isArray(raw)) {
    return raw.map(function (part) {
      return { id: clean_(part.id || part.memberId), amount: number_(part.amount) };
    }).filter(function (part) {
      return part.id;
    });
  }
  raw = clean_(raw);
  if (!raw || raw.charAt(0) !== "[") return [];
  try {
    return parseParticipants_(JSON.parse(raw));
  } catch (error) {
    return [];
  }
}

function splitIds_(value) {
  if (Array.isArray(value)) return value.map(clean_).filter(Boolean);
  return clean_(value).split(",").map(function (item) {
    return item.trim();
  }).filter(Boolean);
}

function dateOnly_(value) {
  if (Object.prototype.toString.call(value) === "[object Date]" && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  const text = clean_(value);
  const match = text.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function isoDateTime_(value) {
  if (Object.prototype.toString.call(value) === "[object Date]" && !isNaN(value.getTime())) {
    return value.toISOString();
  }
  const text = clean_(value);
  if (!text) return new Date().toISOString();
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return text;
  const parsed = new Date(text);
  return isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

function clean_(value) {
  if (value === undefined || value === null) return "";
  if (Object.prototype.toString.call(value) === "[object Date]" && !isNaN(value.getTime())) {
    return value.toISOString();
  }
  return String(value);
}

function number_(value) {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(String(value).replace(/,/g, ""));
  return isFinite(n) ? n : 0;
}

function typeLabel_(type) {
  const labels = {
    deposit: "입금",
    withdraw: "출금",
    labSettlement: "랩비 카드 정산",
    personalSettlement: "개인 간 정산",
    groupSettlement: "전체 공동 지출",
    // Preserve labels for historical records and old backups.
    transfer: "송금",
    shared: "공동지출",
    delivery: "배달정산",
    restaurantReview: "식당 리뷰",
  };
  return labels[type] || type || "";
}
