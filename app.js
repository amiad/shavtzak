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
            return rg
