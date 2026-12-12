(() => {
  "use strict";

  const SCRIPT_URL = "https://script.google.com/macros/s/AKfycbxxwIqPZrEBpOXO9Izb5WLIsmzyvFMDqCru7kT7VlLQHoPP0f-fiQgwwKfNWOJ8gYCX4A/exec";
  const KAKAO_JS_KEY = "c7dfd909d0143edbc6e746d79027416d";
  const BASELINE = 50000;
  const THRESHOLD = 20000;
  const CACHE_KEY = "lab-ledger-cache-v2";
  const SETTLEMENT_PREFIX = "__ledger_settlement_v3__:";
  const settlementLabels = { labSettlement: "랩비 카드 정산", personalSettlement: "개인 간 정산", groupSettlement: "전체 공동 지출" };
  const NOTICE_ID = "__lab_notice__";
  const NOTICE_MEMO_PREFIX = "__lab_notice__:";
  const REVIEW_TXN_TYPE = "restaurantReview";
  const REVIEW_TXN_PREFIX = "__restaurant_review__:";
  const REVIEW_TXN_OFFSET_PREFIX = "__restaurant_review_offset__:";
  const REQUIRED_SCHEMA_VERSION = "flat-member-columns-v1";
  const MUTATION_ACTIONS = new Set([
    "saveAll",
    "appendTransaction",
    "appendTransactions",
    "updateTransaction",
    "deleteTransaction",
    "addMember",
    "updateMember",
    "deleteMember",
  ]);

  const app = document.getElementById("app");

  const state = {
    members: [],
    transactions: [],
    restaurants: [],
    reviews: [],
    noticeTransaction: null,
    noticeStatus: "",
    activeTab: "home",
    status: "loading",
    statusDetail: "구글 시트 확인 중",
    error: "",
    lastSynced: null,
    txType: "delivery",
    historyFilter: "all",
    historySort: "desc",
    historySearch: "",
    expandedTxnId: "",
    expandedMemberId: "",
    selectedRestaurantId: "",
    restaurantSearchResults: [],
    restaurantMapError: "",
    reviewStoreStatus: "",
    reviewsNeedSync: false,
    remoteLedgerMissing: false,
    canRestoreFromCache: false,
    backendSupportsMutations: false,
    mail: { available: false, configuredMemberIds: [], deliveries: [] },
    modal: null,
    saving: false,
  };

  const form = {
    notice: { text: "", dirty: false },
    entry: { transactionDate: todayInputDate() },
    deposit: { memberId: "", amount: "", memo: "" },
    withdraw: { memberId: "", amount: "", memo: "" },
    shared: { memberIds: [], amount: "", memo: "" },
    transfer: { fromMemberId: "", toMemberId: "", amount: "", memo: "" },
    delivery: { memberIds: [], amounts: {}, sharedAmount: "", payerId: "lab", memo: "" },
    restaurant: { query: "", memberId: "", rating: "5", comment: "" },
    member: { name: "", balance: "50000" },
    editMemberId: "",
    editBalance: "",
    editTxn: {
      id: "",
      type: "",
      date: "",
      transactionDate: "",
      memberId: "",
      amount: "",
      memo: "",
      fromMemberId: "",
      toMemberId: "",
      memberIds: [],
      amounts: {},
      sharedAmount: "",
      payerId: "lab",
    },
  };

  const txLabels = {
    deposit: "입금",
    withdraw: "출금",
    shared: "전체 공동 지출",
    transfer: "개인 간 정산",
    delivery: "랩비 카드 정산",
  };

  const avatarPalette = [
    ["#dbeafe", "#1d4ed8"],
    ["#dcfce7", "#15803d"],
    ["#fef3c7", "#92400e"],
    ["#fce7f3", "#9d174d"],
    ["#d1fae5", "#065f46"],
    ["#ede9fe", "#5b21b6"],
    ["#e0f2fe", "#0369a1"],
  ];

  let kakaoLoader = null;
  let restaurantMap = null;
  let restaurantMarkers = [];
  let restaurantInfoWindow = null;
  let reviewAutoSyncTimer = null;
  let lastReviewAutoSyncSignature = "";

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function fmt(value) {
    return new Intl.NumberFormat("ko-KR").format(Math.round(Number(value) || 0));
  }

  function parseMoney(value) {
    const cleaned = String(value ?? "").replace(/[^\d.-]/g, "");
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : 0;
  }

  function todayInputDate() {
    const date = new Date();
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return date.toISOString().slice(0, 10);
  }

  function dateOnly(value) {
    const text = String(value || "");
    const match = text.match(/^\d{4}-\d{2}-\d{2}/);
    if (match) return match[0];
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? todayInputDate() : date.toISOString().slice(0, 10);
  }

  function txnSortValue(txn) {
    return `${txn.transactionDate || dateOnly(txn.date)}T${String(txn.createdAt || txn.date || "").slice(11, 19) || "00:00:00"}`;
  }

  function displayTxnDate(txn) {
    const date = txn.transactionDate || dateOnly(txn.date);
    const created = new Date(txn.createdAt || txn.date || date);
    const time = Number.isNaN(created.getTime())
      ? ""
      : created.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
    return time ? `${date} · ${time}` : date;
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function normalizeRestaurant(restaurant) {
    return {
      ...restaurant,
      id: String(restaurant.id || uid()),
      provider: String(restaurant.provider || "kakao"),
      providerPlaceId: String(restaurant.providerPlaceId || restaurant.placeId || ""),
      name: String(restaurant.name || ""),
      address: String(restaurant.address || ""),
      lat: Number(restaurant.lat) || 0,
      lng: Number(restaurant.lng) || 0,
      phone: String(restaurant.phone || ""),
      category: String(restaurant.category || ""),
      placeUrl: String(restaurant.placeUrl || ""),
      createdAt: restaurant.createdAt || new Date().toISOString(),
    };
  }

  function normalizeReview(review) {
    return {
      ...review,
      id: String(review.id || uid()),
      restaurantId: String(review.restaurantId || ""),
      memberId: String(review.memberId || ""),
      rating: Math.max(1, Math.min(5, Number(review.rating) || 5)),
      comment: String(review.comment || ""),
      createdAt: review.createdAt || new Date().toISOString(),
    };
  }

  function mergeById(...groups) {
    const merged = new Map();
    groups.flat().forEach((item) => {
      if (!item?.id) return;
      merged.set(item.id, { ...(merged.get(item.id) || {}), ...item });
    });
    return [...merged.values()];
  }

  function isRestaurantReviewTxn(txn) {
    const memo = String(txn?.memo || "");
    // Keep filtering legacy review rows that were briefly stored as deposit/withdraw pairs.
    return txn?.type === REVIEW_TXN_TYPE
      || memo.startsWith(REVIEW_TXN_PREFIX)
      || memo.startsWith(REVIEW_TXN_OFFSET_PREFIX);
  }

  function parseRestaurantReviewTxn(txn) {
    if (!isRestaurantReviewTxn(txn)) return null;
    const memo = String(txn.memo || "");
    if (!memo.startsWith(REVIEW_TXN_PREFIX)) return null;

    try {
      const payload = JSON.parse(memo.slice(REVIEW_TXN_PREFIX.length));
      const restaurant = normalizeRestaurant(payload.restaurant || {});
      const review = normalizeReview({
        ...(payload.review || {}),
        restaurantId: payload.review?.restaurantId || restaurant.id,
      });
      if (!restaurant.id || !review.id || !review.restaurantId) return null;
      return { restaurant, review };
    } catch {
      return null;
    }
  }

  function extractRestaurantReviewData(transactions) {
    const restaurants = [];
    const reviews = [];
    transactions.forEach((txn) => {
      const parsed = parseRestaurantReviewTxn(txn);
      if (!parsed) return;
      restaurants.push(parsed.restaurant);
      reviews.push(parsed.review);
    });
    return { restaurants, reviews };
  }

  function normalizeParticipants(value) {
    let items = [];
    if (Array.isArray(value)) {
      items = value;
    } else if (typeof value === "string" && value.trim().startsWith("[")) {
      try {
        items = JSON.parse(value);
      } catch {
        items = [];
      }
    }
    return items.map((part) => ({
      id: String(part.id),
      amount: Number(part.amount) || 0,
    }));
  }

  function encodeRestaurantReviewTxn(restaurant, review) {
    const payload = JSON.stringify({ restaurant, review });
    const createdAt = review.createdAt || new Date().toISOString();
    return {
      id: `review-${review.id}`,
      date: createdAt,
      createdAt,
      transactionDate: dateOnly(createdAt),
      type: REVIEW_TXN_TYPE,
      amount: 0,
      memo: `${REVIEW_TXN_PREFIX}${payload}`,
      memberId: review.memberId || "",
      memberIds: "",
      amountPerPerson: 0,
      fromMemberId: "",
      toMemberId: "",
      payerId: "",
      sharedAmount: 0,
      participants: [],
    };
  }

  function withRestaurantReviewTransactions(transactions, restaurants, reviews) {
    const byRestaurantId = Object.fromEntries(restaurants.map((restaurant) => [restaurant.id, restaurant]));
    const encoded = reviews
      .map((review) => {
        const restaurant = byRestaurantId[review.restaurantId];
        return restaurant ? encodeRestaurantReviewTxn(restaurant, review) : null;
      })
      .filter(Boolean);
    return [
      ...(state.noticeTransaction ? [state.noticeTransaction] : []),
      ...encoded,
      ...transactions.filter((txn) => txn.id !== NOTICE_ID && !isRestaurantReviewTxn(txn)),
    ];
  }

  function noticeText(txn = state.noticeTransaction) {
    if (!txn?.memo?.startsWith(NOTICE_MEMO_PREFIX)) return "";
    try {
      return String(JSON.parse(txn.memo.slice(NOTICE_MEMO_PREFIX.length)).text || "");
    } catch {
      return "";
    }
  }

  function restaurantReviewSignature(restaurants = state.restaurants, reviews = state.reviews) {
    const normalizedRestaurants = restaurants
      .map((restaurant) => ({
        id: restaurant.id,
        providerPlaceId: restaurant.providerPlaceId,
        name: restaurant.name,
        address: restaurant.address,
        lat: restaurant.lat,
        lng: restaurant.lng,
        placeUrl: restaurant.placeUrl,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const normalizedReviews = reviews
      .map((review) => ({
        id: review.id,
        restaurantId: review.restaurantId,
        memberId: review.memberId,
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return JSON.stringify({ restaurants: normalizedRestaurants, reviews: normalizedReviews });
  }

  function scheduleRestaurantReviewSync() {
    if (state.activeTab !== "restaurants" || state.saving || !state.reviews.length || !state.reviewsNeedSync) return;
    const signature = restaurantReviewSignature();
    if (signature === lastReviewAutoSyncSignature) return;
    window.clearTimeout(reviewAutoSyncTimer);
    reviewAutoSyncTimer = window.setTimeout(() => {
      if (state.activeTab !== "restaurants" || state.saving || !state.reviewsNeedSync) return;
      lastReviewAutoSyncSignature = signature;
      const byRestaurantId = Object.fromEntries(state.restaurants.map((restaurant) => [restaurant.id, restaurant]));
      const reviewTransactions = state.reviews
        .map((review) => {
          const restaurant = byRestaurantId[review.restaurantId];
          return restaurant ? transactionPayload(encodeRestaurantReviewTxn(restaurant, review)) : null;
        })
        .filter(Boolean);
      if (!reviewTransactions.length) return;
      applyRestaurantMutation(state.restaurants, state.reviews, {
        action: "appendTransactions",
        transactions: reviewTransactions,
        memberDeltas: [],
      });
    }, 500);
  }

  function isLocalHttp() {
    return location.protocol.startsWith("http") && ["127.0.0.1", "localhost", "::1"].includes(location.hostname);
  }

  function settlementKind(txn) {
    if (txn.settlementKind) return txn.settlementKind;
    if (settlementLabels[txn.type]) return txn.type;
    if (txn.type === "delivery") return txn.payerId && txn.payerId !== "lab" ? "personalSettlement" : "labSettlement";
    if (["transfer", "multiTransfer"].includes(txn.type)) return "personalSettlement";
    return txn.type === "shared" ? "groupSettlement" : "";
  }

  function decodeSettlement(txn) {
    if (!txn.memo?.startsWith(SETTLEMENT_PREFIX)) return txn;
    try {
      const meta = JSON.parse(txn.memo.slice(SETTLEMENT_PREFIX.length));
      if (!["delivery", "shared", "transfer", "multiTransfer"].includes(meta.model)) return txn;
      return { ...txn, type: meta.model, settlementKind: settlementKind(txn), memo: String(meta.text || ""), tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [] };
    } catch { return txn; }
  }

  function tagFields(current, name) {
    return `<fieldset class="field tag-fields"><legend>태그</legend>
      <div class="row" style="justify-content:flex-start">
        <label><input type="checkbox" data-form="${name}" data-field="tagMeal" ${current.tagMeal ? "checked" : ""}> 식사</label>
        <label><input type="checkbox" data-form="${name}" data-field="tagTaxi" ${current.tagTaxi ? "checked" : ""}> 택시</label>
      </div>
      <label for="${name}-tags">기타 태그</label>
      <input id="${name}-tags" type="text" maxlength="120" data-form="${name}" data-field="customTags" value="${escapeHtml(current.customTags || "")}" placeholder="직접 입력, 쉼표로 구분">
    </fieldset>`;
  }

  function tagsFromFields(current) {
    return [...new Set([current.tagMeal ? "식사" : "", current.tagTaxi ? "택시" : "", ...(current.customTags || "").split(",")].map((tag) => tag.trim()).filter(Boolean))];
  }

  function initializeSettlement(name) {
    const current = form[name];
    if (!current.settlementReady) {
      Object.assign(current, { settlementReady: true, notifyParticipants: name === "transfer" && state.mail.available, memberIds: name === "shared" ? state.members.map((member) => member.id) : [], amounts: {}, sharedAmount: "", payerId: "lab", toMemberId: "", mode: name === "transfer" ? "personal" : "allocation", settlementKind: { delivery: "labSettlement", transfer: "personalSettlement", shared: "groupSettlement" }[name] });
    }
    return current;
  }

  function settlementFields(current, name) {
    const personal = current.mode === "personal";
    const kind = current.settlementKind;
    const members = state.members.filter((member) => !personal || member.id !== current.toMemberId);
    const ids = current.memberIds || [];
    const chips = members.map((member) => `<button type="button" class="chip ${ids.includes(member.id) ? "active" : ""}" data-action="settlement-member" data-form="${name}" data-id="${member.id}">${escapeHtml(member.name)}</button>`).join("");
    const payer = personal ? current.toMemberId : current.payerId;
    const payers = state.members.map((member) => `<button type="button" class="chip ${payer === member.id ? "active" : ""}" data-action="settlement-payer" data-form="${name}" data-id="${member.id}">${escapeHtml(member.name)}</button>`).join("");
    return `
      ${personal ? `<div class="field"><div class="field-label">받는 사람</div><div class="chips">${payers}</div></div>` : ""}
      <div class="field"><div class="field-label">${personal ? "보내는 사람" : "참여 멤버"}</div><div class="chips">${chips}</div></div>
      <div class="field"><div class="field-label">${personal ? "정산 금액" : "개인별 부담액"}</div><div class="mini-grid">
        ${ids.map((id) => {
          const member = state.members.find((item) => item.id === id);
          return `<div class="member-input-row">${avatar(member?.name || "?", 30)}<strong>${escapeHtml(member?.name || "?")}</strong><div class="input-money"><input type="number" min="0" step="any" inputmode="decimal" data-form="${name}" data-field="amounts" data-id="${id}" value="${escapeHtml(current.amounts[id] || "")}" aria-label="${escapeHtml(member?.name || "?")} 금액" placeholder="0"><span>원</span></div></div>`;
        }).join("")}
      </div></div>
      ${personal ? "" : `<div class="field"><label for="${name}-shared">공동 금액</label><input id="${name}-shared" type="number" min="0" step="any" data-form="${name}" data-field="sharedAmount" value="${escapeHtml(current.sharedAmount || "")}"></div>
      <div class="field"><div class="field-label">결제자</div>${kind === "labSettlement" ? `<strong>랩비 카드</strong>` : `<div class="chips">${kind === "groupSettlement" ? `<button type="button" class="chip ${payer === "lab" ? "active" : ""}" data-action="settlement-payer" data-form="${name}" data-id="lab">랩비 카드</button>` : ""}${payers}</div>`}</div>`}
      ${tagFields(current, name)}<div data-settlement-preview="${name}">${settlementPreview(current)}</div>`;
  }

  function settlementPreview(current) {
    try {
      const txn = settlementFromFields(current);
      return `<div class="preview"><div class="section-title">정산 미리보기</div>${computeChanges(txn).map((change) => `<div class="row"><strong>${escapeHtml(memberById()[change.memberId]?.name || "?")}</strong><span class="amount ${change.delta >= 0 ? "pos" : "neg"}">${change.delta >= 0 ? "+" : ""}${fmt(change.delta)}원</span></div>`).join("")}<div class="row"><span>합계</span><strong>${fmt(txn.amount)}원</strong></div></div>`;
    } catch { return ""; }
  }

  function updateSettlementPreview() {
    const target = app.querySelector("[data-settlement-preview]");
    if (target) target.innerHTML = settlementPreview(form[target.dataset.settlementPreview]);
  }

  function renderNewSettlementForm() {
    const name = state.txType;
    const current = initializeSettlement(name);
    return `<form class="form-panel" data-form-root="${name}">${renderTransactionDateField()}${settlementFields(current, name)}
      <div class="field"><label for="${name}-memo">메모</label><input id="${name}-memo" data-form="${name}" data-field="memo" value="${escapeHtml(current.memo || "")}"></div>
      ${name === "transfer" ? `<div class="field"><label class="mail-option"><input type="checkbox" data-form="transfer" data-field="notifyParticipants" ${current.notifyParticipants ? "checked" : ""} ${state.mail.available ? "" : "disabled"}> 참여자에게 메일 알림</label>${state.mail.available ? "" : `<div class="note">메일 알림 설정 대기 중</div>`}</div>` : ""}
      ${renderSaveButton()}</form>`;
  }

  function settlementFromFields(current) {
    const ids = current.memberIds || [];
    const personal = current.mode === "personal";
    const amounts = ids.map((id) => ({ id, amount: parseMoney(current.amounts[id]) }));
    const sharedAmount = personal ? 0 : parseMoney(current.sharedAmount);
    const amount = amounts.reduce((sum, item) => sum + item.amount, 0) + sharedAmount;
    if (!ids.length || amount <= 0 || sharedAmount < 0 || amounts.some((item) => item.amount < 0)) throw new Error("참여 멤버와 금액을 확인해 주세요.");
    const recipient = current.toMemberId;
    if (personal && (!recipient || ids.includes(recipient))) throw new Error("받는 사람과 보내는 사람을 확인해 주세요.");
    const payerId = current.settlementKind === "labSettlement" ? "lab" : current.payerId;
    if (!personal && payerId !== "lab" && !state.members.some((member) => member.id === payerId)) throw new Error("결제자를 선택해 주세요.");
    if (!personal && current.settlementKind === "personalSettlement" && payerId === "lab") throw new Error("개인 결제자를 선택해 주세요.");
    return { type: personal ? "multiTransfer" : "delivery", settlementKind: current.settlementKind, amount, participants: amounts, sharedAmount, payerId: personal ? "" : payerId, toMemberId: personal ? recipient : "", fromMemberId: "", memberId: "", memberIds: [], amountPerPerson: 0, tags: tagsFromFields(current) };
  }

  async function submitNewSettlement() {
    const name = state.txType;
    const current = initializeSettlement(name);
    if (current.notifyParticipants && !state.mail.available) return setStatusError("메일 알림 설정을 먼저 완료해 주세요.");
    try {
      const now = new Date().toISOString();
      const txn = { ...settlementFromFields(current), id: uid(), createdAt: now, date: now, transactionDate: form.entry.transactionDate || todayInputDate(), memo: current.memo || "" };
      const changes = computeChanges(txn);
      const members = state.members.map((member) => ({ ...member, balance: member.balance + (changes.find((change) => change.memberId === member.id)?.delta || 0) }));
      await applyTargetedUpdate({ members, transactions: [txn, ...state.transactions], payload: { action: "appendTransaction", transaction: transactionPayload(txn), memberDeltas: changes, notifyParticipants: name === "transfer" && current.notifyParticipants === true }, afterSuccess: () => { form[name] = { memo: "" }; } });
    } catch (error) { setStatusError(error.message); }
  }

  function financialFingerprint(current) {
    return JSON.stringify([current.memberId, current.amount, current.fromMemberId, current.toMemberId, current.memberIds, current.amounts, current.sharedAmount, current.payerId]);
  }

  function parseSheet(data) {
    const members = (data.members || []).map((member) => ({
      ...member,
      id: String(member.id),
      name: String(member.name || ""),
      balance: Number(member.balance) || 0,
    }));

    const transactions = (data.transactions || []).map(decodeSettlement).map((txn) => ({
      ...txn,
      id: String(txn.id || uid()),
      transactionDate: dateOnly(txn.transactionDate || txn.date || txn.createdAt),
      createdAt: txn.createdAt || txn.date || new Date().toISOString(),
      date: txn.date || txn.createdAt || new Date().toISOString(),
      type: txn.type || "shared",
      amount: Number(txn.amount) || 0,
      amountPerPerson: Number(txn.amountPerPerson) || 0,
      sharedAmount: Number(txn.sharedAmount) || 0,
      memberId: String(txn.memberId || ""),
      fromMemberId: String(txn.fromMemberId || ""),
      toMemberId: String(txn.toMemberId || ""),
      payerId: String(txn.payerId || ""),
      memberIds: Array.isArray(txn.memberIds)
        ? txn.memberIds.map(String)
        : String(txn.memberIds || "").split(",").filter(Boolean),
      participants: normalizeParticipants(txn.participants),
      memberDeltas: Array.isArray(txn.memberDeltas)
        ? txn.memberDeltas.map((item) => ({ memberId: String(item.memberId || ""), delta: Number(item.delta) || 0 })).filter((item) => item.memberId && item.delta)
        : [],
      memo: String(txn.memo || ""),
    }));

    const embedded = extractRestaurantReviewData(transactions);
    const restaurants = mergeById(
      embedded.restaurants,
      (data.restaurants || []).map(normalizeRestaurant)
    );
    const reviews = mergeById(
      embedded.reviews,
      (data.reviews || []).map(normalizeReview)
    );

    const contentTransactions = transactions.filter((txn) => txn.id !== NOTICE_ID);
    const ledgerTransactions = contentTransactions.filter((txn) => !isRestaurantReviewTxn(txn));
    const reviewTransactions = transactions.filter(isRestaurantReviewTxn);

    return {
      members,
      transactions: ledgerTransactions,
      restaurants,
      reviews,
      noticeTransaction: transactions.find((txn) => txn.id === NOTICE_ID) || null,
      sourceTransactionCount: contentTransactions.length,
      sourceReviewTransactionCount: reviewTransactions.length,
      capabilities: Array.isArray(data.capabilities) ? data.capabilities.map(String) : [],
      backendVersion: String(data.backendVersion || ""),
      schemaVersion: String(data.schemaVersion || ""),
      mail: data.mail && typeof data.mail === "object" ? data.mail : { available: false, configuredMemberIds: [], deliveries: [] },
    };
  }

  function saveCache(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ noticeTransaction: state.noticeTransaction, ...data, savedAt: new Date().toISOString() }));
    } catch {
      // Cache failure should never block the ledger itself.
    }
  }

  function readCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  async function fetchJson(url) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 25000);
      let retryable = true;
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!response.ok) {
          retryable = [404, 408, 429].includes(response.status) || response.status >= 500;
          throw new Error(`${response.status} ${response.statusText}`.trim());
        }
        retryable = false;
        return await response.json();
      } catch (error) {
        if (!retryable || attempt === 2) throw error;
      } finally {
        clearTimeout(timeout);
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }

  async function fetchLedger() {
    const sources = isLocalHttp() ? ["/api/ledger", SCRIPT_URL] : [SCRIPT_URL];
    const errors = [];

    for (const source of sources) {
      try {
        const data = parseSheet(await fetchJson(source));
        return { data, source };
      } catch (error) {
        errors.push(`${source}: ${error.message || error}`);
      }
    }

    throw new Error(errors.join(" / "));
  }

  async function postLedgerMutation(payload) {
    if (state.remoteLedgerMissing && !state.canRestoreFromCache) {
      throw new Error("구글 시트 거래 기록이 리뷰 데이터만 남은 상태라 저장을 중단했습니다. 먼저 구글 시트 버전 기록이나 다른 브라우저 캐시로 복구해 주세요.");
    }
    const action = String(payload.action || "saveAll");
    if (MUTATION_ACTIONS.has(action) && !state.backendSupportsMutations) {
      throw new Error("구글 Apps Script가 아직 행 단위 저장을 지원하지 않아 저장을 중단했습니다. apps-script/Code.gs로 웹 앱을 먼저 업데이트해 주세요.");
    }
    const body = JSON.stringify(payload);

    if (isLocalHttp()) {
      try {
        const response = await fetch("/api/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}`.trim());
        }
        return { verified: true };
      } catch (error) {
        console.warn("Local save proxy failed, falling back to Apps Script:", error);
      }
    }

    await fetch(SCRIPT_URL, {
      method: "POST",
      mode: "no-cors",
      body,
    });
    return { verified: false };
  }

  async function saveLedgerSnapshot(members, transactions, restaurants = state.restaurants, reviews = state.reviews) {
    const storedTransactions = withRestaurantReviewTransactions(transactions, restaurants, reviews).map(transactionPayload);
    saveCache({ members, transactions, restaurants, reviews });
    return postLedgerMutation({ action: "saveAll", members, transactions: storedTransactions, restaurants, reviews });
  }

  function transactionPayload(txn) {
    return {
      ...txn,
      type: settlementKind(txn) || txn.type,
      memo: settlementKind(txn) ? SETTLEMENT_PREFIX + JSON.stringify({ model: txn.type, text: txn.memo || "", tags: txn.tags || [] }) : txn.memo,
      transactionDate: dateOnly(txn.transactionDate || txn.date || txn.createdAt),
      createdAt: txn.createdAt || txn.date || new Date().toISOString(),
      memberIds: Array.isArray(txn.memberIds) ? txn.memberIds : String(txn.memberIds || "").split(",").filter(Boolean),
      participants: normalizeParticipants(txn.participants),
      memberDeltas: memberDeltasForTransaction(txn),
    };
  }

  function memberDeltasFromChanges(changes) {
    const totals = new Map();
    changes.forEach((change) => {
      if (!change.memberId) return;
      totals.set(change.memberId, (totals.get(change.memberId) || 0) + (Number(change.delta) || 0));
    });
    return [...totals.entries()].map(([memberId, delta]) => ({ memberId, delta }));
  }

  function memberDeltasForTransaction(txn) {
    return memberDeltasFromChanges(computeChanges(txn));
  }

  function memberDeltasBetweenTransactions(original, edited) {
    const oldTotals = changeTotalsByMember(original);
    const newTotals = changeTotalsByMember(edited);
    const ids = new Set([...oldTotals.keys(), ...newTotals.keys()]);
    return [...ids].map((memberId) => ({
      memberId,
      delta: (newTotals.get(memberId) || 0) - (oldTotals.get(memberId) || 0),
    })).filter((item) => item.delta);
  }

  async function loadLedger() {
    const cached = readCache();
    if (cached?.members && cached?.transactions) {
      state.members = cached.members;
      state.transactions = cached.transactions.filter((txn) => txn.id !== NOTICE_ID).map(decodeSettlement);
      state.restaurants = cached.restaurants || [];
      state.reviews = cached.reviews || [];
      state.noticeTransaction = cached.noticeTransaction || cached.transactions.find((txn) => txn.id === NOTICE_ID) || null;
      if (!form.notice.dirty) form.notice.text = noticeText();
      state.reviewsNeedSync = false;
      state.status = "cached";
      state.statusDetail = "캐시 표시 중";
      state.error = "";
      render();
    } else {
      state.status = "loading";
      state.statusDetail = "구글 시트 확인 중";
      state.error = "";
      render();
    }

    try {
      const result = await fetchLedger();
      const remoteRestaurants = result.data.restaurants;
      const remoteReviews = result.data.reviews;
      const cachedRestaurants = cached?.restaurants || [];
      const cachedReviews = cached?.reviews || [];
      const cachedTransactions = (cached?.transactions || []).filter((txn) => txn.id !== NOTICE_ID).map(decodeSettlement);
      const remoteHasOnlyReviewRows = result.data.sourceTransactionCount > 0
        && result.data.sourceTransactionCount === result.data.sourceReviewTransactionCount
        && remoteReviews.length > 0;
      state.members = result.data.members;
      state.noticeTransaction = result.data.noticeTransaction;
      if (!form.notice.dirty) form.notice.text = noticeText();
      state.transactions = remoteHasOnlyReviewRows && cachedTransactions.length
        ? cachedTransactions
        : result.data.transactions;
      state.restaurants = remoteRestaurants.length ? remoteRestaurants : cachedRestaurants;
      state.reviews = remoteReviews.length ? remoteReviews : cachedReviews;
      state.reviewsNeedSync = !remoteReviews.length && cachedReviews.length > 0;
      state.remoteLedgerMissing = remoteHasOnlyReviewRows;
      state.canRestoreFromCache = remoteHasOnlyReviewRows && cachedTransactions.length > 0;
      state.backendSupportsMutations = result.data.schemaVersion === REQUIRED_SCHEMA_VERSION
        && result.data.capabilities.includes("appendTransaction");
      state.mail = result.data.mail;
      state.status = "ok";
      state.statusDetail = result.source === "/api/ledger" ? "로컬 프록시로 연결됨" : "구글 시트 연결됨";
      state.lastSynced = new Date();
      state.error = remoteHasOnlyReviewRows
        ? cachedTransactions.length
          ? "구글 시트 거래 기록이 식당 리뷰 행만 반환되어, 이 브라우저에 남은 캐시 거래내역을 표시 중입니다. 캐시 거래내역 복구 버튼으로 구글 시트에 되돌릴 수 있습니다."
          : "구글 시트 거래 기록이 식당 리뷰 행만 남은 상태입니다. 저장을 잠시 막았습니다. 구글 시트 버전 기록이나 예전 캐시가 남아 있는 다른 브라우저에서 복구가 필요합니다."
        : "";
      if (!remoteHasOnlyReviewRows || cachedTransactions.length) {
        saveCache({
          members: state.members,
          transactions: state.transactions,
          restaurants: state.restaurants,
          reviews: state.reviews,
        });
      }
    } catch (error) {
      state.status = cached ? "cached" : "error";
      state.statusDetail = cached ? "캐시 표시 중" : "연결 실패";
      state.error = error.message || "데이터를 불러오지 못했습니다.";
    }
    render();
  }

  async function applySnapshotUpdate(members, transactions, afterSuccess) {
    state.members = members;
    state.transactions = transactions;
    state.saving = true;
    state.status = "saving";
    state.statusDetail = "저장 중";
    state.error = "";
    render();

    try {
      const result = await saveLedgerSnapshot(members, transactions);
      afterSuccess?.();
      state.status = result.verified ? "ok" : "sent";
      state.statusDetail = result.verified ? "구글 시트에 저장됨" : "저장 요청 전송됨";
      state.lastSynced = new Date();
      state.remoteLedgerMissing = false;
      state.canRestoreFromCache = false;
    } catch (error) {
      state.status = "error";
      state.statusDetail = "저장 실패";
      state.error = error.message || "저장하지 못했습니다.";
    } finally {
      state.saving = false;
      render();
    }
  }

  async function saveNotice() {
    if (state.saving) return;
    syncInputs();
    const text = form.notice.text.trim();
    if (text.length > 2000) return setStatusError("공지는 2,000자 이내로 입력해 주세요.");
    const now = new Date().toISOString();
    const transaction = transactionPayload({
      id: NOTICE_ID,
      type: "notice",
      amount: 0,
      memo: NOTICE_MEMO_PREFIX + JSON.stringify({ text }),
      transactionDate: todayInputDate(),
      createdAt: now,
    });
    state.saving = true;
    state.error = "";
    state.noticeStatus = "저장 중...";
    render();
    try {
      await postLedgerMutation({ action: "updateTransaction", transaction, memberDeltas: [] });
      const result = await fetchLedger();
      if (!result.data.noticeTransaction || noticeText(result.data.noticeTransaction) !== text) {
        throw new Error("공지 저장 여부를 확인하지 못했습니다. 새로고침 후 확인해 주세요.");
      }
      state.noticeTransaction = result.data.noticeTransaction;
      form.notice.text = text;
      form.notice.dirty = false;
      saveCache({ members: state.members, transactions: state.transactions, restaurants: state.restaurants, reviews: state.reviews });
      state.noticeStatus = "공지 저장됨";
      state.status = "ok";
      state.statusDetail = "구글 시트에 저장됨";
      state.lastSynced = new Date();
    } catch (error) {
      state.noticeStatus = "공지 저장 확인 실패";
      state.error = error.message || "공지를 저장하지 못했습니다.";
    } finally {
      state.saving = false;
      render();
    }
  }

  async function verifyMailStatus(transactionId) {
    const pendingText = "저장 요청 전송됨 · 메일 상태 확인 중";
    try {
      const result = await fetchJson(SCRIPT_URL + "?action=notificationStatus&transactionId=" + encodeURIComponent(transactionId));
      if (state.pendingMailTxnId !== transactionId || state.saving || state.statusDetail !== pendingText) return;
      const deliveries = (result.mail?.deliveries || []).filter((item) => item.transactionId === transactionId);
      const confirmed = result.transactionId === transactionId ? deliveries.length > 0 : (result.transactions || []).some((txn) => txn.id === transactionId);
      state.mail = result.mail || state.mail;
      if (!confirmed) {
        state.statusDetail = "저장 요청 전송됨 · 메일 상태 미확인";
      } else {
        const sent = deliveries.filter((item) => item.status === "sent").length;
        const missing = deliveries.filter((item) => item.status === "unregistered").length;
        const failed = deliveries.filter((item) => !["sent", "unregistered"].includes(item.status)).length;
        state.status = "ok";
        state.statusDetail = `거래 저장됨 · 메일 발송 ${sent}명${missing ? ` · 이메일 미등록 ${missing}명` : ""}${failed ? ` · 발송 미완료 ${failed}명` : ""}${!deliveries.length ? " · 메일 상태 미확인" : ""}`;
        state.lastSynced = new Date();
      }
      render();
    } catch {
      if (state.pendingMailTxnId === transactionId && !state.saving && state.statusDetail === pendingText) {
        state.statusDetail = "저장 요청 전송됨 · 메일 상태 미확인";
        render();
      }
    }
  }

  async function applyTargetedUpdate({ members, transactions, payload, afterSuccess }) {
    state.members = members;
    state.transactions = transactions;
    state.pendingMailTxnId = "";
    state.saving = true;
    state.status = "saving";
    state.statusDetail = "저장 중";
    state.error = "";
    saveCache({ members, transactions, restaurants: state.restaurants, reviews: state.reviews });
    render();
    let mailCheck = "";
    try {
      const result = await postLedgerMutation(payload);
      afterSuccess?.();
      state.status = result.verified ? "ok" : "sent";
      state.statusDetail = result.verified ? "구글 시트에 저장됨" : "저장 요청 전송됨";
      if (payload.notifyParticipants === true) {
        mailCheck = payload.transaction.id;
        state.pendingMailTxnId = mailCheck;
        state.statusDetail = "저장 요청 전송됨 · 메일 상태 확인 중";
      }
      state.lastSynced = new Date();
      state.remoteLedgerMissing = false;
      state.canRestoreFromCache = false;
    } catch (error) {
      state.status = "error";
      state.statusDetail = "저장 실패";
      state.error = error.message || "저장하지 못했습니다.";
    } finally {
      state.saving = false;
      render();
    }
    if (mailCheck) void verifyMailStatus(mailCheck);
  }

  async function applyRestaurantMutation(restaurants, reviews, payload, afterSuccess) {
    state.restaurants = restaurants;
    state.reviews = reviews;
    state.saving = true;
    state.status = "saving";
    state.statusDetail = "저장 중";
    state.reviewStoreStatus = "식당 리뷰 저장 중";
    state.error = "";
    saveCache({ members: state.members, transactions: state.transactions, restaurants, reviews });
    render();

    try {
      const result = await postLedgerMutation(payload);
      afterSuccess?.();
      state.status = result.verified ? "ok" : "sent";
      state.statusDetail = result.verified ? "구글 시트에 저장됨" : "저장 요청 전송됨";
      state.reviewStoreStatus = result.verified
        ? "식당 리뷰가 저장되었습니다."
        : "저장 요청을 보냈습니다. 새로고침 후 다른 기기에서도 같은 리뷰를 볼 수 있습니다.";
      state.lastSynced = new Date();
      state.reviewsNeedSync = false;
      state.remoteLedgerMissing = false;
      state.canRestoreFromCache = false;
    } catch (error) {
      state.status = "error";
      state.statusDetail = "저장 실패";
      state.reviewStoreStatus = "식당 리뷰 저장 실패";
      state.error = error.message || "저장하지 못했습니다.";
      state.reviewsNeedSync = true;
    } finally {
      state.saving = false;
      render();
    }
  }

  function memberById() {
    return Object.fromEntries(state.members.map((member) => [member.id, member]));
  }

  function computeChanges(txn) {
    if (Array.isArray(txn.memberDeltas) && txn.memberDeltas.length) {
      return memberDeltasFromChanges(txn.memberDeltas);
    }
    switch (txn.type) {
      case "multiTransfer": {
        const changes = (txn.participants || []).map((part) => ({ memberId: part.id, delta: -Number(part.amount || 0) }));
        changes.push({ memberId: txn.toMemberId, delta: changes.reduce((sum, change) => sum - change.delta, 0) });
        return memberDeltasFromChanges(changes);
      }
      case "deposit":
        return [{ memberId: txn.memberId, delta: Number(txn.amount) || 0 }];
      case "withdraw":
        return [{ memberId: txn.memberId, delta: -(Number(txn.amount) || 0) }];
      case "transfer":
        return [
          { memberId: txn.fromMemberId, delta: -(Number(txn.amount) || 0) },
          { memberId: txn.toMemberId, delta: Number(txn.amount) || 0 },
        ];
      case "shared": {
        const ids = txn.memberIds || [];
        const per = ids.length ? (Number(txn.amount) || 0) / ids.length : 0;
        return ids.map((id) => ({ memberId: id, delta: -per }));
      }
      case "delivery": {
        const participants = txn.participants || [];
        const sharedPer = participants.length ? (Number(txn.sharedAmount) || 0) / participants.length : 0;
        const total = Number(txn.amount) || 0;
        const payerId = txn.payerId && txn.payerId !== "lab" ? txn.payerId : "";
        const changes = participants.map((part) => {
          const cost = (Number(part.amount) || 0) + sharedPer;
          return { memberId: part.id, delta: -cost + (part.id === payerId ? total : 0) };
        });
        if (payerId && !participants.some((part) => part.id === payerId)) {
          changes.push({ memberId: payerId, delta: total });
        }
        return changes;
      }
      default:
        return [];
    }
  }

  function getMemberHistory(memberId, transactions, currentBalance) {
    const relevant = [];
    [...transactions]
      .sort((a, b) => txnSortValue(a).localeCompare(txnSortValue(b)))
      .forEach((txn) => {
        const change = computeChanges(txn).find((item) => item.memberId === memberId);
        if (change) {
          relevant.push({ txn, delta: change.delta });
        }
      });

    let balance = currentBalance;
    const result = [];
    for (let index = relevant.length - 1; index >= 0; index -= 1) {
      result.unshift({ ...relevant[index], balanceAfter: balance });
      balance -= relevant[index].delta;
    }
    return result;
  }

  function sortedTransactions(transactions) {
    return [...transactions].sort((a, b) => {
      const comparison = txnSortValue(a).localeCompare(txnSortValue(b));
      return state.historySort === "asc" ? comparison : -comparison;
    });
  }

  function avatar(name, size = 38) {
    const text = String(name || "?");
    const index = text.charCodeAt(0) % avatarPalette.length;
    const [bg, fg] = avatarPalette[index];
    return `<span class="avatar" style="width:${size}px;height:${size}px;background:${bg};color:${fg};font-size:${Math.round(size * 0.38)}px">${escapeHtml(text.slice(0, 1))}</span>`;
  }

  function statusClass() {
    if (state.status === "ok") return "ok";
    if (state.status === "saving") return "saving";
    if (state.status === "error") return "error";
    if (state.status === "cached" || state.status === "sent") return "warn";
    return "";
  }

  function statusText() {
    const suffix = state.lastSynced
      ? ` · ${state.lastSynced.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}`
      : "";
    return `${state.statusDetail}${suffix}`;
  }

  function render() {
    app.innerHTML = `
      <div class="app-shell">
        <header class="topbar">
          <div>
            <h1 class="title">연구실 장부</h1>
            <div class="subline">
              <span class="status-pill ${statusClass()}">${state.status === "saving" ? '<span class="spinner" aria-hidden="true"></span>' : ""}${escapeHtml(statusText())}</span>
              <span>${fmt(THRESHOLD)}원 미만 충전 · 목표 ${fmt(BASELINE)}원</span>
            </div>
          </div>
          <div class="actions">
            ${state.transactions.length ? `<button class="btn" data-action="download-cache" ${state.saving ? "disabled" : ""}>캐시 백업 다운로드</button>` : ""}
            ${state.canRestoreFromCache ? `<button class="btn primary" data-action="restore-cache" ${state.saving ? "disabled" : ""}>캐시 거래내역 복구</button>` : ""}
            <button class="btn" data-action="refresh" ${state.saving ? "disabled" : ""}>새로고침</button>
          </div>
        </header>
        ${state.error ? `<div class="error-box">${escapeHtml(state.error)}</div>` : ""}
        <nav class="tabbar" aria-label="장부 메뉴">
          ${[
            ["home", "잔액현황"],
            ["txn", "거래입력"],
            ["history", "거래내역"],
            ["members", "멤버관리"],
            ["restaurants", "식당 리뷰"],
          ].map(([id, label]) => `<button class="tab ${state.activeTab === id ? "active" : ""}" data-action="tab" data-tab="${id}">${label}</button>`).join("")}
        </nav>
        <main>${renderMain()}</main>
      </div>
      ${renderModal()}
    `;
    if (state.activeTab === "restaurants") {
      window.requestAnimationFrame(initRestaurantMap);
      window.requestAnimationFrame(scheduleRestaurantReviewSync);
    }
  }

  function renderMain() {
    if (state.status === "loading" && state.members.length === 0) {
      return `<div class="boot"><div class="spinner" aria-hidden="true"></div><div>구글 시트에서 데이터를 불러오는 중...</div></div>`;
    }

    if (state.status === "error" && state.members.length === 0) {
      return `
        <div class="empty">
          <div>
            <strong>데이터를 불러오지 못했습니다.</strong>
            <div class="note" style="margin-top:6px">네트워크나 Google Apps Script 접근 상태를 확인한 뒤 새로고침해 주세요.</div>
          </div>
        </div>
      `;
    }

    if (state.activeTab === "txn") return renderTransactionTab();
    if (state.activeTab === "history") return renderHistoryTab();
    if (state.activeTab === "members") return renderMembersTab();
    if (state.activeTab === "restaurants") return renderRestaurantTab();
    return renderHomeTab();
  }

  function renderHomeTab() {
    const total = state.members.reduce((sum, member) => sum + member.balance, 0);
    const below = state.members.filter((member) => member.balance < THRESHOLD);
    const sorted = [...state.members].sort((a, b) => a.balance - b.balance);

    return `
      <section class="grid">
        <div class="grid two">
          <div class="metric">
            <div class="metric-label">전체 잔액</div>
            <div class="metric-value">${fmt(total)}원</div>
          </div>
          <div class="metric">
            <div class="metric-label">충전 필요</div>
            <div class="metric-value" style="color:${below.length ? "var(--bad)" : "var(--good)"}">${below.length}명</div>
          </div>
        </div>

        <div class="metric">
          <div class="metric-label">계좌번호</div>
          <div class="account-number">7942-07-74160</div>
        </div>

        <form class="notice-panel" data-form-root="notice">
          <label class="section-title" for="notice-text">Notice</label>
          <textarea id="notice-text" rows="3" maxlength="2000" data-form="notice" data-field="text" ${state.saving ? "disabled" : ""}>${escapeHtml(form.notice.text)}</textarea>
          <div class="row notice-actions">
            <span class="note" id="notice-status" role="status">${escapeHtml(state.noticeStatus)}</span>
            <button class="btn primary" type="submit" data-action="save-notice" ${state.saving || !form.notice.dirty || !state.backendSupportsMutations ? "disabled" : ""}>공지 저장</button>
          </div>
        </form>

        <div>
          <div class="section-title">개인별 잔액</div>
          <div class="stack">
            ${sorted.map(renderBalanceCard).join("") || `<div class="empty">멤버가 없습니다</div>`}
          </div>
        </div>

        ${below.length ? `
          <div>
            <div class="section-title">충전 필요 목록</div>
            <div class="alert-list">
              ${below.map((member) => `
                <div class="alert-item">
                  <div class="row" style="justify-content:flex-start">${avatar(member.name, 30)}<strong>${escapeHtml(member.name)}</strong></div>
                  <div class="amount neg">+${fmt(BASELINE - member.balance)}원 납부 필요</div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}
        <footer class="note">
          <a href="https://docs.google.com/spreadsheets/d/1OIVAlCIiRUWUTLctATHCVEXXYcyMM7sHriQL8pCv3dg/edit" target="_blank" rel="noopener noreferrer">구글 시트 장부 열기</a>
        </footer>
      </section>
    `;
  }

  function renderBalanceCard(member) {
    const low = member.balance < THRESHOLD;
    const percentage = Math.min(100, Math.max(0, (member.balance / BASELINE) * 100));
    const threshold = Math.min(100, Math.max(0, (THRESHOLD / BASELINE) * 100));
    const diff = member.balance - THRESHOLD;
    return `
      <article class="card member-card ${low ? "low" : ""}">
        ${avatar(member.name)}
        <div>
          <div class="row">
            <div class="name">${escapeHtml(member.name)}</div>
            <div class="amount ${low ? "neg" : ""}">${fmt(member.balance)}원</div>
          </div>
          <div class="gauge ${low ? "low" : ""}">
            <span style="width:${percentage}%"></span>
            <i class="threshold" style="left:${threshold}%"></i>
          </div>
          <div class="note" style="margin-top:5px;color:${low ? "var(--bad)" : "var(--muted)"}">
            ${low ? `충전 필요 · ${fmt(BASELINE - member.balance)}원 납부` : `여유 +${fmt(diff)}원`}
          </div>
        </div>
      </article>
    `;
  }

  function renderTransactionTab() {
    const typeButtons = Object.entries(txLabels).map(([id, label]) => `
      <button class="chip ${state.txType === id ? "active" : ""}" data-action="tx-type" data-type="${id}">${label}</button>
    `).join("");

    return `
      <section class="grid sidebar">
        <div class="metric">
          <div class="metric-label">거래 종류</div>
          <div class="chips" style="margin-top:12px">${typeButtons}</div>
        </div>
        ${renderCurrentTransactionForm()}
      </section>
    `;
  }

  function renderCurrentTransactionForm() {
    if (["shared", "transfer", "delivery"].includes(state.txType)) return renderNewSettlementForm();
    return renderDepositWithdrawForm(state.txType);
  }

  function renderTransactionDateField() {
    return `
      <div class="field">
        <label for="entry-transaction-date">거래 날짜</label>
        <input id="entry-transaction-date" type="date" data-form="entry" data-field="transactionDate" value="${escapeHtml(form.entry.transactionDate || todayInputDate())}">
      </div>
    `;
  }

  function memberChips(options) {
    const { selected = [], action = "select-member", group, disabledId = "" } = options;
    return state.members.map((member) => {
      const active = selected.includes(member.id);
      const disabled = disabledId && disabledId === member.id;
      return `<button class="chip ${active ? "active" : ""}" data-action="${action}" data-group="${group}" data-id="${member.id}" ${disabled ? "disabled" : ""}>${escapeHtml(member.name)}</button>`;
    }).join("");
  }

  function renderDepositWithdrawForm(type) {
    const current = form[type];
    return `
      <form class="form-panel" data-form-root="${type}">
        ${renderTransactionDateField()}
        <div class="field">
          <div class="field-label">대상 멤버</div>
          <div class="chips">${memberChips({ selected: current.memberId ? [current.memberId] : [], group: type })}</div>
        </div>
        <div class="field">
          <label for="${type}-amount">금액</label>
          <div class="input-money">
            <input id="${type}-amount" inputmode="numeric" type="number" min="0" data-form="${type}" data-field="amount" value="${escapeHtml(current.amount)}" placeholder="0">
            <span>원</span>
          </div>
        </div>
        <div class="field">
          <label for="${type}-memo">메모</label>
          <input id="${type}-memo" type="text" data-form="${type}" data-field="memo" value="${escapeHtml(current.memo)}" placeholder="내용을 입력하세요">
        </div>
        ${renderSaveButton()}
      </form>
    `;
  }

  function renderSharedForm() {
    const current = form.shared;
    const ids = current.memberIds.length ? current.memberIds : state.members.map((member) => member.id);
    const amount = parseMoney(current.amount);
    const per = ids.length ? amount / ids.length : 0;
    const allSelected = current.memberIds.length === state.members.length;

    return `
      <form class="form-panel" data-form-root="shared">
        ${renderTransactionDateField()}
        <div class="field">
          <div class="field-label">참여 멤버</div>
          <div class="chips">
            ${memberChips({ selected: current.memberIds, group: "shared" })}
            <button class="chip" data-action="shared-all">${allSelected ? "전체 해제" : "전체"}</button>
          </div>
          <div class="note">아무도 선택하지 않으면 전체 멤버에게 균등 분배됩니다.</div>
        </div>
        <div class="field">
          <label for="shared-amount">금액</label>
          <div class="input-money">
            <input id="shared-amount" inputmode="numeric" type="number" min="0" data-form="shared" data-field="amount" value="${escapeHtml(current.amount)}" placeholder="0">
            <span>원</span>
          </div>
          <div class="note" id="shared-hint">${amount > 0 ? `1인당 ${fmt(per)}원 · ${ids.length}명` : ""}</div>
        </div>
        <div class="field">
          <label for="shared-memo">메모</label>
          <input id="shared-memo" type="text" data-form="shared" data-field="memo" value="${escapeHtml(current.memo)}" placeholder="간식비, 행사비 등">
        </div>
        ${renderSaveButton()}
      </form>
    `;
  }

  function renderTransferForm() {
    const current = form.transfer;
    const amount = parseMoney(current.amount);
    const fromName = state.members.find((member) => member.id === current.fromMemberId)?.name || "";
    const toName = state.members.find((member) => member.id === current.toMemberId)?.name || "";

    return `
      <form class="form-panel" data-form-root="transfer">
        ${renderTransactionDateField()}
        <div class="field">
          <div class="field-label">보내는 사람</div>
          <div class="chips">${memberChips({ selected: current.fromMemberId ? [current.fromMemberId] : [], group: "transfer-from" })}</div>
        </div>
        <div class="field">
          <div class="field-label">받는 사람</div>
          <div class="chips">${memberChips({ selected: current.toMemberId ? [current.toMemberId] : [], group: "transfer-to", disabledId: current.fromMemberId })}</div>
        </div>
        <div class="field">
          <label for="transfer-amount">금액</label>
          <div class="input-money">
            <input id="transfer-amount" inputmode="numeric" type="number" min="0" data-form="transfer" data-field="amount" value="${escapeHtml(current.amount)}" placeholder="0">
            <span>원</span>
          </div>
          <div class="note" id="transfer-hint">${fromName && toName && amount > 0 ? `${escapeHtml(fromName)} → ${escapeHtml(toName)} · ${fmt(amount)}원` : ""}</div>
        </div>
        <div class="field">
          <label for="transfer-memo">메모</label>
          <input id="transfer-memo" type="text" data-form="transfer" data-field="memo" value="${escapeHtml(current.memo)}" placeholder="내용을 입력하세요">
        </div>
        ${renderSaveButton()}
      </form>
    `;
  }

  function renderDeliveryForm() {
    const current = form.delivery;
    const selectedMembers = current.memberIds.map((id) => state.members.find((member) => member.id === id)).filter(Boolean);
    const sharedAmount = parseMoney(current.sharedAmount);
    const preview = deliveryPreview();
    const total = preview.reduce((sum, item) => sum + item.individual, 0) + sharedAmount;

    return `
      <form class="form-panel" data-form-root="delivery">
        ${renderTransactionDateField()}
        <div class="field">
          <div class="field-label">참여 멤버</div>
          <div class="chips">${memberChips({ selected: current.memberIds, group: "delivery" })}</div>
        </div>
        ${selectedMembers.length ? `
          <div class="field">
            <div class="field-label">개인 금액</div>
            <div class="mini-grid">
              ${selectedMembers.map((member) => `
                <div class="member-input-row">
                  ${avatar(member.name, 30)}
                  <strong>${escapeHtml(member.name)}</strong>
                  <div class="input-money">
                    <input type="number" min="0" inputmode="numeric" data-form="delivery" data-field="amounts" data-id="${member.id}" value="${escapeHtml(current.amounts[member.id] || "")}" placeholder="0">
                    <span>원</span>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}
        <div class="field">
          <label for="delivery-shared">공동 금액</label>
          <div class="input-money">
            <input id="delivery-shared" inputmode="numeric" type="number" min="0" data-form="delivery" data-field="sharedAmount" value="${escapeHtml(current.sharedAmount)}" placeholder="0">
            <span>원</span>
          </div>
          <div class="note">${selectedMembers.length && sharedAmount > 0 ? `1인당 +${fmt(sharedAmount / selectedMembers.length)}원` : "배달팁이나 공동메뉴처럼 균등 분배할 금액입니다."}</div>
        </div>
        <div class="field">
          <div class="field-label">결제자</div>
          <div class="chips">
            <button class="chip ${current.payerId === "lab" ? "active" : ""}" data-action="payer" data-id="lab">랩비카드</button>
            ${state.members.map((member) => `<button class="chip ${current.payerId === member.id ? "active" : ""}" type="button" data-action="payer" data-id="${member.id}">${escapeHtml(member.name)}</button>`).join("")}
          </div>
        </div>
        <div class="field">
          <label for="delivery-memo">메모</label>
          <input id="delivery-memo" type="text" data-form="delivery" data-field="memo" value="${escapeHtml(current.memo)}" placeholder="음식점, 택시, 회식 등">
        </div>
        ${selectedMembers.length ? `<div id="delivery-preview">${total > 0 ? renderDeliveryPreview() : ""}</div>` : ""}
        ${renderSaveButton()}
      </form>
    `;
  }

  function renderSaveButton() {
    return `
      <button class="btn primary" type="button" data-action="submit-txn" ${state.saving ? "disabled" : ""}>
        ${state.saving ? '<span class="saving-inline"><span class="spinner" aria-hidden="true"></span>저장 중...</span>' : "저장"}
      </button>
    `;
  }

  function deliveryPreview() {
    const current = form.delivery;
    const participants = current.memberIds.map((id) => ({
      id,
      individual: parseMoney(current.amounts[id]),
    }));
    const sharedAmount = parseMoney(current.sharedAmount);
    const sharedPer = participants.length ? sharedAmount / participants.length : 0;
    const total = participants.reduce((sum, item) => sum + item.individual, 0) + sharedAmount;

    const preview = participants.map((item) => {
      const cost = item.individual + sharedPer;
      const isPayer = current.payerId === item.id;
      return { ...item, cost, delta: -cost + (isPayer ? total : 0), isPayer };
    });
    if (current.payerId !== "lab" && state.members.some((member) => member.id === current.payerId)
      && !participants.some((item) => item.id === current.payerId)) {
      preview.push({ id: current.payerId, individual: 0, cost: 0, delta: total, isPayer: true });
    }
    return preview;
  }

  function renderDeliveryPreview() {
    const byId = memberById();
    const preview = deliveryPreview();
    const sharedAmount = parseMoney(form.delivery.sharedAmount);
    const total = preview.reduce((sum, item) => sum + item.individual, 0) + sharedAmount;

    return `
      <div class="preview">
        <div class="section-title" style="margin:0">정산 미리보기</div>
        ${preview.map((item) => {
          const member = byId[item.id];
          return `
            <div class="row">
              <div class="row" style="justify-content:flex-start">
                ${avatar(member?.name || "?", 26)}
                <strong>${escapeHtml(member?.name || "?")}</strong>
                ${item.isPayer && form.delivery.payerId !== "lab" ? `<span class="status-pill" style="min-height:22px">결제자</span>` : ""}
              </div>
              <div class="amount ${item.delta >= 0 ? "pos" : "neg"}">${item.delta >= 0 ? "+" : ""}${fmt(item.delta)}원</div>
            </div>
          `;
        }).join("")}
        <div class="row" style="border-top:1px solid var(--line);padding-top:8px">
          <span class="note">합계</span>
          <strong>${fmt(total)}원</strong>
        </div>
      </div>
    `;
  }

  function restaurantById() {
    return Object.fromEntries(state.restaurants.map((restaurant) => [restaurant.id, restaurant]));
  }

  function reviewsForRestaurant(restaurantId) {
    return state.reviews
      .filter((review) => review.restaurantId === restaurantId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  function averageRating(restaurantId) {
    const reviews = reviewsForRestaurant(restaurantId);
    if (!reviews.length) return 0;
    return reviews.reduce((sum, review) => sum + Number(review.rating || 0), 0) / reviews.length;
  }

  function starText(rating) {
    const rounded = Math.round(Number(rating) || 0);
    return "★".repeat(rounded) + "☆".repeat(Math.max(0, 5 - rounded));
  }

  function selectedRestaurant() {
    return state.restaurants.find((restaurant) => restaurant.id === state.selectedRestaurantId)
      || state.restaurantSearchResults.find((restaurant) => restaurant.id === state.selectedRestaurantId)
      || null;
  }

  function renderRestaurantTab() {
    const selected = selectedRestaurant();
    const reviewedRestaurants = state.restaurants.filter((restaurant) => reviewsForRestaurant(restaurant.id).length);
    const sortedRestaurants = [...reviewedRestaurants].sort((a, b) => {
      const avgDiff = averageRating(b.id) - averageRating(a.id);
      if (avgDiff) return avgDiff;
      return reviewsForRestaurant(b.id).length - reviewsForRestaurant(a.id).length;
    });
    const totalReviews = state.reviews.length;
    const overallAverage = totalReviews
      ? state.reviews.reduce((sum, review) => sum + Number(review.rating || 0), 0) / totalReviews
      : 0;

    return `
      <section class="grid">
        <div class="grid two">
          <div class="metric">
            <div class="metric-label">등록 식당</div>
            <div class="metric-value">${reviewedRestaurants.length}곳</div>
          </div>
          <div class="metric">
            <div class="metric-label">리뷰 평균</div>
            <div class="metric-value">${totalReviews ? overallAverage.toFixed(1) : "-"}점</div>
          </div>
        </div>

        <div class="restaurant-layout">
          <div class="card restaurant-map-card">
            <div id="restaurant-map" class="restaurant-map" aria-label="식당 지도"></div>
            ${state.restaurantMapError ? `<div class="error-box">${escapeHtml(state.restaurantMapError)}</div>` : ""}
            <div class="note">Kakao 지도에서 식당을 검색하고 마커로 확인할 수 있습니다.</div>
          </div>

          <form class="form-panel" data-form-root="restaurant">
            <div class="field">
              <label for="restaurant-query">식당 검색</label>
              <div class="search-row">
                <input id="restaurant-query" type="search" data-form="restaurant" data-field="query" value="${escapeHtml(form.restaurant.query)}" placeholder="식당 이름 또는 장소">
                <button class="btn" type="button" data-action="restaurant-search" ${state.saving ? "disabled" : ""}>검색</button>
              </div>
            </div>

            ${state.restaurantSearchResults.length ? `
              <div class="field">
                <div class="field-label">검색 결과</div>
                <div class="restaurant-results">
                  ${state.restaurantSearchResults.map((place) => `
                    <button class="restaurant-result" type="button" data-action="select-restaurant-result" data-place-id="${escapeHtml(place.providerPlaceId)}">
                      <strong>${escapeHtml(place.name)}</strong>
                      <span>${escapeHtml(place.address || "주소 정보 없음")}</span>
                    </button>
                  `).join("")}
                </div>
              </div>
            ` : ""}

            <div class="field">
              <div class="field-label">선택한 식당</div>
              ${selected ? `
                <div class="selected-restaurant">
                  <strong>${escapeHtml(selected.name)}</strong>
                  <span>${escapeHtml(selected.address || "주소 정보 없음")}</span>
                  ${selected.placeUrl ? `<a href="${escapeHtml(selected.placeUrl)}" target="_blank" rel="noreferrer">카카오맵에서 보기</a>` : ""}
                </div>
              ` : `<div class="note">검색 결과나 아래 목록에서 식당을 선택해 주세요.</div>`}
            </div>

            <div class="field">
              <label for="review-member">작성자</label>
              <select id="review-member" data-form="restaurant" data-field="memberId">
                <option value="">멤버 선택</option>
                ${state.members.map((member) => `<option value="${member.id}" ${form.restaurant.memberId === member.id ? "selected" : ""}>${escapeHtml(member.name)}</option>`).join("")}
              </select>
            </div>

            <div class="field">
              <label for="review-rating">별점</label>
              <select id="review-rating" data-form="restaurant" data-field="rating">
                ${[5, 4, 3, 2, 1].map((rating) => `<option value="${rating}" ${String(form.restaurant.rating) === String(rating) ? "selected" : ""}>${rating}점 ${starText(rating)}</option>`).join("")}
              </select>
            </div>

            <div class="field">
              <label for="review-comment">평가</label>
              <textarea id="review-comment" data-form="restaurant" data-field="comment" rows="4" placeholder="메뉴, 분위기, 재방문 의사 등을 남겨주세요.">${escapeHtml(form.restaurant.comment)}</textarea>
            </div>

            ${state.reviewStoreStatus ? `<div class="note">${escapeHtml(state.reviewStoreStatus)}</div>` : ""}

            <button class="btn primary" type="button" data-action="submit-review" ${state.saving ? "disabled" : ""}>
              ${state.saving ? '<span class="saving-inline"><span class="spinner" aria-hidden="true"></span>저장 중...</span>' : "리뷰 저장"}
            </button>
          </form>
        </div>

        <div>
          <div class="section-title">식당 목록</div>
          <div class="restaurant-list">
            ${sortedRestaurants.length ? sortedRestaurants.map(renderRestaurantCard).join("") : `<div class="empty">등록된 식당 리뷰가 없습니다</div>`}
          </div>
        </div>
      </section>
    `;
  }

  function renderRestaurantCard(restaurant) {
    const reviews = reviewsForRestaurant(restaurant.id);
    const avg = averageRating(restaurant.id);
    const byId = memberById();
    const selected = state.selectedRestaurantId === restaurant.id;

    return `
      <article class="card restaurant-card ${selected ? "selected" : ""}">
        <div class="restaurant-card-head">
          <div>
            <div class="row wrap" style="justify-content:flex-start">
              <strong class="restaurant-name">${escapeHtml(restaurant.name)}</strong>
              <span class="rating-badge">${reviews.length ? `${avg.toFixed(1)} ${starText(avg)}` : "리뷰 없음"}</span>
            </div>
            <div class="note">${escapeHtml(restaurant.address || "주소 정보 없음")}</div>
          </div>
          <div class="actions">
            <button class="btn" type="button" data-action="select-restaurant" data-id="${restaurant.id}">선택</button>
            ${restaurant.placeUrl ? `<a class="btn" href="${escapeHtml(restaurant.placeUrl)}" target="_blank" rel="noreferrer">지도</a>` : ""}
          </div>
        </div>
        <div class="review-stack">
          ${reviews.length ? reviews.map((review) => `
            <div class="review-item">
              <div>
                <div class="row wrap" style="justify-content:flex-start">
                  <strong>${escapeHtml(byId[review.memberId]?.name || "익명")}</strong>
                  <span class="stars">${starText(review.rating)}</span>
                  <span class="note">${new Date(review.createdAt).toLocaleDateString("ko-KR", { month: "short", day: "numeric" })}</span>
                </div>
                ${review.comment ? `<div class="review-comment">${escapeHtml(review.comment)}</div>` : ""}
              </div>
              <button class="btn danger" type="button" data-action="delete-review" data-id="${review.id}" ${state.saving ? "disabled" : ""}>삭제</button>
            </div>
          `).join("") : `<div class="note">아직 리뷰가 없습니다.</div>`}
        </div>
      </article>
    `;
  }

  function loadKakaoMaps() {
    if (window.kakao?.maps?.services) return Promise.resolve();
    if (kakaoLoader) return kakaoLoader;

    kakaoLoader = new Promise((resolve, reject) => {
      const existing = document.querySelector("script[data-kakao-map]");
      if (existing) {
        existing.addEventListener("load", () => window.kakao.maps.load(resolve), { once: true });
        existing.addEventListener("error", reject, { once: true });
        return;
      }

      const script = document.createElement("script");
      script.dataset.kakaoMap = "true";
      script.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${KAKAO_JS_KEY}&autoload=false&libraries=services`;
      script.async = true;
      script.onload = () => window.kakao.maps.load(resolve);
      script.onerror = () => reject(new Error("Kakao 지도 SDK를 불러오지 못했습니다."));
      document.head.appendChild(script);
    });

    return kakaoLoader;
  }

  async function initRestaurantMap() {
    if (state.activeTab !== "restaurants") return;
    const target = document.getElementById("restaurant-map");
    if (!target) return;

    try {
      await loadKakaoMaps();
      if (!restaurantMap || restaurantMap.__target !== target) {
        const center = new kakao.maps.LatLng(36.3504, 127.3845);
        restaurantMap = new kakao.maps.Map(target, { center, level: 5 });
        restaurantMap.__target = target;
        restaurantInfoWindow = new kakao.maps.InfoWindow({ zIndex: 10 });
      }
      state.restaurantMapError = "";
      renderRestaurantMarkers();
    } catch (error) {
      state.restaurantMapError = error.message || "지도를 불러오지 못했습니다.";
      const message = String(state.restaurantMapError);
      if (message.includes("등록") || message.includes("domain") || message.includes("도메인")) {
        state.restaurantMapError += " Kakao Developers의 JavaScript SDK 도메인에는 https://kawasironitori.github.io 도 함께 등록되어 있어야 합니다.";
      }
      target.classList.add("map-error");
      target.textContent = state.restaurantMapError;
      const box = target.parentElement?.querySelector(".error-box");
      if (box) box.textContent = state.restaurantMapError;
    }
  }

  function renderRestaurantMarkers() {
    if (!restaurantMap || !window.kakao?.maps) return;
    restaurantMarkers.forEach((marker) => marker.setMap(null));
    restaurantMarkers = [];

    const bounds = new kakao.maps.LatLngBounds();
    const restaurants = state.restaurants.filter((restaurant) => restaurant.lat && restaurant.lng);

    restaurants.forEach((restaurant) => {
      const position = new kakao.maps.LatLng(restaurant.lat, restaurant.lng);
      const marker = new kakao.maps.Marker({ map: restaurantMap, position, title: restaurant.name });
      kakao.maps.event.addListener(marker, "click", () => {
        state.selectedRestaurantId = restaurant.id;
        restaurantInfoWindow.setContent(`<div style="padding:8px 10px;font-size:13px;font-weight:700">${escapeHtml(restaurant.name)}</div>`);
        restaurantInfoWindow.open(restaurantMap, marker);
        render();
      });
      restaurantMarkers.push(marker);
      bounds.extend(position);
    });

    if (restaurants.length > 1) {
      restaurantMap.setBounds(bounds);
    } else if (restaurants.length === 1) {
      restaurantMap.setCenter(new kakao.maps.LatLng(restaurants[0].lat, restaurants[0].lng));
      restaurantMap.setLevel(4);
    }
  }

  async function searchRestaurants() {
    syncInputs();
    const query = form.restaurant.query.trim();
    if (!query) return setStatusError("검색할 식당 이름을 입력해 주세요.");

    state.reviewStoreStatus = "식당 검색 중";
    state.restaurantMapError = "";
    render();

    try {
      await loadKakaoMaps();
      const places = new kakao.maps.services.Places();
      const results = await new Promise((resolve, reject) => {
        places.keywordSearch(query, (data, status) => {
          if (status === kakao.maps.services.Status.OK) return resolve(data);
          if (status === kakao.maps.services.Status.ZERO_RESULT) return resolve([]);
          reject(new Error("식당 검색에 실패했습니다."));
        }, { category_group_code: "FD6" });
      });

      state.restaurantSearchResults = results.slice(0, 8).map((place) => ({
        id: `kakao-${place.id}`,
        provider: "kakao",
        providerPlaceId: String(place.id),
        name: place.place_name,
        address: place.road_address_name || place.address_name || "",
        lat: Number(place.y) || 0,
        lng: Number(place.x) || 0,
        phone: place.phone || "",
        category: place.category_name || "",
        placeUrl: place.place_url || "",
        createdAt: new Date().toISOString(),
      }));
      state.reviewStoreStatus = state.restaurantSearchResults.length ? "" : "검색 결과가 없습니다.";
    } catch (error) {
      state.restaurantSearchResults = [];
      state.reviewStoreStatus = "";
      state.restaurantMapError = error.message || "식당 검색에 실패했습니다.";
    }

    render();
  }

  function selectRestaurantCandidate(providerPlaceId) {
    syncInputs();
    const candidate = state.restaurantSearchResults.find((place) => place.providerPlaceId === providerPlaceId);
    if (!candidate) return;

    const existing = state.restaurants.find((restaurant) => restaurant.provider === "kakao" && restaurant.providerPlaceId === providerPlaceId);
    if (existing) {
      state.selectedRestaurantId = existing.id;
    } else {
      state.selectedRestaurantId = candidate.id;
    }
    state.reviewStoreStatus = "식당을 선택했습니다. 리뷰를 남기면 저장됩니다.";
    render();
  }

  async function submitReview() {
    syncInputs();
    const restaurant = selectedRestaurant();
    if (!restaurant) return setStatusError("리뷰를 남길 식당을 먼저 선택해 주세요.");
    if (!form.restaurant.memberId) return setStatusError("작성자 멤버를 선택해 주세요.");
    const rating = Math.max(1, Math.min(5, Number(form.restaurant.rating) || 5));
    const comment = form.restaurant.comment.trim();

    const restaurants = state.restaurants.some((item) => item.id === restaurant.id)
      ? state.restaurants
      : [restaurant, ...state.restaurants];
    const review = {
      id: uid(),
      restaurantId: restaurant.id,
      memberId: form.restaurant.memberId,
      rating,
      comment,
      createdAt: new Date().toISOString(),
    };

    const reviewTxn = encodeRestaurantReviewTxn(restaurant, review);
    await applyRestaurantMutation(restaurants, [review, ...state.reviews], {
      action: "appendTransaction",
      transaction: transactionPayload(reviewTxn),
      memberDeltas: [],
    }, () => {
      form.restaurant.comment = "";
      form.restaurant.rating = "5";
    });
  }

  async function deleteReview(reviewId) {
    const review = state.reviews.find((item) => item.id === reviewId);
    if (!review) return;
    if (!window.confirm("이 식당 리뷰를 삭제할까요?")) return;
    await applyRestaurantMutation(state.restaurants, state.reviews.filter((item) => item.id !== reviewId), {
      action: "deleteTransaction",
      transactionId: `review-${review.id}`,
      memberDeltas: [],
    });
  }

  function renderHistoryTab() {
    const filters = [
      ["all", "전체"],
      ["deposit", "입금"],
      ["withdraw", "출금"],
      ["personalSettlement", "개인 간 정산"],
      ["groupSettlement", "전체 공동 지출"],
      ["labSettlement", "랩비 카드 정산"],
    ];
    const query = state.historySearch.trim().toLocaleLowerCase();
    const filtered = state.transactions.filter((txn) => (state.historyFilter === "all" || (settlementKind(txn) || txn.type) === state.historyFilter)
      && (!query || [txn.memo, txn.transactionDate, settlementLabels[settlementKind(txn)], ...(txn.tags?.length ? txn.tags : ["미지정"]), ...computeChanges(txn).map((change) => memberById()[change.memberId]?.name || "")].join(" ").toLocaleLowerCase().includes(query)));
    const transactions = sortedTransactions(filtered);
    const search = `<div class="field"><label for="history-search">거래 검색</label><input id="history-search" type="search" value="${escapeHtml(state.historySearch)}" placeholder="태그, 메모, 이름, 날짜"></div>`;

    return `
      <section class="grid">
        <div class="chips">
          ${filters.map(([id, label]) => `<button class="chip ${state.historyFilter === id ? "active" : ""}" data-action="history-filter" data-filter="${id}">${label}</button>`).join("")}
          <button class="chip ${state.historySort === "desc" ? "active" : ""}" data-action="history-sort" data-sort="desc">최신순</button>
          <button class="chip ${state.historySort === "asc" ? "active" : ""}" data-action="history-sort" data-sort="asc">오래된순</button>
        </div>
        <div class="stack">
          ${search}
          ${transactions.length ? transactions.map(renderHistoryItem).join("") : `<div class="empty">거래 내역이 없습니다</div>`}
        </div>
      </section>
    `;
  }

  function txnInfo(txn) {
    const byId = memberById();
    if (settlementKind(txn)) {
      const names = computeChanges(txn).map((change) => byId[change.memberId]?.name).filter(Boolean).join(", ");
      const badge = {
        labSettlement: { glyph: "랩비", bg: "#dbeafe", badgeColor: "#1d4ed8" },
        personalSettlement: { glyph: "개인", bg: "#fce7f3", badgeColor: "#be185d" },
      }[settlementKind(txn)] || { glyph: "정산", bg: "var(--good-soft)", badgeColor: "var(--muted)" };
      return { ...badge, label: `${settlementLabels[settlementKind(txn)]} · ${names}`, color: "var(--muted)", amount: `${fmt(txn.amount)}원` };
    }
    if (txn.type === "deposit") {
      return { label: `${byId[txn.memberId]?.name || "?"} 입금`, glyph: "+", bg: "var(--good-soft)", color: "var(--good)", amount: `+${fmt(txn.amount)}원` };
    }
    if (txn.type === "withdraw") {
      return { label: `${byId[txn.memberId]?.name || "?"} 출금`, glyph: "-", bg: "var(--bad-soft)", color: "var(--bad)", amount: `-${fmt(txn.amount)}원` };
    }
    if (txn.type === "transfer") {
      return { label: `${byId[txn.fromMemberId]?.name || "?"} → ${byId[txn.toMemberId]?.name || "?"}`, glyph: "↔", bg: "var(--violet-soft)", color: "var(--violet)", amount: `${fmt(txn.amount)}원` };
    }
    if (txn.type === "shared") {
      const names = (txn.memberIds || []).map((id) => byId[id]?.name).filter(Boolean).join(", ");
      return { label: `공동지출 · ${names}`, glyph: "÷", bg: "var(--blue-soft)", color: "var(--bad)", amount: `-${fmt(txn.amount)}원` };
    }
    if (txn.type === "delivery") {
      const names = (txn.participants || []).map((part) => byId[part.id]?.name).filter(Boolean).join(", ");
      return { label: `배달정산 · ${names}`, glyph: "배", bg: "var(--warn-soft)", color: "var(--warn)", amount: `${fmt(txn.amount)}원` };
    }
    return { label: "기타", glyph: "·", bg: "#f4f4f5", color: "var(--muted)", amount: `${fmt(txn.amount)}원` };
  }

  function renderHistoryItem(txn) {
    const info = txnInfo(txn);
    const date = displayTxnDate(txn);
    const expanded = state.expandedTxnId === txn.id;
    return `
      <article class="card history-item">
        <div class="history-head">
          <div class="type-badge" style="background:${info.bg};color:${info.badgeColor || info.color}">${escapeHtml(info.glyph)}</div>
          <div>
            <div class="history-title">${escapeHtml(txn.memo || info.label)}</div>
            <div class="history-meta">${escapeHtml(txn.memo ? `${info.label} · ${date}` : date)}</div>
            ${settlementKind(txn) ? `<div class="transaction-tags">${(txn.tags?.length ? txn.tags : ["미지정"]).map((tag) => `<span>#${escapeHtml(tag)}</span>`).join(" ")}</div>` : ""}
          </div>
          <div class="amount" style="color:${info.color}">${escapeHtml(info.amount)}</div>
          <div class="row" style="justify-content:flex-end">
            ${["delivery", "multiTransfer"].includes(txn.type) ? `<button class="btn" data-action="expand-txn" data-id="${txn.id}">${expanded ? "접기" : "자세히"}</button>` : ""}
            <button class="btn" data-action="edit-txn" data-id="${txn.id}" ${state.saving ? "disabled" : ""}>수정</button>
            <button class="btn danger" data-action="delete-txn" data-id="${txn.id}" ${state.saving ? "disabled" : ""}>삭제</button>
          </div>
        </div>
        ${expanded ? renderDeliveryDetail(txn) : ""}
      </article>
    `;
  }

  function renderDeliveryDetail(txn) {
    const byId = memberById();
    if (txn.type === "multiTransfer") {
      return `<div class="detail">${(txn.participants || []).map((part) => `<div class="detail-row">${avatar(byId[part.id]?.name || "?", 28)}<strong>${escapeHtml(byId[part.id]?.name || "?")} → ${escapeHtml(byId[txn.toMemberId]?.name || "?")}</strong><span class="amount">${fmt(part.amount)}원</span></div>`).join("")}</div>`;
    }
    const participants = txn.participants || [];
    const sharedPer = participants.length ? (Number(txn.sharedAmount) || 0) / participants.length : 0;
    const payerName = txn.payerId && txn.payerId !== "lab" ? byId[txn.payerId]?.name || "?" : "랩비카드";

    return `
      <div class="detail">
        ${participants.map((part) => {
          const member = byId[part.id];
          const individual = Number(part.amount) || 0;
          const total = individual + sharedPer;
          return `
            <div class="detail-row">
              ${avatar(member?.name || "?", 28)}
              <strong>${escapeHtml(member?.name || "?")}${part.id === txn.payerId ? " · 결제자" : ""}</strong>
              <div class="amount">${fmt(total)}원</div>
            </div>
          `;
        }).join("") || `<div class="note">참여자 정보가 없습니다.</div>`}
        <div class="row" style="border-top:1px solid var(--line);padding-top:10px;margin-top:8px">
          <span class="note">결제: ${escapeHtml(payerName)} · 공동금액 ${fmt(txn.sharedAmount || 0)}원</span>
          <strong>${fmt(txn.amount)}원</strong>
        </div>
      </div>
    `;
  }

  function renderMembersTab() {
    return `
      <section class="grid sidebar">
        <form class="form-panel" data-form-root="member">
          <div class="field">
            <label for="member-name">이름</label>
            <input id="member-name" type="text" data-form="member" data-field="name" value="${escapeHtml(form.member.name)}" placeholder="새 멤버 이름">
          </div>
          <div class="field">
            <label for="member-balance">초기 잔액</label>
            <div class="input-money">
              <input id="member-balance" type="number" inputmode="numeric" data-form="member" data-field="balance" value="${escapeHtml(form.member.balance)}">
              <span>원</span>
            </div>
          </div>
          <button class="btn primary" type="button" data-action="add-member" ${state.saving ? "disabled" : ""}>멤버 추가</button>
        </form>
        <div>
          <div class="section-title">멤버 목록 (${state.members.length}명)</div>
          <div class="stack">
            ${state.members.map(renderMemberManagerCard).join("") || `<div class="empty">멤버가 없습니다</div>`}
          </div>
        </div>
      </section>
    `;
  }

  function renderMemberManagerCard(member) {
    const expanded = state.expandedMemberId === member.id;
    const editing = form.editMemberId === member.id;
    const low = member.balance < THRESHOLD;
    return `
      <article class="card">
        <div class="member-card ${low ? "low" : ""}" style="grid-template-columns:auto minmax(0,1fr) auto">
          ${avatar(member.name)}
          <div>
            <div class="row wrap">
              <strong>${escapeHtml(member.name)}</strong>
              ${low ? `<span class="status-pill error" style="min-height:22px">충전 필요</span>` : ""}
            </div>
            ${editing ? `
              <div class="row" style="justify-content:flex-start;margin-top:8px">
                <input type="number" data-form="edit" data-field="balance" value="${escapeHtml(form.editBalance)}" style="max-width:150px">
                <button class="btn" data-action="save-member-edit" data-id="${member.id}">저장</button>
                <button class="btn ghost" data-action="cancel-member-edit">취소</button>
              </div>
            ` : `<div class="note" style="margin-top:4px">${fmt(member.balance)}원</div>`}
          </div>
          <div class="actions">
            <button class="btn" data-action="expand-member" data-id="${member.id}">${expanded ? "접기" : "이력"}</button>
            <button class="btn" data-action="edit-member" data-id="${member.id}">수정</button>
            <button class="btn danger" data-action="delete-member" data-id="${member.id}" ${state.saving ? "disabled" : ""}>삭제</button>
          </div>
        </div>
        ${expanded ? renderMemberHistory(member) : ""}
      </article>
    `;
  }

  function renderMemberHistory(member) {
    const history = getMemberHistory(member.id, state.transactions, member.balance).reverse();
    return `
      <div class="detail" style="margin:0 14px 14px">
        ${history.length ? history.map(({ txn, delta, balanceAfter }) => {
          const date = displayTxnDate(txn);
          return `
            <div class="row" style="padding:7px 0;border-bottom:1px solid var(--line)">
              <div style="min-width:0">
                <strong style="font-size:13px">${escapeHtml(txn.memo || txLabels[txn.type] || "거래")}</strong>
                <div class="note">${escapeHtml(date)} · 잔액 ${fmt(balanceAfter)}원</div>
              </div>
              <div class="amount ${delta >= 0 ? "pos" : "neg"}">${delta >= 0 ? "+" : ""}${fmt(delta)}원</div>
            </div>
          `;
        }).join("") : `<div class="note">거래 이력이 없습니다.</div>`}
      </div>
    `;
  }

  function resetEditTxnForm() {
    form.editTxn = {
      id: "",
      type: "",
      date: "",
      transactionDate: "",
      memberId: "",
      amount: "",
      memo: "",
      fromMemberId: "",
      toMemberId: "",
      memberIds: [],
      amounts: {},
      sharedAmount: "",
      payerId: "lab",
    };
  }

  function setEditTxnForm(txn) {
    const personal = ["transfer", "multiTransfer"].includes(txn.type);
    const participants = txn.type === "shared"
      ? (txn.memberIds || []).map((id) => ({ id, amount: Number(txn.amount) / txn.memberIds.length }))
      : txn.type === "transfer" ? [{ id: txn.fromMemberId, amount: txn.amount }] : txn.participants || [];
    form.editTxn = {
      id: txn.id, type: txn.type, date: txn.date,
      transactionDate: txn.transactionDate || dateOnly(txn.date || txn.createdAt),
      memberId: txn.memberId || "", amount: String(Number(txn.amount) || 0),
      memo: txn.memo || "", fromMemberId: txn.fromMemberId || "", toMemberId: txn.toMemberId || "",
      memberIds: participants.map((part) => part.id),
      amounts: Object.fromEntries(participants.map((part) => [part.id, String(Number(part.amount) || 0)])),
      sharedAmount: String(Number(txn.sharedAmount) || 0),
      payerId: txn.payerId || "lab", mode: personal ? "personal" : "allocation",
      settlementKind: settlementKind(txn),
      tagMeal: (txn.tags || []).includes("식사"), tagTaxi: (txn.tags || []).includes("택시"),
      customTags: (txn.tags || []).filter((tag) => !["식사", "택시"].includes(tag)).join(", "),
    };
    form.editTxn.financialFingerprint = financialFingerprint(form.editTxn);
  }

  function editMemberChips({ selected = [], group, disabledId = "" }) {
    return state.members.map((member) => {
      const active = selected.includes(member.id);
      const disabled = disabledId && disabledId === member.id;
      return `<button class="chip ${active ? "active" : ""}" type="button" data-action="edit-txn-member" data-group="${group}" data-id="${member.id}" ${disabled ? "disabled" : ""}>${escapeHtml(member.name)}</button>`;
    }).join("");
  }

  function renderEditTransactionFields() {
    const current = form.editTxn;
    if (!["deposit", "withdraw"].includes(current.type)) return settlementFields(current, "editTxn");
    if (current.type === "deposit" || current.type === "withdraw") {
      return `
        <div class="field">
          <div class="field-label">대상 멤버</div>
          <div class="chips">${editMemberChips({ selected: current.memberId ? [current.memberId] : [], group: "member" })}</div>
        </div>
        <div class="field">
          <label for="edit-txn-amount">금액</label>
          <div class="input-money">
            <input id="edit-txn-amount" type="number" min="0" inputmode="numeric" data-form="editTxn" data-field="amount" value="${escapeHtml(current.amount)}">
            <span>원</span>
          </div>
        </div>
      `;
    }

    if (current.type === "transfer") {
      return `
        <div class="field">
          <div class="field-label">보내는 사람</div>
          <div class="chips">${editMemberChips({ selected: current.fromMemberId ? [current.fromMemberId] : [], group: "transfer-from" })}</div>
        </div>
        <div class="field">
          <div class="field-label">받는 사람</div>
          <div class="chips">${editMemberChips({ selected: current.toMemberId ? [current.toMemberId] : [], group: "transfer-to", disabledId: current.fromMemberId })}</div>
        </div>
        <div class="field">
          <label for="edit-txn-amount">금액</label>
          <div class="input-money">
            <input id="edit-txn-amount" type="number" min="0" inputmode="numeric" data-form="editTxn" data-field="amount" value="${escapeHtml(current.amount)}">
            <span>원</span>
          </div>
        </div>
      `;
    }

    if (current.type === "shared") {
      return `
        <div class="field">
          <div class="field-label">참여 멤버</div>
          <div class="chips">${editMemberChips({ selected: current.memberIds, group: "shared" })}</div>
        </div>
        <div class="field">
          <label for="edit-txn-amount">금액</label>
          <div class="input-money">
            <input id="edit-txn-amount" type="number" min="0" inputmode="numeric" data-form="editTxn" data-field="amount" value="${escapeHtml(current.amount)}">
            <span>원</span>
          </div>
          <div class="note">선택된 멤버 ${current.memberIds.length || state.members.length}명에게 나누어 반영됩니다.</div>
        </div>
      `;
    }

    if (current.type === "delivery") {
      const selectedMembers = current.memberIds.map((id) => state.members.find((member) => member.id === id)).filter(Boolean);
      const sharedAmount = parseMoney(current.sharedAmount);
      const itemTotal = selectedMembers.reduce((sum, member) => sum + parseMoney(current.amounts[member.id]), 0);
      return `
        <div class="field">
          <div class="field-label">참여 멤버</div>
          <div class="chips">${editMemberChips({ selected: current.memberIds, group: "delivery" })}</div>
        </div>
        ${selectedMembers.length ? `
          <div class="field">
            <div class="field-label">개인 금액</div>
            <div class="mini-grid">
              ${selectedMembers.map((member) => `
                <div class="member-input-row">
                  ${avatar(member.name, 30)}
                  <strong>${escapeHtml(member.name)}</strong>
                  <div class="input-money">
                    <input type="number" min="0" inputmode="numeric" data-form="editTxn" data-field="amounts" data-id="${member.id}" value="${escapeHtml(current.amounts[member.id] || "")}" placeholder="0">
                    <span>원</span>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}
        <div class="field">
          <label for="edit-txn-shared">공동 금액</label>
          <div class="input-money">
            <input id="edit-txn-shared" type="number" min="0" inputmode="numeric" data-form="editTxn" data-field="sharedAmount" value="${escapeHtml(current.sharedAmount)}">
            <span>원</span>
          </div>
          <div class="note">합계 ${fmt(itemTotal + sharedAmount)}원</div>
        </div>
        <div class="field">
          <div class="field-label">결제자</div>
          <div class="chips">
            <button class="chip ${current.payerId === "lab" ? "active" : ""}" type="button" data-action="edit-txn-payer" data-id="lab">랩비카드</button>
            ${state.members.map((member) => `<button class="chip ${current.payerId === member.id ? "active" : ""}" type="button" data-action="edit-txn-payer" data-id="${member.id}">${escapeHtml(member.name)}</button>`).join("")}
          </div>
        </div>
      `;
    }

    return `<div class="note">수정할 수 없는 거래 형식입니다.</div>`;
  }

  function renderEditTransactionModal(txn) {
    if (!txn) return "";
    const typeLabel = settlementLabels[form.editTxn.settlementKind] || txLabels[form.editTxn.type] || "거래";
    return `
      <div class="modal-backdrop" role="presentation">
        <div class="modal edit-modal" role="dialog" aria-modal="true">
          <h2>${escapeHtml(typeLabel)} 수정</h2>
          <form class="edit-transaction-form" data-form-root="edit-txn">
            ${renderEditTransactionFields()}
            <div class="field">
              <label for="edit-txn-date">거래 날짜</label>
              <input id="edit-txn-date" type="date" data-form="editTxn" data-field="transactionDate" value="${escapeHtml(form.editTxn.transactionDate || todayInputDate())}">
            </div>
            <div class="field">
              <label for="edit-txn-memo">메모</label>
              <input id="edit-txn-memo" type="text" data-form="editTxn" data-field="memo" value="${escapeHtml(form.editTxn.memo)}" placeholder="내용을 입력하세요">
            </div>
            <div class="modal-actions">
              <button class="btn" type="button" data-action="modal-cancel">취소</button>
              <button class="btn primary" type="button" data-action="save-txn-edit" ${state.saving ? "disabled" : ""}>
                ${state.saving ? '<span class="saving-inline"><span class="spinner" aria-hidden="true"></span>저장 중...</span>' : "저장"}
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderModal() {
    if (!state.modal) return "";
    const { type, id } = state.modal;
    if (type === "editTxn") {
      return renderEditTransactionModal(state.transactions.find((txn) => txn.id === id));
    }
    const isTxn = type === "deleteTxn";
    const target = isTxn ? state.transactions.find((txn) => txn.id === id) : state.members.find((member) => member.id === id);
    const message = isTxn
      ? `${txnInfo(target || {}).label}${target?.memo ? ` · ${target.memo}` : ""}`
      : `${target?.name || "선택한 멤버"} 멤버`;

    return `
      <div class="modal-backdrop" role="presentation">
        <div class="modal" role="dialog" aria-modal="true">
          <h2>정말 삭제할까요?</h2>
          <p>${escapeHtml(message)}를 삭제합니다. ${isTxn ? "잔액은 삭제한 거래만큼 되돌립니다." : "기존 거래 내역의 이름 표시에 영향을 줄 수 있습니다."}</p>
          <div class="modal-actions">
            <button class="btn" data-action="modal-cancel">취소</button>
            <button class="btn danger" data-action="modal-confirm" ${state.saving ? "disabled" : ""}>삭제</button>
          </div>
        </div>
      </div>
    `;
  }

  function syncInputs() {
    app.querySelectorAll("[data-form][data-field]").forEach((input) => {
      const formName = input.dataset.form;
      const field = input.dataset.field;
      if (field === "amounts" && form[formName]?.amounts) {
        form[formName].amounts[input.dataset.id] = input.value;
      } else if (formName === "editTxn" && field === "amounts") {
        form.editTxn.amounts[input.dataset.id] = input.value;
      } else if (formName === "edit") {
        form.editBalance = input.value;
      } else if (form[formName]) {
        form[formName][field] = input.type === "checkbox" ? input.checked : input.value;
      }
    });
  }

  function handleInput(event) {
    if (event.isComposing) return;
    if (event.target.id === "history-search") {
      state.historySearch = event.target.value;
      const cursor = event.target.selectionStart;
      render();
      const input = document.getElementById("history-search");
      input.focus();
      input.setSelectionRange(cursor, cursor);
      return;
    }
    const input = event.target.closest("[data-form][data-field]");
    if (!input) return;
    const formName = input.dataset.form;
    const field = input.dataset.field;
    if (field === "amounts" && form[formName]?.amounts) {
      form[formName].amounts[input.dataset.id] = input.value;
      updateDeliveryPreviewOnly();
      updateSettlementPreview();
    } else if (formName === "editTxn" && field === "amounts") {
      form.editTxn.amounts[input.dataset.id] = input.value;
    } else if (formName === "edit") {
      form.editBalance = input.value;
    } else if (form[formName]) {
      form[formName][field] = input.type === "checkbox" ? input.checked : input.value;
      if (formName === "notice") {
        form.notice.dirty = input.value !== noticeText();
        state.noticeStatus = "";
        const button = app.querySelector('[data-action="save-notice"]');
        if (button) button.disabled = state.saving || !form.notice.dirty || !state.backendSupportsMutations;
        const status = document.getElementById("notice-status");
        if (status) status.textContent = "";
      }
      if (formName === "shared" || formName === "transfer" || formName === "delivery") {
        updateDeliveryPreviewOnly();
        updateSettlementPreview();
        updateSharedHintOnly();
        updateTransferHintOnly();
      }
    }
  }

  function handleSubmit(event) {
    const formRoot = event.target.closest("[data-form-root]");
    if (!formRoot || !app.contains(formRoot)) return;
    event.preventDefault();
    if (formRoot.dataset.formRoot === "notice") return saveNotice();
    if (formRoot.dataset.formRoot === "restaurant") return searchRestaurants();
    if (formRoot.dataset.formRoot === "edit-txn") return saveTransactionEdit();
  }

  function updateSharedHintOnly() {
    const hint = document.getElementById("shared-hint");
    if (!hint) return;
    const ids = form.shared.memberIds.length ? form.shared.memberIds : state.members.map((member) => member.id);
    const amount = parseMoney(form.shared.amount);
    hint.textContent = amount > 0 ? `1인당 ${fmt(ids.length ? amount / ids.length : 0)}원 · ${ids.length}명` : "";
  }

  function updateTransferHintOnly() {
    const hint = document.getElementById("transfer-hint");
    if (!hint) return;
    const amount = parseMoney(form.transfer.amount);
    const fromName = state.members.find((member) => member.id === form.transfer.fromMemberId)?.name || "";
    const toName = state.members.find((member) => member.id === form.transfer.toMemberId)?.name || "";
    hint.textContent = fromName && toName && amount > 0 ? `${fromName} → ${toName} · ${fmt(amount)}원` : "";
  }

  function updateDeliveryPreviewOnly() {
    const target = document.getElementById("delivery-preview");
    if (target) {
      const preview = deliveryPreview();
      const sharedAmount = parseMoney(form.delivery.sharedAmount);
      const total = preview.reduce((sum, item) => sum + item.individual, 0) + sharedAmount;
      target.innerHTML = total > 0 ? renderDeliveryPreview() : "";
    }
  }

  function setStatusError(message) {
    state.status = "error";
    state.statusDetail = "확인 필요";
    state.error = message;
    render();
  }

  async function submitTransaction() {
    syncInputs();
    const type = state.txType;
    if (["shared", "transfer", "delivery"].includes(type)) return submitNewSettlement();
    const now = new Date().toISOString();
    const transactionDate = form.entry.transactionDate || todayInputDate();

    if (type === "deposit" || type === "withdraw") {
      const current = form[type];
      const amount = parseMoney(current.amount);
      if (!current.memberId || amount <= 0) return setStatusError("대상 멤버와 금액을 확인해 주세요.");
      const delta = type === "deposit" ? amount : -amount;
      const members = state.members.map((member) => member.id === current.memberId ? { ...member, balance: member.balance + delta } : member);
      const txn = {
        id: uid(),
        date: now,
        createdAt: now,
        transactionDate,
        type,
        amount,
        memo: current.memo,
        memberId: current.memberId,
        memberIds: [],
        amountPerPerson: 0,
        fromMemberId: "",
        toMemberId: "",
        payerId: "",
        sharedAmount: 0,
        participants: [],
      };
      await applyTargetedUpdate({
        members,
        transactions: [txn, ...state.transactions],
        payload: {
          action: "appendTransaction",
          transaction: transactionPayload(txn),
          memberDeltas: memberDeltasForTransaction(txn),
        },
        afterSuccess: () => {
          form[type] = { memberId: "", amount: "", memo: "" };
        },
      });
      return;
    }

    if (type === "shared") {
      const current = form.shared;
      const amount = parseMoney(current.amount);
      if (amount <= 0) return setStatusError("공동지출 금액을 확인해 주세요.");
      const ids = current.memberIds.length ? current.memberIds : state.members.map((member) => member.id);
      if (!ids.length) return setStatusError("공동지출을 나눌 멤버가 없습니다.");
      const per = amount / ids.length;
      const members = state.members.map((member) => ids.includes(member.id) ? { ...member, balance: member.balance - per } : member);
      const txn = {
        id: uid(),
        date: now,
        createdAt: now,
        transactionDate,
        type: "shared",
        amount,
        memo: current.memo,
        memberId: "",
        memberIds: ids,
        amountPerPerson: per,
        fromMemberId: "",
        toMemberId: "",
        payerId: "",
        sharedAmount: 0,
        participants: [],
      };
      await applyTargetedUpdate({
        members,
        transactions: [txn, ...state.transactions],
        payload: {
          action: "appendTransaction",
          transaction: transactionPayload(txn),
          memberDeltas: memberDeltasForTransaction(txn),
        },
        afterSuccess: () => {
          form.shared = { memberIds: [], amount: "", memo: "" };
        },
      });
      return;
    }

    if (type === "transfer") {
      const current = form.transfer;
      const amount = parseMoney(current.amount);
      if (!current.fromMemberId || !current.toMemberId || current.fromMemberId === current.toMemberId || amount <= 0) {
        return setStatusError("보내는 사람, 받는 사람, 금액을 확인해 주세요.");
      }
      const members = state.members.map((member) => {
        if (member.id === current.fromMemberId) return { ...member, balance: member.balance - amount };
        if (member.id === current.toMemberId) return { ...member, balance: member.balance + amount };
        return member;
      });
      const txn = {
        id: uid(),
        date: now,
        createdAt: now,
        transactionDate,
        type: "transfer",
        amount,
        memo: current.memo,
        memberId: "",
        memberIds: [],
        amountPerPerson: 0,
        fromMemberId: current.fromMemberId,
        toMemberId: current.toMemberId,
        payerId: "",
        sharedAmount: 0,
        participants: [],
      };
      await applyTargetedUpdate({
        members,
        transactions: [txn, ...state.transactions],
        payload: {
          action: "appendTransaction",
          transaction: transactionPayload(txn),
          memberDeltas: memberDeltasForTransaction(txn),
        },
        afterSuccess: () => {
          form.transfer = { fromMemberId: "", toMemberId: "", amount: "", memo: "" };
        },
      });
      return;
    }

    const current = form.delivery;
    const preview = deliveryPreview();
    const sharedAmount = parseMoney(current.sharedAmount);
    const total = preview.reduce((sum, item) => sum + item.individual, 0) + sharedAmount;
    if (!current.memberIds.length || total <= 0) return setStatusError("배달정산 참여 멤버와 금액을 확인해 주세요.");
    const members = state.members.map((member) => {
      const change = preview.find((item) => item.id === member.id);
      return change ? { ...member, balance: member.balance + change.delta } : member;
    });
    const txn = {
      id: uid(),
      date: now,
      createdAt: now,
      transactionDate,
      type: "delivery",
      amount: total,
      memo: current.memo,
      memberId: "",
      memberIds: [],
      amountPerPerson: 0,
      fromMemberId: "",
      toMemberId: "",
      payerId: current.payerId,
      sharedAmount,
      participants: current.memberIds.map((id) => ({ id, amount: parseMoney(current.amounts[id]) })),
    };
    await applyTargetedUpdate({
      members,
      transactions: [txn, ...state.transactions],
      payload: {
        action: "appendTransaction",
        transaction: transactionPayload(txn),
        memberDeltas: memberDeltasForTransaction(txn),
      },
      afterSuccess: () => {
        form.delivery = { memberIds: [], amounts: {}, sharedAmount: "", payerId: "lab", memo: "" };
      },
    });
  }

  function changeTotalsByMember(txn) {
    const totals = new Map();
    computeChanges(txn).forEach((change) => {
      if (!change.memberId) return;
      totals.set(change.memberId, (totals.get(change.memberId) || 0) + change.delta);
    });
    return totals;
  }

  function buildEditedTransaction(original) {
    const current = form.editTxn;
    if (current.financialFingerprint === financialFingerprint(current)) {
      return { ...original, transactionDate: current.transactionDate, memo: current.memo, tags: tagsFromFields(current) };
    }
    if (!["deposit", "withdraw"].includes(original.type)) {
      try {
        return { ...original, ...settlementFromFields(current), transactionDate: current.transactionDate, memo: current.memo, memberDeltas: [] };
      } catch (error) { setStatusError(error.message); return null; }
    }
    const type = original.type;
    const base = {
      ...original,
      type,
      transactionDate: current.transactionDate || original.transactionDate || dateOnly(original.date || original.createdAt),
      createdAt: original.createdAt || original.date,
      date: original.date || original.createdAt,
      memo: current.memo,
      memberId: "",
      memberIds: [],
      amountPerPerson: 0,
      fromMemberId: "",
      toMemberId: "",
      payerId: "",
      sharedAmount: 0,
      participants: [],
      memberDeltas: [],
    };

    if (type === "deposit" || type === "withdraw") {
      const amount = parseMoney(current.amount);
      if (!current.memberId || amount <= 0) return setStatusError("대상 멤버와 금액을 확인해 주세요.");
      return { ...base, amount, memberId: current.memberId };
    }

    if (type === "shared") {
      const amount = parseMoney(current.amount);
      if (amount <= 0) return setStatusError("공동지출 금액을 확인해 주세요.");
      const ids = current.memberIds.length ? current.memberIds : state.members.map((member) => member.id);
      if (!ids.length) return setStatusError("공동지출을 나눌 멤버가 없습니다.");
      return { ...base, amount, memberIds: ids, amountPerPerson: amount / ids.length };
    }

    if (type === "transfer") {
      const amount = parseMoney(current.amount);
      if (!current.fromMemberId || !current.toMemberId || current.fromMemberId === current.toMemberId || amount <= 0) {
        return setStatusError("보내는 사람, 받는 사람, 금액을 확인해 주세요.");
      }
      return { ...base, amount, fromMemberId: current.fromMemberId, toMemberId: current.toMemberId };
    }

    if (type === "delivery") {
      const sharedAmount = parseMoney(current.sharedAmount);
      const participants = current.memberIds.map((id) => ({ id, amount: parseMoney(current.amounts[id]) }));
      const total = participants.reduce((sum, part) => sum + part.amount, 0) + sharedAmount;
      if (!participants.length || total <= 0) return setStatusError("배달정산 참여 멤버와 금액을 확인해 주세요.");
      const payerId = current.payerId && (current.payerId === "lab" || state.members.some((member) => member.id === current.payerId))
        ? current.payerId
        : "lab";
      return { ...base, amount: total, payerId, sharedAmount, participants };
    }

    return null;
  }

  async function saveTransactionEdit() {
    syncInputs();
    const original = state.transactions.find((txn) => txn.id === form.editTxn.id);
    if (!original) return setStatusError("수정할 거래를 찾지 못했습니다.");
    const edited = buildEditedTransaction(original);
    if (!edited) return;

    const oldTotals = changeTotalsByMember(original);
    const newTotals = changeTotalsByMember(edited);
    const members = state.members.map((member) => {
      const delta = (newTotals.get(member.id) || 0) - (oldTotals.get(member.id) || 0);
      return delta ? { ...member, balance: member.balance + delta } : member;
    });
    const transactions = state.transactions.map((txn) => txn.id === original.id ? edited : txn);

    await applyTargetedUpdate({
      members,
      transactions,
      payload: {
        action: "updateTransaction",
        transaction: transactionPayload(edited),
        memberDeltas: memberDeltasBetweenTransactions(original, edited),
      },
      afterSuccess: () => {
        state.modal = null;
        resetEditTxnForm();
      },
    });
  }

  async function restoreCachedTransactions() {
    if (!state.canRestoreFromCache || !state.transactions.length) return setStatusError("복구할 캐시 거래내역이 없습니다.");
    if (!window.confirm("이 브라우저에 남아 있는 캐시 거래내역으로 구글 시트를 복구할까요?")) return;
    await applySnapshotUpdate(state.members, state.transactions);
  }

  function downloadCacheBackup() {
    if (!state.transactions.length) return setStatusError("백업할 거래내역이 없습니다.");
    const cached = readCache();
    const payload = {
      exportedAt: new Date().toISOString(),
      source: "lab-ledger-browser-cache",
      cacheSavedAt: cached?.savedAt || "",
      members: state.members,
      transactions: state.transactions,
      restaurants: state.restaurants,
      reviews: state.reviews,
    };
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `lab-ledger-cache-backup-${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function toggleArrayValue(values, value) {
    return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
  }

  function startTransactionEdit(id) {
    const txn = state.transactions.find((item) => item.id === id);
    if (!txn) return;
    setEditTxnForm(txn);
    state.modal = { type: "editTxn", id };
    state.error = "";
    render();
  }

  function updateEditTxnMember(button) {
    syncInputs();
    const id = button.dataset.id;
    const group = button.dataset.group;

    if (group === "member") {
      form.editTxn.memberId = id;
    } else if (group === "transfer-from") {
      form.editTxn.fromMemberId = id;
      if (form.editTxn.toMemberId === id) form.editTxn.toMemberId = "";
    } else if (group === "transfer-to") {
      if (form.editTxn.fromMemberId !== id) form.editTxn.toMemberId = id;
    } else if (group === "shared") {
      form.editTxn.memberIds = toggleArrayValue(form.editTxn.memberIds, id);
    } else if (group === "delivery") {
      form.editTxn.memberIds = toggleArrayValue(form.editTxn.memberIds, id);
      if (!form.editTxn.memberIds.includes(id)) delete form.editTxn.amounts[id];
    }

    render();
  }

  function handleClick(event) {
    const button = event.target.closest("[data-action]");
    if (!button || !app.contains(button)) return;
    const action = button.dataset.action;
    event.preventDefault();

    if (action === "refresh") return loadLedger();
    if (action === "settlement-member") {
      syncInputs();
      const current = form[button.dataset.form];
      const id = button.dataset.id;
      current.memberIds = toggleArrayValue(current.memberIds || [], id);
      if (!current.memberIds.includes(id)) delete current.amounts[id];
      return render();
    }
    if (action === "settlement-payer") {
      syncInputs();
      const current = form[button.dataset.form];
      current.payerId = button.dataset.id;
      current.toMemberId = button.dataset.id;
      if (current.mode === "personal") current.memberIds = current.memberIds.filter((id) => id !== current.toMemberId);
      return render();
    }
    if (action === "save-notice") return saveNotice();
    if (action === "download-cache") return downloadCacheBackup();
    if (action === "restore-cache") return restoreCachedTransactions();
    if (action === "tab") {
      syncInputs();
      state.activeTab = button.dataset.tab;
      state.error = "";
      return render();
    }
    if (action === "tx-type") {
      syncInputs();
      state.txType = button.dataset.type;
      state.error = "";
      return render();
    }
    if (action === "select-member") {
      syncInputs();
      const id = button.dataset.id;
      const group = button.dataset.group;
      if (group === "deposit" || group === "withdraw") {
        form[group].memberId = id;
      } else if (group === "shared") {
        form.shared.memberIds = toggleArrayValue(form.shared.memberIds, id);
      } else if (group === "transfer-from") {
        form.transfer.fromMemberId = id;
        if (form.transfer.toMemberId === id) form.transfer.toMemberId = "";
      } else if (group === "transfer-to") {
        form.transfer.toMemberId = id;
      } else if (group === "delivery") {
        form.delivery.memberIds = toggleArrayValue(form.delivery.memberIds, id);
        if (!form.delivery.memberIds.includes(id)) delete form.delivery.amounts[id];
      }
      return render();
    }
    if (action === "shared-all") {
      syncInputs();
      form.shared.memberIds = form.shared.memberIds.length === state.members.length ? [] : state.members.map((member) => member.id);
      return render();
    }
    if (action === "payer") {
      syncInputs();
      form.delivery.payerId = button.dataset.id;
      return render();
    }
    if (action === "edit-txn-member") return updateEditTxnMember(button);
    if (action === "edit-txn-payer") {
      syncInputs();
      form.editTxn.payerId = button.dataset.id;
      return render();
    }
    if (action === "submit-txn") return submitTransaction();
    if (action === "edit-txn") return startTransactionEdit(button.dataset.id);
    if (action === "save-txn-edit") return saveTransactionEdit();
    if (action === "restaurant-search") return searchRestaurants();
    if (action === "select-restaurant-result") return selectRestaurantCandidate(button.dataset.placeId);
    if (action === "select-restaurant") {
      syncInputs();
      state.selectedRestaurantId = button.dataset.id;
      state.reviewStoreStatus = "";
      return render();
    }
    if (action === "submit-review") return submitReview();
    if (action === "delete-review") {
      return deleteReview(button.dataset.id);
    }
    if (action === "history-filter") {
      state.historyFilter = button.dataset.filter;
      return render();
    }
    if (action === "history-sort") {
      state.historySort = button.dataset.sort === "asc" ? "asc" : "desc";
      return render();
    }
    if (action === "expand-txn") {
      state.expandedTxnId = state.expandedTxnId === button.dataset.id ? "" : button.dataset.id;
      return render();
    }
    if (action === "delete-txn") {
      state.modal = { type: "deleteTxn", id: button.dataset.id };
      return render();
    }
    if (action === "expand-member") {
      state.expandedMemberId = state.expandedMemberId === button.dataset.id ? "" : button.dataset.id;
      return render();
    }
    if (action === "edit-member") {
      const member = state.members.find((item) => item.id === button.dataset.id);
      form.editMemberId = member?.id || "";
      form.editBalance = String(Math.round(member?.balance || 0));
      return render();
    }
    if (action === "cancel-member-edit") {
      form.editMemberId = "";
      form.editBalance = "";
      return render();
    }
    if (action === "save-member-edit") return saveMemberEdit(button.dataset.id);
    if (action === "delete-member") {
      state.modal = { type: "deleteMember", id: button.dataset.id };
      return render();
    }
    if (action === "add-member") return addMember();
    if (action === "modal-cancel") {
      if (state.modal?.type === "editTxn") resetEditTxnForm();
      state.modal = null;
      return render();
    }
    if (action === "modal-confirm") return confirmDelete();
  }

  async function addMember() {
    syncInputs();
    const name = form.member.name.trim();
    if (!name) return setStatusError("추가할 멤버 이름을 입력해 주세요.");
    const balance = parseMoney(form.member.balance);
    const member = { id: uid(), name, balance };
    const members = [...state.members, member];
    await applyTargetedUpdate({
      members,
      transactions: state.transactions,
      payload: { action: "addMember", member },
      afterSuccess: () => {
        form.member = { name: "", balance: "50000" };
      },
    });
  }

  async function saveMemberEdit(id) {
    syncInputs();
    const balance = parseMoney(form.editBalance);
    const member = state.members.find((item) => item.id === id);
    if (!member) return setStatusError("수정할 멤버를 찾지 못했습니다.");
    const updated = { ...member, balance };
    const members = state.members.map((item) => item.id === id ? updated : item);
    await applyTargetedUpdate({
      members,
      transactions: state.transactions,
      payload: { action: "updateMember", member: updated },
      afterSuccess: () => {
        form.editMemberId = "";
        form.editBalance = "";
      },
    });
  }

  async function confirmDelete() {
    const modal = state.modal;
    if (!modal) return;
    state.modal = null;

    if (modal.type === "deleteTxn") {
      const txn = state.transactions.find((item) => item.id === modal.id);
      if (!txn) return render();
      const changes = computeChanges(txn);
      const members = state.members.map((member) => {
        const change = changes.find((item) => item.memberId === member.id);
        return change ? { ...member, balance: member.balance - change.delta } : member;
      });
      const transactions = state.transactions.filter((item) => item.id !== modal.id);
      await applyTargetedUpdate({
        members,
        transactions,
        payload: {
          action: "deleteTransaction",
          transactionId: txn.id,
          memberDeltas: memberDeltasFromChanges(changes.map((change) => ({ ...change, delta: -change.delta }))),
        },
      });
      return;
    }

    const members = state.members.filter((member) => member.id !== modal.id);
    await applyTargetedUpdate({
      members,
      transactions: state.transactions,
      payload: { action: "deleteMember", memberId: modal.id },
    });
  }

  app.addEventListener("click", handleClick);
  app.addEventListener("input", handleInput);
  app.addEventListener("submit", handleSubmit);

  loadLedger();
})();
