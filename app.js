// --- 1. עזר ונרמול ---
function normalizeRole(val) {
  const s = String(val || "").trim();
  if (s === "חמל" || s === 'חמ"ל') return 'חמ"ל';
  return s;
}

function parseTomorrowHour(val) {
  const m = String(val || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return 24 + Number(m[1]) + Number(m[2]) / 60;
}

function formatHourForInput(val) {
  if (val == null || Number.isNaN(val)) return "";
  const mod = ((val % 24) + 24) % 24;
  const h = Math.floor(mod);
  const min = Math.round((mod - h) * 60);
  const hh = String(h === 24 ? 0 : h).padStart(2, "0");
  const mm = String(min).padStart(2, "0");
  return `${hh}:${mm}`;
}

function cellText(cell) {
  if (!cell || cell.value == null) return "";
  if (typeof cell.value === "object" && cell.value.richText) {
    return cell.value.richText.map((r) => r.text).join("").trim();
  }
  return String(cell.value).trim();
}

function parseRange(rangeStr) {
  const m = String(rangeStr || "").trim().match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i);
  if (!m) return null;
  const colToNum = (col) =>
    col.toUpperCase().split("").reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
  return {
    startCol: colToNum(m[1]),
    startRow: Number(m[2]),
    endCol: colToNum(m[3]),
    endRow: Number(m[4]),
  };
}

function parseHour(val, offset = 0) {
  const m = String(val || "").trim().match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return offset + Number(m[1]) + Number(m[2]) / 60;
}

// --- 2. חוקי שיבוץ מודולריים ---
const DEFAULT_RULES = [
  {
    id: "availability",
    enabled: true,
    evaluate(soldier, slot) {
      const status = (soldier.status || "בבסיס").trim();
      if (status === "יוצא" || status === "גימלים" || status === "לא זמין") {
        return { pass: false };
      }

      const match = status.match(/חוזר\s+(\d{1,2}):(\d{2})/);
      const arriveFrom =
        soldier.arriveAt ?? (match ? 24 + Number(match[1]) + Number(match[2]) / 60 : null);
      if (arriveFrom != null && slot.start < arriveFrom) {
        return { pass: false };
      }

      if (soldier.leaveAt != null && slot.end > soldier.leaveAt) {
        return { pass: false };
      }

      return { pass: true, costDelta: 0 };
    },
  },
  {
    id: "required-role",
    enabled: true,
    evaluate(soldier, slot) {
      if (!slot.requiredRole) return { pass: true, costDelta: 0 };
      const roles = soldier.roles || [];
      return roles.includes(slot.requiredRole)
        ? { pass: true, costDelta: 0 }
        : { pass: false };
    },
  },
  {
    id: "no-overlap",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      const shifts = ctx.getSoldierShifts(soldier.id);
      const overlaps = shifts.some((s) => !(slot.end <= s.start || slot.start >= s.end));
      return overlaps ? { pass: false } : { pass: true, costDelta: 0 };
    },
  },
  {
    id: "position-rest-window",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      const history = ctx.getSoldierHistory(soldier.id);
      if (!history.length) return { pass: true, costDelta: 0 };

      let lastEnd = -Infinity;
      let minUntil = -Infinity;
      let preferredUntil = -Infinity;

      for (const shift of history) {
        const postRule = ctx.postRulesMap.get(shift.post) || {};
        const minRest = postRule.minRestAfter ?? 4;
        const prefRest = postRule.preferredRestAfter ?? 6;
        lastEnd = Math.max(lastEnd, shift.end);
        minUntil = Math.max(minUntil, shift.end + minRest);
        preferredUntil = Math.max(preferredUntil, shift.end + prefRest);
      }

      preferredUntil += Number(soldier.extraRestHours || 0);

      if (slot.start < minUntil) return { pass: false };

      if (slot.start < preferredUntil) {
        const actualRest = (slot.start - lastEnd).toFixed(1);
        return {
          pass: true,
          costDelta: 600,
          warning: `${soldier.name}: מנוחה ${actualRest} שעות לפני ${slot.post} (פחות מהיעד)`,
        };
      }

      const bonusHours = Math.min(6, slot.start - preferredUntil);
      return { pass: true, costDelta: -(bonusHours * 25) };
    },
  },
  {
    id: "preferred-role",
    enabled: true,
    evaluate(soldier, slot) {
      if (!soldier.preferredType || !slot.postType) return { pass: true, costDelta: 0 };
      return soldier.preferredType === slot.postType
        ? { pass: true, costDelta: 0 }
        : { pass: true, costDelta: 180 };
    },
  },
  {
    id: "same-platoon",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      if (!slot.samePlatoon || !ctx.currentAssignees.length) {
        return { pass: true, costDelta: 0 };
      }
      const firstPlatoon = ctx.currentAssignees[0].platoon;
      if (!firstPlatoon || !soldier.platoon || firstPlatoon === soldier.platoon) {
        return { pass: true, costDelta: 0 };
      }
      return {
        pass: true,
        costDelta: 500,
        warning: `${slot.post}: מחלקות מעורבות (${firstPlatoon} ו-${soldier.platoon})`,
      };
    },
  },
  {
    id: "compensation-penalty",
    enabled: true,
    evaluate(soldier) {
      return { pass: true, costDelta: Number(soldier.compensationPenalty || 0) };
    },
  },
  {
    id: "night-balance",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      const modStart = slot.start % 24;
      if (!(modStart >= 0 && modStart < 6)) return { pass: true, costDelta: 0 };
      return { pass: true, costDelta: ctx.getNightCount(soldier.id) * 120 };
    },
  },
];

