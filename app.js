// --- 1. עזר ונרמול ---
function normalizeRole(val) {
  const s = String(val || "").trim();
  if (s === "חמל" || s === 'חמ"ל') return 'חמ"ל';
  if (s === "חפק" || s === 'חפ"ק') return 'חפ"ק';
  return s;
}

function parseComposition(val) {
  const parts = String(val || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  const map = {};
  for (const p of parts) {
    const [roleRaw, qtyRaw] = p.split(":").map((x) => x.trim());
    const role = normalizeRole(roleRaw);
    const qty = Number(qtyRaw);
    if (role && Number.isFinite(qty) && qty > 0) {
      map[role] = qty;
    }
  }
  return Object.keys(map).length ? map : null;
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
  if (typeof cell.value === "object") {
    if (cell.value.richText) {
      return cell.value.richText.map((r) => r.text).join("").trim();
    }
    if (cell.value.result != null) {
      return String(cell.value.result).trim();
    }
    if (cell.value.text != null) {
      return String(cell.value.text).trim();
    }
  }
  return String(cell.value).trim();
}

function colToNum(col) {
  return String(col || "")
    .toUpperCase()
    .split("")
    .reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
}

function parseRange(rangeStr) {
  const m = String(rangeStr || "").trim().match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i);
  if (!m) return null;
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

function isFullDayPost(postName, duration) {
  const p = normalizeRole(postName);
  return Number(duration) >= 24 || p === "רחפן" || p === "כוננות רחפן" || p === "קצין מוצב";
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
      if (!slot.fullDay && arriveFrom != null && slot.start < arriveFrom) {
        return { pass: false };
      }

      if (!slot.fullDay && soldier.leaveAt != null && slot.end > soldier.leaveAt) {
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
    id: "slot-composition",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      if (!slot.composition) return { pass: true, costDelta: 0 };

      const assigned = ctx.currentAssignees || [];
      const remainingNeeded = { ...slot.composition };

      for (const member of assigned) {
        const roles = member.roles || [];
        const matchedRole = Object.keys(remainingNeeded).find(
          (r) => remainingNeeded[r] > 0 && roles.includes(r)
        );
        if (matchedRole) remainingNeeded[matchedRole] -= 1;
      }

      const roles = soldier.roles || [];
      const fitsNeededRole = Object.entries(remainingNeeded).some(
        ([role, qty]) => qty > 0 && roles.includes(role)
      );
      if (!fitsNeededRole) return { pass: false };

      const needsCommander = (remainingNeeded["מפקד"] || 0) > 0;
      const isCommander = roles.includes("מפקד");
      return {
        pass: true,
        costDelta: needsCommander && isCommander ? -250 : 0,
      };
    },
  },
  {
    id: "no-overlap",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      if (slot.fullDay) return { pass: true, costDelta: 0 };
      const shifts = ctx.getSoldierShifts(soldier.id).filter((s) => !s.fullDay);
      const overlaps = shifts.some((s) => !(slot.end <= s.start || slot.start >= s.end));
      return overlaps ? { pass: false } : { pass: true, costDelta: 0 };
    },
  },
  {
    id: "position-rest-window",
    enabled: true,
    evaluate(soldier, slot, ctx) {
      if (slot.fullDay) return { pass: true, costDelta: 0 };

      const history = ctx.getSoldierHistory(soldier.id).filter((s) => !s.noRestAfter && !s.fullDay);
      if (!history.length) return { pass: true, costDelta: 0 };

      let lastEnd = -Infinity;
      let minUntil = -Infinity;
      let preferredUntil = -Infinity;

      for (const shift of history) {
        const postRule = ctx.postRulesMap.get(shift.post) || {};
        const minRest = postRule.minRestAfter ?? 4;
        const prefRest = postRule.preferredRestAfter ?? 6;
        if (minRest <= 0 && prefRest <= 0) continue;

        lastEnd = Math.max(lastEnd, shift.end);
        minUntil = Math.max(minUntil, shift.end + minRest);
        preferredUntil = Math.max(preferredUntil, shift.end + prefRest);
      }

      if (lastEnd === -Infinity) return { pass: true, costDelta: 0 };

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
      if (slot.fullDay) return { pass: true, costDelta: 0 };
      const modStart = slot.start % 24;
      if (!(modStart >= 0 && modStart < 6)) return { pass: true, costDelta: 0 };
      return { pass: true, costDelta: ctx.getNightCount(soldier.id) * 120 };
    },
  },
];

