(() => {
  "use strict";

  let db = null;
  let fsMod = null;
  const SS_COLLECTION = "supply_settings";
  let supplySettings = [];
  let standards = [];
  let trendLoaded = false;

  function escapeHtml(v) {
    return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function lineOf(x) {
    return x.lineNo || x.line || "V01";
  }

  // 📏 해당 날짜·라인에 적용 중인 EC/pH 기준(생육단계)
  function findStandard(line, ymd) {
    return standards
      .filter((s) => lineOf(s) === line && s.standardDate && s.standardDate <= ymd)
      .sort((a, b) => b.standardDate.localeCompare(a.standardDate))[0] || null;
  }

  function addDays(ymd, n) {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(y, m - 1, d + n);
    return window.toLocalYmd ? window.toLocalYmd(dt) : dt.toISOString().slice(0, 10);
  }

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

  // ⏱️ 공급시간 입력(분+초) ↔ 저장값(분, 소수) 변환
  function getMinutesInput() {
    const mStr = document.getElementById("ssMin").value;
    const sStr = document.getElementById("ssSec").value;
    if (mStr === "" && sStr === "") return NaN;
    const m = parseInt(mStr || "0", 10);
    const sec = parseInt(sStr || "0", 10);
    if (isNaN(m) || isNaN(sec) || m < 0 || sec < 0 || sec > 59) return NaN;
    return Math.round(((m * 60 + sec) / 60) * 10000) / 10000;
  }

  function setMinutesInput(minutes) {
    const v = parseFloat(minutes);
    const minEl = document.getElementById("ssMin");
    const secEl = document.getElementById("ssSec");
    if (isNaN(v) || v <= 0) {
      minEl.value = "";
      secEl.value = "";
      return;
    }
    const totalSec = Math.round(v * 60);
    minEl.value = Math.floor(totalSec / 60);
    secEl.value = totalSec % 60;
  }

  function fmtTime(minutes) {
    return window.formatSupplyTime ? window.formatSupplyTime(minutes) : `${minutes}분`;
  }

  function updateSupplyCalc() {
    const minutes = getMinutesInput();
    const flow = parseFloat(document.getElementById("ssFlow").value);
    const el = document.getElementById("ssPerEvent");
    if (!isNaN(minutes) && !isNaN(flow) && minutes > 0 && flow > 0) {
      const perEventL = (minutes / 60) * flow;
      const perEventMl = Math.round(perEventL * 1000);
      el.value = `${perEventMl} mL (${fmtTime(minutes)} × ${flow} L/h)`;
    } else {
      el.value = "";
    }
  }

  // 🌱 드리퍼 개수와 규격으로 간편 계산 (예: 5개 × 2L = 10L/h)
  function calcByDripper(count = 5, specLph = 2) {
    const totalFlow = count * specLph;
    const flowInput = document.getElementById("ssFlow");
    if (flowInput) flowInput.value = totalFlow;
    if (isNaN(getMinutesInput())) setMinutesInput(3);
    updateSupplyCalc();
  }

  // 🧪 비커 실측치로 간편 계산 (예: 3분 동안 500mL 받음 ➔ 10L/h)
  function promptMeasureCalc() {
    const cur = getMinutesInput();
    const curSec = !isNaN(cur) ? String(Math.round(cur * 60)) : "180";
    const secStr = prompt("측정한 시간(초)을 입력하세요: (예: 1분45초 = 105초)", curSec);
    if (!secStr) return;
    const mins = parseFloat(secStr) / 60;
    if (isNaN(mins) || mins <= 0) return alert("시간을 올바르게 입력하세요.");

    const mlStr = prompt("해당 시간 동안 배지 1개(드리퍼 5개 전체)에서 받아낸 총 배액/급액량(mL)을 입력하세요:", "500");
    if (!mlStr) return;
    const ml = parseFloat(mlStr);
    if (isNaN(ml) || ml <= 0) return alert("용량을 올바르게 입력하세요.");

    // 시간당 유량(L/h) 역산 = (ml / 1000) / (mins / 60)
    const lph = (ml / 1000) / (mins / 60);
    const roundedFlow = Math.round(lph * 100) / 100;

    setMinutesInput(mins);
    document.getElementById("ssFlow").value = roundedFlow;
    updateSupplyCalc();
    alert(`✅ 계산 완료!\n- 공급시간: ${fmtTime(mins)}\n- 끝 배지 유량: ${roundedFlow} L/h\n- 1회 급액량: ${ml} mL`);
  }

  async function saveSupplySetting() {
    const settingDate = document.getElementById("ssDate").value;
    const lineNo = document.getElementById("ssLine").value;
    const supplyMethod = document.getElementById("ssMethod").value;
    const minutes = getMinutesInput();
    const flow = parseFloat(document.getElementById("ssFlow").value);
    const editId = document.getElementById("ssEditId").value;

    if (!settingDate) return alert("적용일자를 입력하세요!");
    if (isNaN(minutes) || minutes <= 0) return alert("공급시간(분·초)을 올바르게 입력하세요! (초는 0~59)");
    if (isNaN(flow) || flow <= 0) return alert("끝 배지 유량(L/h)을 올바르게 입력하세요!");

    const perEventL = Math.round((minutes / 60) * flow * 100) / 100;

    const data = {
      settingDate,
      lineNo,
      supplyMethod,
      minutesPerEvent: minutes,
      flowRatePerBag: flow,
      perEventL,
      updatedAt: new Date().toISOString()
    };

    const database = await ensureDb();
    if (!database) return;
    const { collection, doc, addDoc, setDoc } = await getFs();

    try {
      if (editId) {
        await setDoc(doc(database, SS_COLLECTION, editId), data, { merge: true });
        alert("✅ 급액 셋팅이 수정되었습니다!");
      } else {
        data.createdAt = new Date().toISOString();
        await addDoc(collection(database, SS_COLLECTION), data);
        alert("✅ 급액 셋팅이 등록되었습니다!");
      }
      resetSupplyForm();
      await loadSupplySettings();
    } catch (e) {
      alert("❌ 저장 실패: " + e.message);
    }
  }

  async function loadSupplySettings() {
    const database = await ensureDb();
    if (!database) return;
    const { collection, getDocs, query, orderBy } = await getFs();
    try {
      const q = query(collection(database, SS_COLLECTION), orderBy("settingDate", "desc"));
      const snap = await getDocs(q);
      supplySettings = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      supplySettings.sort((a, b) => {
        const dDiff = String(b.settingDate || "").localeCompare(String(a.settingDate || ""));
        if (dDiff !== 0) return dDiff;
        return String(a.lineNo || "").localeCompare(String(b.lineNo || ""));
      });
      renderSupplyList();
      if (trendLoaded) loadTrend();
    } catch (e) {
      console.error("급액 셋팅 불러오기 오류:", e);
      const tb = document.getElementById("ssListBody");
      if (tb) tb.innerHTML = `<tr><td colspan="8" class="empty-box">오류: ${escapeHtml(e.message)}</td></tr>`;
    }
  }

  function renderSupplyList() {
    const tb = document.getElementById("ssListBody");
    if (!tb) return;
    if (!supplySettings.length) {
      tb.innerHTML = `<tr><td colspan="8" class="empty-box">등록된 급액 셋팅이 없습니다.</td></tr>`;
      return;
    }
    tb.innerHTML = supplySettings.map((s, idx) => {
      const perEventMl = Math.round((parseFloat(s.minutesPerEvent) / 60) * parseFloat(s.flowRatePerBag) * 1000);
      const line = lineOf(s);
      const std = s.settingDate ? findStandard(line, s.settingDate) : null;
      const stage = std && std.periodName
        ? `<span class="ss-stage">${escapeHtml(std.periodName)}</span>`
        : `<span style="color:#999;">-</span>`;
      // 같은 라인의 직전 셋팅과 공급시간 비교 (목록은 최신순)
      const prev = supplySettings.slice(idx + 1).find((x) => lineOf(x) === line);
      let diff = "";
      if (prev) {
        const dSec = Math.round((parseFloat(s.minutesPerEvent) - parseFloat(prev.minutesPerEvent)) * 60);
        if (dSec > 0) diff = `<span class="ss-diff-up">▲${dSec}초</span>`;
        else if (dSec < 0) diff = `<span class="ss-diff-down">▼${-dSec}초</span>`;
      }
      return `
      <tr>
        <td>${s.settingDate || "-"}</td>
        <td>${s.lineNo || "-"}</td>
        <td>${stage}</td>
        <td>${s.supplyMethod || "-"}</td>
        <td>${fmtTime(s.minutesPerEvent)}${diff}</td>
        <td>${s.flowRatePerBag || "-"} L/h</td>
        <td><strong>${isNaN(perEventMl) ? "-" : perEventMl + " mL"}</strong></td>
        <td>
          <button class="btn-sm btn-primary" onclick="editSupplySetting('${s.id}')">수정</button>
          <button class="btn-sm btn-danger" onclick="deleteSupplySetting('${s.id}')">삭제</button>
        </td>
      </tr>`;
    }).join("");
  }

  function editSupplySetting(id) {
    const s = supplySettings.find((x) => x.id === id);
    if (!s) return;
    document.getElementById("ssEditId").value = id;
    document.getElementById("ssDate").value = s.settingDate || "";
    document.getElementById("ssLine").value = s.lineNo || "V01";
    document.getElementById("ssMethod").value = s.supplyMethod || "적산일사";
    setMinutesInput(s.minutesPerEvent);
    document.getElementById("ssFlow").value = s.flowRatePerBag || "";
    updateSupplyCalc();
    document.getElementById("ssFormTitle").textContent = "✏️ 급액 셋팅 수정";
    document.getElementById("ssFormTitle").scrollIntoView({ behavior: "smooth" });
  }

  async function deleteSupplySetting(id) {
    if (!confirm("정말 삭제하시겠습니까?")) return;
    const database = await ensureDb();
    if (!database) return;
    const { doc, deleteDoc } = await getFs();
    try {
      await deleteDoc(doc(database, SS_COLLECTION, id));
      alert("✅ 삭제되었습니다!");
      await loadSupplySettings();
    } catch (e) {
      alert("❌ 삭제 실패: " + e.message);
    }
  }

  function copyLastSetting() {
    const line = document.getElementById("ssLine").value;
    let src = supplySettings.find((s) => s.lineNo === line);
    if (!src) src = supplySettings[0];
    if (!src) return alert("복사할 기존 등록이 없습니다.");

    document.getElementById("ssEditId").value = "";
    document.getElementById("ssDate").value = window.toLocalYmd ? window.toLocalYmd(new Date()) : new Date().toISOString().slice(0, 10);
    document.getElementById("ssLine").value = src.lineNo || line;
    document.getElementById("ssMethod").value = src.supplyMethod || "적산일사";
    setMinutesInput(src.minutesPerEvent);
    document.getElementById("ssFlow").value = src.flowRatePerBag || "";
    updateSupplyCalc();
    document.getElementById("ssFormTitle").textContent = "💧 급액 셋팅 등록 (라인별·일자별)";
  }

  function resetSupplyForm() {
    document.getElementById("ssEditId").value = "";
    document.getElementById("ssDate").value = window.toLocalYmd ? window.toLocalYmd(new Date()) : new Date().toISOString().slice(0, 10);
    document.getElementById("ssLine").value = "V01";
    document.getElementById("ssMethod").value = "적산일사";
    setMinutesInput(null);
    document.getElementById("ssFlow").value = "";
    document.getElementById("ssPerEvent").value = "";
    document.getElementById("ssFormTitle").textContent = "💧 급액 셋팅 등록 (라인별·일자별)";
  }

  // =====================================================
  // ✅ 기준(EC/pH) 관리 기능
  // =====================================================
  async function loadList() {
    const database = await ensureDb();
    if (!database) return;
    const { collection, getDocs, query, orderBy } = await getFs();
    try {
      const q = query(collection(database, "supply_standards"), orderBy("standardDate", "desc"));
      const snap = await getDocs(q);
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      list.sort((a, b) => {
        const dDiff = String(b.standardDate || "").localeCompare(String(a.standardDate || ""));
        if (dDiff !== 0) return dDiff;
        return String(a.lineNo || a.line || "").localeCompare(String(b.lineNo || b.line || ""));
      });
      standards = list;
      renderStandardList(list);
      if (supplySettings.length) renderSupplyList();
      if (trendLoaded) loadTrend();
    } catch (e) {
      console.error("기준목록 불러오기 오류", e);
    }
  }

  function renderStandardList(list) {
    const tb = document.getElementById("listBody");
    if (!tb) return;
    if (!list.length) {
      tb.innerHTML = `<tr><td colspan="8" class="empty-box">등록된 기준이 없습니다.</td></tr>`;
      return;
    }
    tb.innerHTML = list.map((item) => `
      <tr>
        <td><strong>${escapeHtml(item.periodName || "-")}</strong></td>
        <td>${item.standardDate || "-"}</td>
        <td>${item.lineNo || item.line || "V01"}</td>
        <td>${item.targetEc != null && !isNaN(item.targetEc) ? parseFloat(item.targetEc).toFixed(2) : "-"}</td>
        <td>${item.targetPh != null && !isNaN(item.targetPh) ? parseFloat(item.targetPh).toFixed(2) : "-"}</td>
        <td>${item.drainRate ? item.drainRate + "%" : "-"}</td>
        <td>${escapeHtml(item.remark || "-")}</td>
        <td class="action-btns">
          <button class="btn-sm btn-primary" onclick="editItem('${item.id}')">수정</button>
          <button class="btn-sm btn-danger" onclick="delItem('${item.id}')">삭제</button>
        </td>
      </tr>
    `).join("");
  }

  async function saveStandard() {
    const periodName = document.getElementById("periodName").value.trim();
    const standardDate = document.getElementById("standardDate").value;
    const lineNo = document.getElementById("lineNo").value;
    const targetEc = document.getElementById("targetEc").value;
    const targetPh = document.getElementById("targetPh").value;
    const drainRate = document.getElementById("drainRate").value;
    const remark = document.getElementById("remark").value.trim();
    const editId = document.getElementById("editId").value;

    if (!periodName) return alert("생육단계를 입력하세요!");
    if (!standardDate) return alert("적용일자를 입력하세요!");
    if (!targetEc) return alert("목표 EC를 입력하세요!");
    if (!targetPh) return alert("목표 pH를 입력하세요!");

    const database = await ensureDb();
    if (!database) return;
    const { collection, doc, addDoc, setDoc } = await getFs();

    try {
      const data = {
        periodName,
        standardDate,
        lineNo,
        targetEc: parseFloat(targetEc),
        targetPh: parseFloat(targetPh),
        drainRate: drainRate ? parseFloat(drainRate) : null,
        supplyEc: parseFloat(targetEc),
        supplyPh: parseFloat(targetPh),
        remark,
        updatedAt: new Date().toISOString()
      };

      if (editId) {
        await setDoc(doc(database, "supply_standards", editId), data, { merge: true });
        alert("✅ 수정되었습니다!");
      } else {
        data.createdAt = new Date().toISOString();
        await addDoc(collection(database, "supply_standards"), data);
        alert("✅ 등록되었습니다!");
      }
      resetForm();
      await loadList();
    } catch (e) {
      alert("❌ 저장 실패: " + e.message);
    }
  }

  async function editItem(id) {
    const database = await ensureDb();
    if (!database) return;
    const { doc, getDoc } = await getFs();
    try {
      const snap = await getDoc(doc(database, "supply_standards", id));
      if (!snap.exists()) return alert("문서를 찾을 수 없습니다.");
      const d = snap.data();
      document.getElementById("editId").value = id;
      document.getElementById("periodName").value = d.periodName || "";
      document.getElementById("standardDate").value = d.standardDate || "";
      document.getElementById("lineNo").value = d.lineNo || d.line || "V01";
      document.getElementById("targetEc").value = d.targetEc ?? d.supplyEc ?? "";
      document.getElementById("targetPh").value = d.targetPh ?? d.supplyPh ?? "";
      document.getElementById("drainRate").value = d.drainRate || "";
      document.getElementById("remark").value = d.remark || "";
      document.getElementById("formTitle").textContent = "✏️ 기준 수정";
      document.getElementById("formTitle").scrollIntoView({ behavior: "smooth" });
    } catch (e) {
      alert("❌ 조회 실패: " + e.message);
    }
  }

  async function delItem(id) {
    if (!confirm("정말 삭제하시겠습니까?")) return;
    const database = await ensureDb();
    if (!database) return;
    const { doc, deleteDoc } = await getFs();
    try {
      await deleteDoc(doc(database, "supply_standards", id));
      alert("✅ 삭제되었습니다!");
      await loadList();
    } catch (e) {
      alert("❌ 삭제 실패: " + e.message);
    }
  }

  function resetForm() {
    document.getElementById("editId").value = "";
    document.getElementById("periodName").value = "";
    const standardDateEl = document.getElementById("standardDate");
    if (standardDateEl) standardDateEl.value = window.toLocalYmd ? window.toLocalYmd(new Date()) : new Date().toISOString().slice(0, 10);
    document.getElementById("lineNo").value = "V01";
    document.getElementById("targetEc").value = "";
    document.getElementById("targetPh").value = "";
    document.getElementById("drainRate").value = "";
    document.getElementById("remark").value = "";
    document.getElementById("formTitle").textContent = "➕ 기준 등록";
  }

  // =====================================================
  // ✅ 탭 전환 (마지막으로 본 탭 기억)
  // =====================================================
  const TAB_KEY = "supplyStandardTab";

  function showTab(name) {
    const valid = ["supply", "standard", "trend"];
    if (!valid.includes(name)) name = "supply";
    document.querySelectorAll(".ss-tab-btn").forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    document.querySelectorAll(".ss-tab-panel").forEach((p) => {
      p.hidden = p.dataset.panel !== name;
    });
    try { localStorage.setItem(TAB_KEY, name); } catch (e) { /* 무시 */ }
    if (name === "trend" && !trendLoaded) {
      trendLoaded = true;
      loadTrend();
    }
  }

  // =====================================================
  // ✅ 배액율 추이 그래프 (급액 셋팅 변경일 표시)
  // =====================================================
  async function loadTrend() {
    const box = document.getElementById("trendChart");
    const sumBox = document.getElementById("trendSummary");
    if (!box) return;
    const line = document.getElementById("trendLine").value;
    const days = parseInt(document.getElementById("trendDays").value, 10) || 60;
    const today = window.toLocalYmd ? window.toLocalYmd(new Date()) : new Date().toISOString().slice(0, 10);
    const from = addDays(today, -(days - 1));

    box.innerHTML = `<div class="empty-box">불러오는 중...</div>`;
    if (sumBox) sumBox.innerHTML = "";

    let records = [];
    try {
      records = await window.fetchDrainRecords({ from, to: today });
    } catch (e) {
      box.innerHTML = `<div class="empty-box">오류: ${escapeHtml(e.message)}</div>`;
      return;
    }

    // 일별 평균 배액율
    const byDate = new Map();
    records.forEach((r) => {
      if (lineOf(r) !== line || !r.measureDate) return;
      const st = window.calcDrainStatus(r, standards, supplySettings);
      if (st.ratio == null) return;
      const cur = byDate.get(r.measureDate) || { sum: 0, cnt: 0, target: st.targetRate };
      cur.sum += st.ratio;
      cur.cnt += 1;
      if (st.targetRate) cur.target = st.targetRate;
      byDate.set(r.measureDate, cur);
    });
    const points = [...byDate.entries()]
      .map(([date, v]) => ({ date, avg: v.sum / v.cnt, cnt: v.cnt, target: v.target }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // 이 라인의 셋팅 (오래된 순) → 반영 시작일 = 적용일 다음 날
    const lineSettings = supplySettings
      .filter((s) => lineOf(s) === line && s.settingDate)
      .slice()
      .sort((a, b) => a.settingDate.localeCompare(b.settingDate));
    const markers = lineSettings
      .map((s, i) => ({ s, prev: lineSettings[i - 1] || null, eff: addDays(s.settingDate, 1) }))
      .filter((m) => m.eff >= from && m.eff <= today);

    if (!points.length) {
      box.innerHTML = `<div class="empty-box">${line} 라인의 최근 ${days}일 배액율 데이터가 없습니다.<br>(배액량·전일 공급횟수 입력과 해당 날짜의 급액 셋팅이 필요합니다)</div>`;
    } else {
      box.innerHTML = buildTrendSvg(points, markers, from, today);
    }

    if (sumBox) sumBox.innerHTML = buildPeriodSummary(points, lineSettings, from, today);
  }

  function buildTrendSvg(points, markers, from, to) {
    const W = 760, H = 280, L = 40, R = 14, T = 30, B = 34;
    const dayIndex = (ymd) => Math.round((new Date(ymd) - new Date(from)) / 86400000);
    const span = Math.max(1, dayIndex(to));
    const maxVal = Math.max(60, ...points.map((p) => p.avg + 5), ...points.map((p) => (p.target || 0) + 15));
    const yMax = Math.ceil(maxVal / 10) * 10;
    const x = (ymd) => L + (dayIndex(ymd) / span) * (W - L - R);
    const y = (v) => T + (1 - v / yMax) * (H - T - B);

    let g = "";
    // 가로 눈금
    for (let v = 0; v <= yMax; v += 10) {
      g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#eee"/>`;
      g += `<text x="${L - 5}" y="${y(v) + 3}" text-anchor="end" font-size="9" fill="#888">${v}%</text>`;
    }
    // 목표 ±10% 띠 (날짜별 목표가 바뀌면 구간별로)
    points.forEach((p, i) => {
      if (!p.target) return;
      const nx = points[i + 1] ? x(points[i + 1].date) : x(p.date) + 6;
      const x0 = i === 0 ? x(p.date) - 6 : x(p.date);
      g += `<rect x="${x0}" y="${y(Math.min(yMax, p.target + 10))}" width="${Math.max(2, nx - x0)}" height="${y(Math.max(0, p.target - 10)) - y(Math.min(yMax, p.target + 10))}" fill="#4A7C59" opacity="0.12"/>`;
    });
    // 셋팅 변경 세로선
    markers.forEach((m) => {
      const mx = x(m.eff);
      const sec = Math.round(parseFloat(m.s.minutesPerEvent) * 60);
      let label = fmtTime(m.s.minutesPerEvent);
      if (m.prev) {
        const d = sec - Math.round(parseFloat(m.prev.minutesPerEvent) * 60);
        if (d) label += d > 0 ? ` (▲${d}초)` : ` (▼${-d}초)`;
      }
      g += `<line x1="${mx}" x2="${mx}" y1="${T - 6}" y2="${H - B}" stroke="#ef6c00" stroke-dasharray="4 3"/>`;
      // 오른쪽 끝 근처면 글자를 선 왼쪽에 표시 (잘림 방지)
      const nearRight = mx > W - R - 110;
      g += `<text x="${nearRight ? mx - 3 : mx + 3}" y="${T - 10}" font-size="9" fill="#ef6c00" text-anchor="${nearRight ? "end" : "start"}">${escapeHtml(label)}</text>`;
    });
    // 꺾은선 + 점
    const path = points.map((p, i) => `${i ? "L" : "M"}${x(p.date).toFixed(1)},${y(p.avg).toFixed(1)}`).join(" ");
    g += `<path d="${path}" fill="none" stroke="#1565c0" stroke-width="2"/>`;
    points.forEach((p) => {
      const off = p.target ? Math.abs(p.avg - p.target) : 0;
      const color = !p.target ? "#1565c0" : off <= 10 ? "#2e7d32" : off <= 20 ? "#ef6c00" : "#c62828";
      g += `<circle cx="${x(p.date)}" cy="${y(p.avg)}" r="3.5" fill="${color}"><title>${p.date}  평균 ${p.avg.toFixed(1)}% (${p.cnt}건)${p.target ? ` · 목표 ${p.target}%` : ""}</title></circle>`;
    });
    // 날짜 축 (약 8칸)
    const step = Math.max(1, Math.ceil(span / 8));
    for (let i = 0; i <= span; i += step) {
      const d = addDays(from, i);
      g += `<text x="${x(d)}" y="${H - B + 14}" text-anchor="middle" font-size="9" fill="#888">${d.slice(5)}</text>`;
    }
    g += `<line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="#ccc"/>`;
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="일별 평균 배액율 추이">${g}</svg>`;
  }

  // 셋팅 구간별 평균 배액율 비교표
  function buildPeriodSummary(points, lineSettings, from, to) {
    if (!lineSettings.length) return "";
    const rows = lineSettings.map((s, i) => {
      const start = addDays(s.settingDate, 1);
      const next = lineSettings[i + 1];
      const end = next ? next.settingDate : to;
      return { s, start, end };
    }).filter((p) => p.end >= from && p.start <= to);
    if (!rows.length) return "";
    const body = rows.reverse().map(({ s, start, end }) => {
      const ps = points.filter((p) => p.date >= start && p.date <= end);
      const n = ps.reduce((a, p) => a + p.cnt, 0);
      const avg = n ? ps.reduce((a, p) => a + p.avg * p.cnt, 0) / n : null;
      const target = ps.find((p) => p.target)?.target;
      const off = avg != null && target ? avg - target : null;
      const color = off == null ? "#333" : Math.abs(off) <= 10 ? "#2e7d32" : Math.abs(off) <= 20 ? "#ef6c00" : "#c62828";
      return `<tr>
        <td>${s.settingDate}</td>
        <td><strong>${fmtTime(s.minutesPerEvent)}</strong></td>
        <td>${start} ~ ${end}</td>
        <td>${ps.length}일 / ${n}건</td>
        <td style="color:${color}; font-weight:700;">${avg == null ? "-" : avg.toFixed(1) + "%"}</td>
        <td>${target ? target + "%" : "-"}</td>
      </tr>`;
    }).join("");
    return `<table>
      <thead><tr><th>셋팅 적용일</th><th>공급시간</th><th>반영 측정기간</th><th>측정</th><th>평균 배액율</th><th>목표</th></tr></thead>
      <tbody>${body}</tbody>
    </table>`;
  }

  function bindEvents() {
    ["ssMin", "ssSec", "ssFlow"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("input", updateSupplyCalc);
    });
    document.querySelectorAll(".ss-tab-btn").forEach((b) => {
      b.addEventListener("click", () => showTab(b.dataset.tab));
    });
    ["trendLine", "trendDays"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", loadTrend);
    });
  }

  async function init() {
    const auth = window.checkAuth ? window.checkAuth(["admin", "manager"]) : null;
    if (!auth) return;

    bindEvents();

    const ssDateEl = document.getElementById("ssDate");
    if (ssDateEl) ssDateEl.value = window.toLocalYmd ? window.toLocalYmd(new Date()) : new Date().toISOString().slice(0, 10);
    resetForm();

    await loadList();
    await loadSupplySettings();

    let lastTab = "supply";
    try { lastTab = localStorage.getItem(TAB_KEY) || "supply"; } catch (e) { /* 무시 */ }
    showTab(lastTab);
  }

  window.saveStandard = saveStandard;
  window.editItem = editItem;
  window.delItem = delItem;
  window.resetForm = resetForm;
  window.saveSupplySetting = saveSupplySetting;
  window.editSupplySetting = editSupplySetting;
  window.deleteSupplySetting = deleteSupplySetting;
  window.copyLastSetting = copyLastSetting;
  window.resetSupplyForm = resetSupplyForm;
  window.calcByDripper = calcByDripper;
  window.promptMeasureCalc = promptMeasureCalc;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();