// --- 3. מנוע השיבוץ ---
function generateTomorrowSchedule({
  soldiers,
  postRules,
  tomorrowSlots,
  yesterdayShifts,
  rules = DEFAULT_RULES,
}) {
  const postRulesMap = new Map(postRules.map((p) => [p.post, p]));
  const assignedBySoldier = new Map(soldiers.map((s) => [s.id, []]));
  const historyBySoldier = new Map(
    soldiers.map((s) => [s.id, yesterdayShifts.filter((sh) => sh.soldierName === s.name)])
  );
  const nightCountBySoldier = new Map(soldiers.map((s) => [s.id, 0]));

  for (const sh of yesterdayShifts) {
    const mod = sh.start % 24;
    if (mod >= 0 && mod < 6) {
      const s = soldiers.find((x) => x.name === sh.soldierName);
      if (s) nightCountBySoldier.set(s.id, (nightCountBySoldier.get(s.id) || 0) + 1);
    }
  }

  const orderedSlots = [...tomorrowSlots].sort((a, b) => (b.priority || 0) - (a.priority || 0));
  const warnings = [];
  const assignments = [];

  for (const slot of orderedSlots) {
    const currentAssignees = [];
    const count = Number(slot.count || 1);

    for (let i = 0; i < count; i++) {
      let best = null;

      for (const soldier of soldiers) {
        if (currentAssignees.some((x) => x.id === soldier.id)) continue;

        const ctx = {
          postRulesMap,
          currentAssignees,
          getSoldierShifts: (id) => assignedBySoldier.get(id) || [],
          getSoldierHistory: (id) => [
            ...(historyBySoldier.get(id) || []),
            ...(assignedBySoldier.get(id) || []),
          ],
          getNightCount: (id) => nightCountBySoldier.get(id) || 0,
        };

        let rejected = false;
        let cost = 0;
        const slotWarnings = [];

        for (const rule of rules) {
          if (!rule.enabled) continue;
          const res = rule.evaluate(soldier, slot, ctx);
          if (!res.pass) {
            rejected = true;
            break;
          }
          cost += res.costDelta || 0;
          if (res.warning) slotWarnings.push(res.warning);
        }

        if (rejected) continue;
        if (!best || cost < best.cost) {
          best = { soldier, cost, slotWarnings };
        }
      }

      if (best) {
        currentAssignees.push(best.soldier);
        assignedBySoldier.get(best.soldier.id).push({
          post: slot.post,
          start: slot.start,
          end: slot.end,
        });
        const mod = slot.start % 24;
        if (mod >= 0 && mod < 6) {
          nightCountBySoldier.set(best.soldier.id, (nightCountBySoldier.get(best.soldier.id) || 0) + 1);
        }
        warnings.push(...best.slotWarnings);
      } else {
        warnings.push(`חסר כוח אדם לעמדה "${slot.post}" (${slot.start}-${slot.end})`);
      }
    }

    assignments.push({
      ...slot,
      assignees: currentAssignees.map((s) => s.name),
      notes: currentAssignees.length < count ? "לא הושלם איוש" : "",
    });
  }

  return { assignments, warnings: [...new Set(warnings)] };
}