// --- 3. מנוע השיבוץ ---
function getRemainingComposition(slot, currentAssignees) {
  if (!slot.composition) return null;
  const rem = { ...slot.composition };
  for (const member of currentAssignees) {
    const roles = member.roles || [];
    const matched = Object.keys(rem).find((r) => rem[r] > 0 && roles.includes(r));
    if (matched) rem[matched] -= 1;
  }
  return rem;
}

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
    const isAllEligible = slot.count === "ALL";
    const targetCount = isAllEligible
      ? soldiers.filter((s) => {
          const st = (s.status || "בבסיס").trim();
          if (st === "יוצא" || st === "גימלים" || st === "לא זמין") return false;
          return !slot.requiredRole || (s.roles || []).includes(slot.requiredRole);
        }).length
      : Number(slot.count || 1);

    for (let i = 0; i < targetCount; i++) {
      let best = null;
      const remComp = getRemainingComposition(slot, currentAssignees);
      const needsCommanderNow = Boolean(remComp && (remComp["מפקד"] || 0) > 0);

      const candidates = needsCommanderNow
        ? [
            ...soldiers.filter((s) => (s.roles || []).includes("מפקד")),
            ...soldiers.filter((s) => !(s.roles || []).includes("מפקד")),
          ]
        : soldiers;

      for (const soldier of candidates) {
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
          fullDay: slot.fullDay,
          noRestAfter: slot.noRestAfter,
        });
        const mod = slot.start % 24;
        if (!slot.fullDay && mod >= 0 && mod < 6) {
          nightCountBySoldier.set(best.soldier.id, (nightCountBySoldier.get(best.soldier.id) || 0) + 1);
        }
        warnings.push(...best.slotWarnings);
      } else if (!isAllEligible) {
        warnings.push(`חסר כוח אדם לעמדה "${slot.post}" (${slot.start}-${slot.end})`);
      }
    }

    assignments.push({
      ...slot,
      assignees: currentAssignees.map((s) => s.name),
      notes: !isAllEligible && currentAssignees.length < targetCount ? "לא הושלם איוש" : "",
    });
  }

  return { assignments, warnings: [...new Set(warnings)] };
}

// --- 4. קריאה וכתיבה לאקסל ---
async function readWorkbookData(file) {
  if (!window.ExcelJS) {
    throw new Error("ספריית ExcelJS לא נטענה. בדוק חיבור לאינטרנט או חסימת סקריפטים.");
  }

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
    const post = normalizeRole(cellText(row.getCell(1)));
    if (!post) return;

    const rawCount = cellText(row.getCell(6));
    const isAll = rawCount === "הכול" || rawCount.toLowerCase() === "all" || rawCount === "כל";
    const duration = Number(cellText(row.getCell(5)) || 2);
    const preferredRestAfter = Number(cellText(row.getCell(7)) || 0);
    const minRestAfter = Number(cellText(row.getCell(8)) || 0);
    const fullDay = isFullDayPost(post, duration);
    const noRestAfter = fullDay || (preferredRestAfter === 0 && minRestAfter === 0);

    const rule = {
      post,
      postType: normalizeRole(cellText(row.getCell(2))) || "רגיל",
      range: cellText(row.getCell(3)),
      timeRange: cellText(row.getCell(4)),
      duration,
      count: isAll ? "ALL" : Number(rawCount || 1),
      preferredRestAfter,
      minRestAfter,
      requiredRole: normalizeRole(cellText(row.getCell(9))),
      samePlatoon: cellText(row.getCell(10)) === "כן",
      priority: Number(cellText(row.getCell(11)) || 5),
      composition: parseComposition(cellText(row.getCell(12))),
      fullDay,
      noRestAfter,
    };
    postRules.push(rule);

    const range = parseRange(rule.range);
    if (fullDay) {
      tomorrowSlots.push({
        id: `${post}_full`,
        post,
        postType: rule.postType,
        count: rule.count,
        requiredRole: rule.requiredRole,
        samePlatoon: rule.samePlatoon,
        priority: rule.priority,
        composition: rule.composition,
        fullDay: true,
        noRestAfter: true,
        start: 24,
        end: 48,
        cellRow: range ? range.startRow : null,
        cellCol: range ? range.startCol : null,
      });
      return;
    }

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
          composition: rule.composition,
          fullDay: false,
          noRestAfter: rule.noRestAfter,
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
            fullDay: matchedRule ? matchedRule.fullDay : false,
            noRestAfter: matchedRule ? matchedRule.noRestAfter : false,
          });
        }
      });
    });
  }

  return { wb, soldiers, postRules, tomorrowSlots, yesterdayShifts };
}

