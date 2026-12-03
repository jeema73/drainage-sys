(() => {
  "use strict";

  // 🔐 계정 데이터는 보안 서버(Worker)를 통해서만 조회·수정 (비밀번호는 서버에서 암호화 저장)
  let allAccounts = [];
  let myUid = "";

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function fmtDateTime(iso) {
    if (!iso) return "-";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "-";
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  async function loadAccounts() {
    try {
      const data = await window.apiCall("/api/accounts/list");
      allAccounts = data.accounts || [];
      allAccounts.sort((a, b) => String(a.userId).localeCompare(String(b.userId), "ko"));
      renderList();
    } catch (e) {
      console.error("계정 목록 로드 실패:", e);
      const tb = document.getElementById("listBody");
      if (tb) tb.innerHTML = `<tr><td colspan="5" class="empty-box">⚠️ ${esc(e.message)}</td></tr>`;
    }
  }

  function renderList() {
    const tb = document.getElementById("listBody");
    if (!tb) return;
    if (!allAccounts.length) {
      tb.innerHTML = `<tr><td colspan="5" class="empty-box">등록된 계정이 없습니다.</td></tr>`;
      return;
    }

    tb.innerHTML = allAccounts.map((a) => {
      const isMe = a.id === myUid;
      const roleBadge = window.getRoleName ? window.getRoleName(a.userRole) : a.userRole;
      const lockBadge = a.locked ? ' <span style="font-size:9px;color:#c62828;">🔒잠김</span>' : "";
      const lastLogin = `<br><span style="font-size:9px;color:#999;">최근접속 ${fmtDateTime(a.lastLoginAt)}</span>`;

      return `
        <tr>
          <td><strong>${esc(a.userId)}</strong> ${isMe ? '<span style="font-size:9px;color:#1976d2;">(본인)</span>' : ""}${lockBadge}${lastLogin}</td>
          <td>${esc(a.userName || "-")}</td>
          <td>${esc(roleBadge)}</td>
          <td>${esc(a.userNote || "-")}</td>
          <td class="action-btns">
            <button class="btn-sm btn-primary" onclick="editAccount('${esc(a.id)}')">수정</button>
            <button class="btn-sm btn-danger" onclick="deleteAccount('${esc(a.id)}')" ${isMe ? "disabled title='본인 계정은 삭제할 수 없습니다'" : ""}>삭제</button>
          </td>
        </tr>
      `;
    }).join("");
  }

  async function saveAccount() {
    const userId = document.getElementById("userId").value.trim();
    const password = document.getElementById("userPw").value;
    const userName = document.getElementById("userName").value.trim();
    const userRole = document.getElementById("userRole").value;
    const userNote = document.getElementById("userNote").value.trim();
    const editId = document.getElementById("editId").value;

    if (!userId) return alert("아이디를 입력하세요!");
    if (/\s/.test(userId)) return alert("아이디에는 공백을 넣을 수 없습니다.");
    if (!userName) return alert("사용자명을 입력하세요!");
    if (!editId && (!password || password.length < 4)) return alert("비밀번호를 4자 이상 입력하세요!");
    if (editId && password && password.length < 4) return alert("비밀번호는 4자 이상 입력하세요!");

    const btn = document.getElementById("saveBtn");
    if (btn) btn.disabled = true;
    try {
      await window.apiCall("/api/accounts/save", {
        id: editId || undefined,
        userId,
        userName,
        userRole,
        userNote,
        password: password || undefined
      });
      let msg = editId ? "✅ 계정이 수정되었습니다!" : "✅ 계정이 등록되었습니다!";
      if (editId && password && editId !== myUid) msg += "\n(해당 사용자는 새 비밀번호로 다시 로그인해야 합니다)";
      alert(msg);
      resetForm();
      await loadAccounts();
    } catch (e) {
      alert("❌ " + e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function editAccount(id) {
    const a = allAccounts.find((x) => x.id === id);
    if (!a) return;
    document.getElementById("editId").value = id;
    document.getElementById("userId").value = a.userId;
    document.getElementById("userPw").value = "";
    document.getElementById("userPw").placeholder = "변경 시에만 입력 (4자 이상)";
    document.getElementById("userName").value = a.userName || "";
    document.getElementById("userRole").value = a.userRole || "worker";
    document.getElementById("userNote").value = a.userNote || "";
    document.getElementById("formTitle").textContent = "✏️ 계정 수정";
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function deleteAccount(id) {
    const a = allAccounts.find((x) => x.id === id);
    if (!confirm(`'${a ? a.userId : ""}' 계정을 정말 삭제하시겠습니까?\n삭제하면 복구할 수 없습니다.`)) return;
    try {
      await window.apiCall("/api/accounts/delete", { id });
      alert("✅ 삭제되었습니다.");
      await loadAccounts();
    } catch (e) {
      alert("❌ 삭제 실패: " + e.message);
    }
  }

  function resetForm() {
    document.getElementById("editId").value = "";
    document.getElementById("userId").value = "";
    document.getElementById("userPw").value = "";
    document.getElementById("userPw").placeholder = "4자 이상 입력";
    document.getElementById("userName").value = "";
    document.getElementById("userRole").value = "worker";
    document.getElementById("userNote").value = "";
    document.getElementById("formTitle").textContent = "➕ 계정 등록";
  }

  async function init() {
    const auth = window.checkAuth ? window.checkAuth(["admin"]) : null;
    if (!auth) return;
    myUid = (auth.user && auth.user.id) || "";
    resetForm(); // 기본 계정종류를 공공근로자로 (실수로 최고관리자 생성 방지)

    // 로그인 세션 확인 후 서버에서 목록 조회
    const database = window.initFirebaseIfNeeded ? await window.initFirebaseIfNeeded() : null;
    if (!database) return;
    await loadAccounts();
  }

  window.saveAccount = saveAccount;
  window.editAccount = editAccount;
  window.deleteAccount = deleteAccount;
  window.resetForm = resetForm;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