// --- 4. קריאה וכתיבה לאקסל ---
async function readWorkbookData(file) {
  const buf = await file.arrayBuffer();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);

  const rosterSheet = wb.getWorksheet("מצבה");
  const rulesSheet = wb.getWorksheet("כללים");
  const scheduleSheet = wb.getWorksheet("שבצק") || wb.worksheets[0];

  if (!rosterSheet || !rulesSheet) {
    throw new Error('הקובץ חייב לכלול גיליונות בשם "מצבה" ו-"כללים".');
  }

  const soldiers = [];
  rosterSheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const name = cellText(row.getCell(1));
    if (!name) return;

    soldiers.push({
      id: `s_${rowNumber}`,
      name,
      platoon: cellText(row.getCell(2)),
      roles: cellText(row.getCell(3)).split(",").map(normalizeRole).filter(Boolean),
      preferredType: normalizeRole(cellText(row.getCell(4))),
      status: cellText(row.getCell(5)) || "בבסיס",
      leaveAt: parseTomorrowHour(cellText(row.getCell(6))),
      arriveAt: parseTomorrowHour(cellText(row.getCell(7))),
      extraRestHours: Number(cellText(row.getCell(8)) || 0),
      compensationPenalty: Number(cellText(row.getCell(9)) || 0),
    });
  });

  const postRules = [];
  const tomorrowSlots = [];
  rulesSheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const post = cellText(row.getCell(1));
    if (!post) return;

    const rule = {
      post,
      postType: normalizeRole(cellText(row.getCell(2))) || "רגיל",
      range: cellText(row.getCell(3)),
      timeRange: cellText(row.getCell(4)),
      duration: Number(cellText(row.getCell(5)) || 2),
      count: Number(cellText(row.getCell(6)) || 1),
      preferredRestAfter: Number(cellText(row.getCell(7)) || 6),
      minRestAfter: Number(cellText(row.getCell(8)) || 4),
      requiredRole: normalizeRole(cellText(row.getCell(9))),
      samePlatoon: cellText(row.getCell(10)) === "כן",
      priority: Number(cellText(row.getCell(11)) || 5),
    };
    postRules.push(rule);

    const range = parseRange(rule.range);
    const timeParts = rule.timeRange.split("-").map((s) => s.trim());
    if (range && timeParts.length === 2) {
      const startBase = parseHour(timeParts[0], 24);
      const rowsCount = range.endRow - range.startRow + 1;
      for (let i = 0; i < rowsCount; i++) {
        const start = startBase != null ? startBase + i * rule.duration : 24 + i * rule.duration;
        tomorrowSlots.push({
          id: `${post}_${i}`,
          post,
          postType: rule.postType,
          count: rule.count,
          requiredRole: rule.requiredRole,
          samePlatoon: rule.samePlatoon,
          priority: rule.priority,
          start,
          end: start + rule.duration,
          cellRow: range.startRow + i,
          cellCol: range.startCol,
        });
      }
    }
  });

  const yesterdayShifts = [];
  const soldierNames = new Set(soldiers.map((s) => s.name));
  if (scheduleSheet) {
    scheduleSheet.eachRow((row) => {
      const hourVal = parseHour(cellText(row.getCell(1)), 0);
      row.eachCell((cell, colNumber) => {
        if (colNumber === 1) return;
        const val = cellText(cell);
        if (soldierNames.has(val) && hourVal != null) {
          const matchedRule = postRules.find((r) => {
            const rg = parseRange(r.range);
            return rg && colNumber >= rg.startCol && colNumber <= rg.endCol;
          });
          const dur = matchedRule ? matchedRule.duration : 2;
          yesterdayShifts.push({
            soldierName: val,
            post: matchedRule ? matchedRule.post : "כללי",
            start: hourVal,
            end: hourVal + dur,
          });
        }
      });
    });
  }

  return { wb, soldiers, postRules, tomorrowSlots, yesterdayShifts };
}