function cloneSheetLayout(sourceSheet, targetSheet) {
  sourceSheet.columns.forEach((col, idx) => {
    if (col && col.width) {
      targetSheet.getColumn(idx + 1).width = col.width;
    }
  });

  sourceSheet.eachRow({ includeEmpty: true }, (srcRow, rowNumber) => {
    const dstRow = targetSheet.getRow(rowNumber);
    dstRow.height = srcRow.height;

    srcRow.eachCell({ includeEmpty: true }, (srcCell, colNumber) => {
      const dstCell = dstRow.getCell(colNumber);
      dstCell.value = srcCell.value;
      if (srcCell.style) {
        try {
          dstCell.style = JSON.parse(JSON.stringify(srcCell.style));
        } catch (_) {}
      }
    });
  });

  const merges = sourceSheet.model?.merges || [];
  for (const mergeRange of merges) {
    try {
      targetSheet.mergeCells(mergeRange);
    } catch (_) {}
  }
}

function getMergeAnchorMap(sheet) {
  const anchorMap = new Map();
  const merges = sheet.model?.merges || [];

  for (const ref of merges) {
    const m = String(ref).match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i);
    if (!m) continue;
    const r1 = Number(m[2]);
    const c1 = colToNum(m[1]);
    const r2 = Number(m[4]);
    const c2 = colToNum(m[3]);

    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        anchorMap.set(`${r},${c}`, { row: r1, col: c1 });
      }
    }
  }
  return anchorMap;
}

function writeAnchoredCell(sheet, anchorMap, row, col, value, templateSheet) {
  const anchor = anchorMap.get(`${row},${col}`) || { row, col };
  const cell = sheet.getCell(anchor.row, anchor.col);
  const tpl = templateSheet?.getCell(anchor.row, anchor.col);
  cell.value = value;
  if (tpl?.style) {
    try {
      cell.style = JSON.parse(JSON.stringify(tpl.style));
    } catch (_) {}
  }
}

