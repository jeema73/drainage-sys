(() => {
  "use strict";

  // 🔐 AI 엔진(API 키 포함)은 보안 서버(Worker)를 통해서만 조회·저장 — 키는 브라우저로 내려오지 않음
  const DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com/v1/models/";
  let aiList = [];
  let testStatus = {};

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function loadAIList() {
    try {
      const data = await window.apiCall("/api/ai/engines/list");
      aiList = data.engines || [];
      renderList();
    } catch (e) {
      console.error("AI 목록 불러오기 실패:", e);
      const tb = document.getElementById("aiListBody");
      if (tb) tb.innerHTML = `<tr><td colspan="7" class="empty-box">⚠️ ${esc(e.message)}</td></tr>`;
    }
  }

  function renderList() {
    const tb = document.getElementById("aiListBody");
    if (!tb) return;
    if (!aiList.length) {
      tb.innerHTML = `<tr><td colspan="7" class="empty-box">등록된 AI가 없습니다.</td></tr>`;
      return;
    }

    tb.innerHTML = aiList.map((ai) => {
      const st = testStatus[ai.id] || { text: "미확인", class: "status-none" };
      const maskedKey = ai.hasKey ? ai.keyMasked : "-";

      return `
        <tr>
          <td><strong>${esc(ai.aiName || "-")}</strong></td>
          <td>${esc(ai.modelName || "gemini-3.6-flash")}</td>
          <td style="font-size:10px; color:#666; max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(ai.apiEndpoint || DEFAULT_ENDPOINT)}</td>
          <td>${ai.isMain ? "⭐ 종합" : "-"}</td>
          <td><span class="status-badge ${st.class}">${st.text}</span></td>
          <td style="font-family:monospace; font-size:10px;">${esc(maskedKey)}</td>
          <td class="action-btns">
            <button class="btn-sm btn-secondary" onclick="testConnection('${ai.id}')">연결테스트</button>
            <button class="btn-sm btn-primary" onclick="editAI('${ai.id}')">수정</button>
            <button class="btn-sm btn-danger" onclick="deleteAI('${ai.id}')">삭제</button>
          </td>
        </tr>
      `;
    }).join("");
  }

  function toggleCustomModel() {
    const sel = document.getElementById("modelName");
    const custom = document.getElementById("modelNameCustom");
    if (!sel || !custom) return;
    custom.style.display = sel.value === "" ? "block" : "none";
  }

  function getSelectedModel() {
    let model = document.getElementById("modelName").value;
    if (model === "") model = document.getElementById("modelNameCustom").value.trim();
    return model || "gemini-3.6-flash";
  }

  async function saveAI() {
    const aiName = document.getElementById("aiName").value.trim();
    const apiKey = document.getElementById("apiKey").value.trim();
    const modelName = getSelectedModel();
    let endpoint = document.getElementById("apiEndpoint").value.trim();
    if (!endpoint) endpoint = DEFAULT_ENDPOINT;

    const isMain = document.getElementById("isMain").checked;
    const editId = document.getElementById("editId").value;

    if (!aiName) return alert("AI 이름은 필수입니다!");
    if (!editId && !apiKey) return alert("API 키는 필수입니다!");

    if (isMain) {
      const existsMain = aiList.some((ai) => ai.isMain && ai.id !== editId);
      if (existsMain) {
        alert("종합 AI는 하나만 지정할 수 있습니다.\n기존 종합AI의 지정을 먼저 해제해주세요.");
        return;
      }
    }

    const prev = editId ? aiList.find((x) => x.id === editId) || {} : {};
    const data = {
      id: editId || undefined,
      aiName,
      aiTitle: prev.aiTitle || "",
      modelName,
      apiEndpoint: endpoint,
      analysisRole: document.getElementById("analysisRole").value,
      analysisPrompt: prev.analysisPrompt || "",
      apiKey: apiKey || undefined, // 비워두면 기존 키 유지
      etcInfo: document.getElementById("etcInfo").value.trim(),
      isMain
    };

    try {
      await window.apiCall("/api/ai/engines/save", data);
      alert(editId ? "✅ 수정되었습니다!" : "✅ 등록되었습니다!");
      resetForm();
      delete testStatus[editId];
      await loadAIList();
    } catch (e) {
      alert("❌ 저장 실패: " + e.message);
    }
  }

  function editAI(id) {
    const ai = aiList.find((x) => x.id === id);
    if (!ai) return;

    document.getElementById("editId").value = id;
    document.getElementById("aiName").value = ai.aiName || "";
    document.getElementById("apiEndpoint").value = ai.apiEndpoint || DEFAULT_ENDPOINT;
    document.getElementById("apiKey").value = "";
    document.getElementById("apiKey").placeholder = ai.hasKey ? `등록됨 (${ai.keyMasked}) — 바꿀 때만 입력` : "API 키 입력";
    document.getElementById("etcInfo").value = ai.etcInfo || "";
    document.getElementById("isMain").checked = ai.isMain || false;
    document.getElementById("analysisRole").value = ai.analysisRole || "종합분석";

    const sel = document.getElementById("modelName");
    let found = false;
    for (let i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === ai.modelName) {
        sel.selectedIndex = i;
        found = true;
        break;
      }
    }
    if (!found) {
      sel.value = "";
      document.getElementById("modelNameCustom").value = ai.modelName || "";
      document.getElementById("modelNameCustom").style.display = "block";
    } else {
      document.getElementById("modelNameCustom").style.display = "none";
    }

    const ft = document.getElementById("formTitle");
    if (ft) ft.innerHTML = `✏️ AI 수정 <span class="note">※ 기본모델: gemini-3.6-flash</span>`;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function resetForm() {
    document.getElementById("editId").value = "";
    document.getElementById("aiName").value = "";
    document.getElementById("modelName").value = "gemini-3.6-flash";
    document.getElementById("modelNameCustom").value = "";
    document.getElementById("modelNameCustom").style.display = "none";
    document.getElementById("apiEndpoint").value = DEFAULT_ENDPOINT;
    document.getElementById("analysisRole").value = "종합분석";
    document.getElementById("apiKey").value = "";
    document.getElementById("apiKey").placeholder = "API 키 입력";
    document.getElementById("etcInfo").value = "";
    document.getElementById("isMain").checked = false;
    const ft = document.getElementById("formTitle");
    if (ft) ft.innerHTML = `➕ AI 등록 <span class="note">※ 기본모델: gemini-3.6-flash</span>`;
  }

  async function testConnection(aiId) {
    const ai = aiList.find((x) => x.id === aiId);
    if (!ai) return;

    testStatus[aiId] = { text: "⏳ 확인중", class: "status-testing" };
    renderList();

    // 보안 서버가 저장된 키로 대신 호출 (Gemini / OpenAI 호환 자동 판별)
    try {
      await window.apiCall("/api/ai/engines/test", { id: aiId });
      testStatus[aiId] = { text: "✅ 성공", class: "status-ok" };
      alert("✅ 연결 성공!");
    } catch (e) {
      testStatus[aiId] = { text: "❌ 실패", class: "status-fail" };
      alert(`연결 실패: ${e.message}\n\n💡 호출주소, API키, 모델명을 확인하세요.`);
      console.error("[연결테스트 오류]", e);
    }
    renderList();
  }

  async function deleteAI(id) {
    if (!confirm("정말 삭제하시겠습니까?")) return;
    try {
      await window.apiCall("/api/ai/engines/delete", { id });
      delete testStatus[id];
      alert("✅ 삭제되었습니다!");
      await loadAIList();
    } catch (e) {
      alert("❌ 삭제 실패: " + e.message);
    }
  }

  function bindEvents() {
    const modelSel = document.getElementById("modelName");
    if (modelSel) {
      modelSel.addEventListener("change", toggleCustomModel);
    }
  }

  async function init() {
    const auth = window.checkAuth ? window.checkAuth(["admin"]) : null;
    if (!auth) return;

    bindEvents();
    const database = window.initFirebaseIfNeeded ? await window.initFirebaseIfNeeded() : null;
    if (!database) return;
    await loadAIList();
  }

  window.toggleCustomModel = toggleCustomModel;
  window.saveAI = saveAI;
  window.editAI = editAI;
  window.resetForm = resetForm;
  window.testConnection = testConnection;
  window.deleteAI = deleteAI;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();