async function writeScheduleWorkbook(loaded, assignments) {
  const { wb } = loaded;
  const outSheet = wb.getWorksheet("שבצק_מחר") || wb.addWorksheet("שבצק_מחר");

  outSheet.getCell(1, 1).value = "עמדה";
  outSheet.getCell(1, 2).value = "שעת התחלה (מצטבר)";
  outSheet.getCell(1, 3).value = "שעת סיום (מצטבר)";
  outSheet.getCell(1, 4).value = "משובצים";
  outSheet.getCell(1, 5).value = "הערות";

  assignments.forEach((a, idx) => {
    const r = idx + 2;
    outSheet.getCell(r, 1).value = a.post;
    outSheet.getCell(r, 2).value = a.start;
    outSheet.getCell(r, 3).value = a.end;
    outSheet.getCell(r, 4).value = a.assignees.join(", ");
    outSheet.getCell(r, 5).value = a.notes;
  });

  for (const a of assignments) {
    if (a.cellRow && a.cellCol) {
      outSheet.getCell(a.cellRow, a.cellCol).value = a.assignees.join(", ");
    }
  }

  const buffer = await wb.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

async function downloadStarterTemplate() {
  const wb = new ExcelJS.Workbook();

  const roster = wb.addWorksheet("מצבה");
  roster.addRow([
    "שם",
    "מחלקה",
    "תפקידים",
    "תפקיד מועדף",
    "סטטוס",
    "שעת יציאה",
    "שעת הגעה",
    "תוספת מנוחה (שעות)",
    "קנס פיצוי",
  ]);
  roster.addRow(["דני", 1, "לוחם", "רגיל", "בבסיס", "", "", 0, 0]);
  roster.addRow(["יוסי", 1, 'לוחם, מפקד', "פיקוד", "בבסיס", "", "10:00", 0, 0]);
  roster.addRow(["נועה", 2, 'לוחם, חמ"ל', 'חמ"ל', "בבסיס", "14:00", "", 0, 0]);
  roster.addRow(["אורי", 3, "לוחם, מפקד", "פיקוד", "יוצא", "", "", 0, 0]);

  const rules = wb.addWorksheet("כללים");
  rules.addRow([
    "עמדה",
    "סוג",
    "טווח תאים",
    "טווח שעות",
    "אורך (שעות)",
    "כמות",
    "מנוחה מועדפת אחרי",
    "מנוחה מינימלית אחרי",
    "כשירות חובה",
    "אותה מחלקה",
    "עדיפות",
  ]);
  rules.addRow(['חמ"ל', 'חמ"ל', "B2:B3", "00:00-12:00", 6, 1, 12, 8, 'חמ"ל', "לא", 10]);
  rules.addRow(["כרמל", "פיקוד", "C2:C2", "08:00-12:00", 4, 2, 8, 6, "מפקד", "כן", 9]);
  rules.addRow(["כחול", "רגיל", "D2:D5", "00:00-08:00", 2, 1, 6, 4, "לוחם", "לא", 5]);

  wb.addWorksheet("שבצק");

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "shavtzak_template.xlsx";
  a.click();
  URL.revokeObjectURL(url);
}

// --- 5. חיבור לממשק ---
let loadedData = null;
let lastAssignments = null;

const fileInput = document.getElementById("fileInput");
const fileInfo = document.getElementById("fileInfo");
const soldiersCard = document.getElementById("soldiersCard");
const soldiersList = document.getElementById("soldiersList");
const generateBtn = document.getElementById("generateBtn");
const resultCard = document.getElementById("resultCard");
const previewBody = document.querySelector("#previewTable tbody");
const warningsBox = document.getElementById("warningsBox");
const warningsList = document.getElementById("warningsList");
const summaryBadge = document.getElementById("summaryBadge");
const exportBtn = document.getElementById("exportBtn");
const downloadTemplateBtn = document.getElementById("downloadTemplateBtn");

downloadTemplateBtn.addEventListener("click", downloadStarterTemplate);

fileInput.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    loadedData = await readWorkbookData(file);
    fileInfo.textContent = `${file.name} — ${loadedData.soldiers.length} חיילים, ${loadedData.tomorrowSlots.length} משבצות`;
    renderSoldiersEditor(loadedData.soldiers);
    soldiersCard.hidden = false;
    resultCard.hidden = true;
    exportBtn.disabled = true;
  } catch (err) {
    alert(err.message || "שגיאה בקריאת הקובץ");
  }
});