async function writeScheduleWorkbook(loaded, assignments) {
  const { wb, postRules } = loaded;
  const sourceSheet = wb.getWorksheet("שבצק") || wb.worksheets[0];

  const existingOut = wb.getWorksheet("שבצק_מחר");
  if (existingOut) {
    try {
      wb.removeWorksheet(existingOut.id);
    } catch (_) {}
  }

  const outSheet = wb.addWorksheet("שבצק_מחר", {
    views: sourceSheet?.views
      ? JSON.parse(JSON.stringify(sourceSheet.views))
      : [{ rightToLeft: true }],
  });

  if (sourceSheet) {
    cloneSheetLayout(sourceSheet, outSheet);
  }

  const anchorMap = getMergeAnchorMap(outSheet);

  for (const rule of postRules) {
    const rg = parseRange(rule.range);
    if (!rg) continue;
    const isSplitBlock = rule.post === 'חמ"ל' || rule.post === "פטרול לילה";

    for (let r = rg.startRow; r <= rg.endRow; r++) {
      for (let c = rg.startCol; c <= rg.endCol; c++) {
        if (isSplitBlock && c === rg.startCol) continue;
        const anchor = anchorMap.get(`${r},${c}`);
        if (anchor && (anchor.row !== r || anchor.col !== c)) continue;
        outSheet.getCell(r, c).value = null;
      }
    }
  }

  const byPost = new Map();
  for (const a of assignments) {
    if (!byPost.has(a.post)) byPost.set(a.post, []);
    byPost.get(a.post).push(a);
  }

  for (const rule of postRules) {
    const rg = parseRange(rule.range);
    if (!rg) continue;
    const slots = byPost.get(rule.post) || [];
    if (!slots.length) continue;

    if (rule.count === "ALL") {
      const names = slots[0]?.assignees || [];
      let idx = 0;
      for (let r = rg.startRow; r <= rg.endRow && idx < names.length; r++) {
        for (let c = rg.startCol; c <= rg.endCol && idx < names.length; c++) {
          writeAnchoredCell(outSheet, anchorMap, r, c, names[idx++], sourceSheet);
        }
      }
      continue;
    }

    if (rule.fullDay && slots.length === 1) {
      writeAnchoredCell(
        outSheet,
        anchorMap,
        rg.startRow,
        rg.startCol,
        slots[0].assignees.join(", "),
        sourceSheet
      );
      continue;
    }

    const rowsCount = rg.endRow - rg.startRow + 1;
    for (let i = 0; i < rowsCount && i < slots.length; i++) {
      const r = rg.startRow + i;
      const targetCol =
        rule.post === 'חמ"ל' || rule.post === "פטרול לילה"
          ? Math.min(rg.endCol, rg.startCol + 1)
          : rg.startCol;
      writeAnchoredCell(outSheet, anchorMap, r, targetCol, slots[i].assignees.join(", "), sourceSheet);
    }
  }

  const oldWarn = wb.getWorksheet("אזהרות_מחר");
  if (oldWarn) {
    try {
      wb.removeWorksheet(oldWarn.id);
    } catch (_) {}
  }
  const warnings = assignments.filter((a) => a.notes);
  if (warnings.length) {
    const warnSheet = wb.addWorksheet("אזהרות_מחר");
    warnSheet.views = [{ rightToLeft: true }];
    warnSheet.addRow(["עמדה", "שעות", "הערה"]);
    for (const a of warnings) {
      warnSheet.addRow([a.post, a.fullDay ? "כל היום" : `${a.start}-${a.end}`, a.notes]);
    }
  }

  const buffer = await wb.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

async function downloadStarterTemplate() {
  if (!window.ExcelJS) {
    alert("ספריית ExcelJS לא נטענה.");
    return;
  }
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
  roster.addRow(["יוסי", 1, "לוחם, מפקד", "פיקוד", "בבסיס", "", "10:00", 0, 0]);
  roster.addRow(["נועה", 2, 'לוחם, חמ"ל', 'חמ"ל', "בבסיס", "14:00", "", 0, 0]);
  roster.addRow(["אורי", 3, 'לוחם, חפ"ק', "פיקוד", "בבסיס", "", "", 0, 0]);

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
    "הרכב נדרש",
  ]);
  rules.addRow(["כחול", "רגיל", "B4:B15", "22:00-20:00", 2, 1, 6, 4, "לוחם", "לא", 5, ""]);
  rules.addRow(["כרמל", "רגיל", "F4:F8", "0", 24, 4, 0, 0, "", "כן", 9, "מפקד:1, לוחם:3"]);
  rules.addRow(['חפ"ק', "פיקוד", "G4:G6", "0", 24, "הכול", 0, 0, 'חפ"ק', "לא", 9, ""]);
  rules.addRow(["קצין מוצב", "פיקוד", "H4:H4", "22:00-00:00", 24, 1, 0, 0, "מפקד", "לא", 10, ""]);
  rules.addRow(["כוננות רחפן", "רחפן", "H6:H7", "02:00-06:00", 24, 1, 0, 0, "רחפן", "לא", 9, ""]);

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
function initApp() {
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

  if (!fileInput) {
    console.error("לא נמצא אלמנט fileInput ב-DOM");
    return;
  }

  downloadTemplateBtn?.addEventListener("click", downloadStarterTemplate);

  fileInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (fileInfo) fileInfo.textContent = `טוען את ${file.name}...`;
    console.log("נבחר קובץ:", file.name);

    try {
      loadedData = await readWorkbookData(file);
      if (fileInfo) {
        fileInfo.textContent = `${file.name} — ${loadedData.soldiers.length} חיילים, ${loadedData.tomorrowSlots.length} משבצות`;
      }
      renderSoldiersEditor(loadedData.soldiers);
      if (soldiersCard) soldiersCard.hidden = false;
      if (resultCard) resultCard.hidden = true;
      if (exportBtn) exportBtn.disabled = true;
    } catch (err) {
      console.error("שגיאה בקריאת הקובץ:", err);
      if (fileInfo) fileInfo.textContent = `שגיאה: ${err.message || "קריאת הקובץ נכשלה"}`;
      alert(err.message || "שגיאה בקריאת הקובץ");
    } finally {
      e.target.value = "";
    }
  });

  function renderSoldiersEditor(soldiers) {
    if (!soldiersList) return;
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

  generateBtn?.addEventListener("click", () => {
    if (!loadedData) return;
    const { assignments, warnings } = generateTomorrowSchedule({
      soldiers: loadedData.soldiers,
      postRules: loadedData.postRules,
      tomorrowSlots: loadedData.tomorrowSlots,
      yesterdayShifts: loadedData.yesterdayShifts,
    });

    lastAssignments = assignments;
    renderPreview(assignments, warnings);
    if (resultCard) resultCard.hidden = false;
    if (exportBtn) exportBtn.disabled = false;
  });

  function renderPreview(assignments, warnings) {
    if (!previewBody) return;
    previewBody.innerHTML = "";
    for (const a of assignments) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${a.post}</td>
        <td>${a.fullDay ? "כל היום" : `${a.start} - ${a.end}`}</td>
        <td>${a.assignees.join(", ") || "—"}</td>
        <td>${a.notes || ""}</td>
      `;
      previewBody.appendChild(tr);
    }

    if (summaryBadge) summaryBadge.textContent = `${assignments.length} משבצות`;
    if (warningsBox && warningsList) {
      if (warnings.length) {
        warningsBox.hidden = false;
        warningsList.innerHTML = warnings.map((w) => `<li>${w}</li>`).join("");
      } else {
        warningsBox.hidden = true;
      }
    }
  }

  exportBtn?.addEventListener("click", async () => {
    if (!loadedData || !lastAssignments) return;
    try {
      const blob = await writeScheduleWorkbook(loadedData, lastAssignments);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "shavtzak_tomorrow.xlsx";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("שגיאה בייצוא הקובץ:", err);
      alert(err.message || "ייצוא הקובץ נכשל");
    }
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initApp);
} else {
  initApp();
}
