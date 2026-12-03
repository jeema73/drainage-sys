(() => {
  "use strict";

  let db = null;
  let fsMod = null;
  let allZones = [];

  async function getFs() {
    if (!fsMod) {
      fsMod = await import("https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js");
    }
    return fsMod;
  }

  async function ensureDb() {
    if (db) return db;
    if (typeof window.initFirebaseIfNeeded === "function") {
      db = await window.initFirebaseIfNeeded();
    }
    return db;
  }

  function zoneCompare(a, b) {
    const ax = String(a.zoneName || "");
    const bx = String(b.zoneName || "");
    const aIsNum = /^[0-9]/.test(ax);
    const bIsNum = /^[0-9]/.test(bx);
    if (aIsNum && !bIsNum) return -1;
    if (!aIsNum && bIsNum) return 1;
    if (aIsNum && bIsNum) {
      const aNumMatch = ax.match(/(\d+)/);
      const bNumMatch = bx.match(/(\d+)/);
      if (aNumMatch && bNumMatch) {
        const aNum = parseInt(aNumMatch[1], 10);
        const bNum = parseInt(bNumMatch[1], 10);
        if (aNum !== bNum) return aNum - bNum;
      }
    }
    return ax.localeCompare(bx, "ko");
  }

  async function loadZones() {
    const database = await ensureDb();
    if (!database) return;
    const { collection, getDocs } = await getFs();
    try {
      const snap = await getDocs(collection(database, "zones"));
      allZones = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(zoneCompare);
      renderList();
    } catch (e) {
      console.error("구역목록 불러오기 오류", e);
    }
  }

  function renderList() {
    const tb = document.getElementById("listBody");
    if (!tb) return;
    if (!allZones.length) {
      tb.innerHTML = `<tr><td colspan="5" class="empty-box">등록된 구역이 없습니다.</td></tr>`;
      return;
    }
    tb.innerHTML = allZones.map((z) => `
      <tr>
        <td><strong>${z.zoneName}</strong></td>
        <td>${z.line || "V01"}</td>
        <td>${z.hasSampleData ? "✅ 측정" : "-"}</td>
        <td>${z.remark || "-"}</td>
        <td class="action-btns">
          <button class="btn-sm btn-primary" onclick="editZone('${z.id}')">수정</button>
          <button class="btn-sm btn-danger" onclick="deleteZone('${z.id}')">삭제</button>
        </td>
      </tr>
    `).join("");
  }

  async function saveZone() {
    const zoneName = document.getElementById("zoneName").value.trim();
    const line = document.getElementById("line").value;
    const hasSampleData = document.getElementById("hasSampleData").checked;
    const remark = document.getElementById("remark").value.trim();
    const editId = document.getElementById("editId").value;

    if (!zoneName) return alert("구역명을 입력하세요!");
    if (allZones.some((z) => z.zoneName === zoneName && z.id !== editId)) {
      return alert(`'${zoneName}' 구역이 이미 있습니다.\n같은 이름이면 배액기록이 섞이므로 다른 이름을 쓰세요.`);
    }

    const database = await ensureDb();
    if (!database) return;
    const { collection, doc, addDoc, setDoc, getDocs, query, where, writeBatch } = await getFs();

    try {
      const data = {
        zoneName,
        line,
        hasSampleData,
        remark,
        updatedAt: new Date().toISOString()
      };

      if (editId) {
        const prev = allZones.find((z) => z.id === editId);
        const oldName = prev ? prev.zoneName : "";

        // 🔗 구역 이름 변경 시: 배액기록은 구역 이름으로 연결되어 있으므로 기록도 함께 변경
        let recDocs = [];
        if (oldName && oldName !== zoneName) {
          const snap = await getDocs(query(collection(database, "drain_records"), where("zoneName", "==", oldName)));
          recDocs = snap.docs;
          if (!confirm(
            `구역 이름을 '${oldName}' → '${zoneName}'(으)로 바꿉니다.\n\n` +
            `이 구역의 배액기록 ${recDocs.length}건도 새 이름으로 함께 바뀝니다.\n` +
            `(바꾸지 않으면 과거 기록이 구역과 연결되지 않습니다)\n\n진행할까요?`
          )) return;
        }

        await setDoc(doc(database, "zones", editId), data, { merge: true });

        // 한 번에 최대 500건씩 일괄 변경
        for (let i = 0; i < recDocs.length; i += 450) {
          const batch = writeBatch(database);
          recDocs.slice(i, i + 450).forEach((d) => batch.update(d.ref, { zoneName, updatedAt: data.updatedAt }));
          await batch.commit();
        }
        alert(recDocs.length ? `✅ 수정되었습니다! (배액기록 ${recDocs.length}건 이름 변경)` : "✅ 수정되었습니다!");
      } else {
        data.createdAt = new Date().toISOString();
        await addDoc(collection(database, "zones"), data);
        alert("✅ 등록되었습니다!");
      }
      resetForm();
      await loadZones();
    } catch (e) {
      alert("❌ 오류: " + e.message);
    }
  }

  function editZone(id) {
    const z = allZones.find((x) => x.id === id);
    if (!z) return;
    document.getElementById("editId").value = id;
    document.getElementById("zoneName").value = z.zoneName;
    document.getElementById("line").value = z.line || "V01";
    document.getElementById("hasSampleData").checked = z.hasSampleData === true;
    document.getElementById("remark").value = z.remark || "";
    document.getElementById("formTitle").textContent = "✏️ 구역 수정";
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function deleteZone(id) {
    const z = allZones.find((x) => x.id === id);
    if (!z) return;
    const database = await ensureDb();
    if (!database) return;
    const { doc, deleteDoc, collection, getDocs, query, where } = await getFs();

    try {
      const snap = await getDocs(query(collection(database, "drain_records"), where("zoneName", "==", z.zoneName)));
      const msg = snap.size
        ? `'${z.zoneName}' 구역에 배액기록이 ${snap.size}건 있습니다.\n\n` +
          `구역을 삭제해도 기록은 남지만, 구역 선택·필터 목록에서 빠지고 라인 정보 연결이 끊깁니다.\n` +
          `사용을 잠시 멈추는 거라면 삭제 대신 비고에 '사용안함'을 적어두는 것을 권합니다.\n\n그래도 삭제할까요?`
        : `'${z.zoneName}' 구역을 삭제할까요?`;
      if (!confirm(msg)) return;

      await deleteDoc(doc(database, "zones", id));
      alert("✅ 삭제되었습니다.");
      await loadZones();
    } catch (e) {
      alert("❌ 삭제 실패: " + e.message);
    }
  }

  function resetForm() {
    document.getElementById("editId").value = "";
    document.getElementById("zoneName").value = "";
    document.getElementById("line").value = "V01";
    document.getElementById("hasSampleData").checked = false;
    document.getElementById("remark").value = "";
    document.getElementById("formTitle").textContent = "➕ 구역 등록";
  }

  async function init() {
    const auth = window.checkAuth ? window.checkAuth(["admin", "manager"]) : null;
    if (!auth) return;

    await loadZones();
  }

  // HTML onclick용 전역 노출
  window.saveZone = saveZone;
  window.editZone = editZone;
  window.deleteZone = deleteZone;
  window.resetForm = resetForm;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();