function renderSoldiersEditor(soldiers) {
  soldiersList.innerHTML = "";
  const statuses = ["בבסיס", "יוצא", "גימלים"];

  for (const s of soldiers) {
    const chip = document.createElement("div");
    chip.className = "soldier-chip";

    const info = document.createElement("div");
    info.textContent = `${s.name} (מח' ${s.platoon || "-"})`;

    const controls = document.createElement("div");
    controls.style.display = "flex";
    controls.style.gap = "4px";
    controls.style.alignItems = "center";

    const select = document.createElement("select");
    for (const st of statuses) {
      const opt = document.createElement("option");
      opt.value = st;
      opt.textContent = st;
      if (s.status === st) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener("change", () => {
      s.status = select.value;
    });

    const arriveInput = document.createElement("input");
    arriveInput.type = "time";
    arriveInput.title = "שעת הגעה";
    arriveInput.value = formatHourForInput(s.arriveAt);
    arriveInput.addEventListener("change", () => {
      s.arriveAt = arriveInput.value ? parseTomorrowHour(arriveInput.value) : null;
    });

    const leaveInput = document.createElement("input");
    leaveInput.type = "time";
    leaveInput.title = "שעת יציאה";
    leaveInput.value = formatHourForInput(s.leaveAt);
    leaveInput.addEventListener("change", () => {
      s.leaveAt = leaveInput.value ? parseTomorrowHour(leaveInput.value) : null;
    });

    controls.append(select, arriveInput, leaveInput);
    chip.append(info, controls);
    soldiersList.appendChild(chip);
  }
}

generateBtn.addEventListener("click", () => {
  if (!loadedData) return;
  const { assignments, warnings } = generateTomorrowSchedule({
    soldiers: loadedData.soldiers,
    postRules: loadedData.postRules,
    tomorrowSlots: loadedData.tomorrowSlots,
    yesterdayShifts: loadedData.yesterdayShifts,
  });

  lastAssignments = assignments;
  renderPreview(assignments, warnings);
  resultCard.hidden = false;
  exportBtn.disabled = false;
});

function renderPreview(assignments, warnings) {
  previewBody.innerHTML = "";
  for (const a of assignments) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${a.post}</td>
      <td>${a.start} - ${a.end}</td>
      <td>${a.assignees.join(", ") || "—"}</td>
      <td>${a.notes || ""}</td>
    `;
    previewBody.appendChild(tr);
  }

  summaryBadge.textContent = `${assignments.length} משבצות`;
  if (warnings.length) {
    warningsBox.hidden = false;
    warningsList.innerHTML = warnings.map((w) => `<li>${w}</li>`).join("");
  } else {
    warningsBox.hidden = true;
  }
}

exportBtn.addEventListener("click", async () => {
  if (!loadedData || !lastAssignments) return;
  const blob = await writeScheduleWorkbook(loadedData, lastAssignments);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "shavtzak_tomorrow.xlsx";
  a.click();
  URL.revokeObjectURL(url);
});
