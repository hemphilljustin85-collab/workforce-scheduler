// Improves a generated schedule by trading shifts until the month is as fair as
// it can be under every rule at once.
//
// Auto Generate builds a first draft one day at a time. This pass then tries
// thousands of small changes that keep coverage intact:
//   - two people trade their shifts on the same day (opener ↔ closer, work ↔ off);
//   - two people trade on two days of the same week (e.g. a Saturday off for a
//     Tuesday off), so both keep their hours;
//   - one person moves a shift to another day of their week (moves a day off).
// A change is kept when it lowers the total "cost" below. Hard rules (coverage,
// position minimums, availability, approved days off, shift-day limits) cost so
// much that they're never traded away for fairness.

export type OptimizeDay = { offset: number; weekday: number; weekIndex: number; inMonth: boolean };
export type OptimizeEmployee = { id: string; isManager: boolean };
export type Grid = Record<string, Record<string, string>>;

export type MonthlyTarget = { employeeId: string | null; role: "open" | "close"; weekday: number; count: number };

export type OptimizeInput = {
  employees: OptimizeEmployee[];
  days: OptimizeDay[];
  grid: Grid;
  /** Cells that may change (generated weeks; not PTO, holidays, approved days off or required shifts). */
  editable: (employeeId: string, offset: number) => boolean;
  /** Whether this person may work this day at all (availability, approved days off). */
  canWork: (employeeId: string, offset: number) => boolean;
  /** Whether a shift may be used on this day (shift-day limits). */
  allowedOn: (offset: number, code: string) => boolean;
  isOpener: (code: string) => boolean;
  isCloser: (code: string) => boolean;
  isWorking: (code: string) => boolean;
  hoursFor: (code: string, offset: number) => number;
  isHoliday: (offset: number) => boolean;
  /** Openers / closers needed that day (never fewer than the draft has, up to the rule). */
  openersNeeded: (offset: number) => number;
  closersNeeded: (offset: number) => number;
  /** Position requirements not met that day for these openers/closers (0 = all met). */
  positionShortfall: (offset: number, openerIds: string[], closerIds: string[]) => number;
  targetHours: number;
  saturdayOffGoal: number;
  managerSaturdayGoal: number;
  preferredOff: (employeeId: string, weekIndex: number) => Set<number>;
  avoidClosing: (employeeId: string, weekIndex: number) => Set<number>;
  closingPattern: (employeeId: string) => "Together" | "Apart" | null;
  preferredRole: (employeeId: string) => "open" | "close" | null;
  monthlyTargets: MonthlyTarget[];
  /** Opens/closes already worked earlier (e.g. last month), to even out over time. */
  history?: Record<string, { opens: number; closes: number }>;
  /** Milliseconds to spend (longer only if fewer than minIterations trades were tried). */
  timeBudgetMs?: number;
  minIterations?: number;
  extraBudgetMs?: number;
  seed?: number;
};

export type OptimizeResult = { grid: Grid; before: number; after: number; changes: number; breakdown: Record<string, number> };

// Weights: how much each kind of unfairness or broken preference "costs".
const W = {
  coverage: 5000,
  position: 4000,
  cannotWork: 10000,
  notAllowed: 10000,
  hoursPerHour: 120,
  saturdayMissing: 900,
  saturdaySpread: 60,
  managerSaturday: 150,
  preferredOff: 120,
  avoidClosing: 200,
  monthlyTarget: 70,
  monthlyAvoid: 250,
  // Closes within one week: more than a fair share (e.g. 4 closes while others have 0–1).
  weeklyCloseOver: 160,
  weeklyCloseUnder: 50,
  closeSpread: 14,
  openSpread: 8,
  weekdayCloseSpread: 10,
  pattern: 70,
  preferredRole: 6,
  clopen: 4,
};

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sumSquares = (values: number[]) => {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
};

function cached2<A extends string | number, B extends string | number, T>(fn: (a: A, b: B) => T) {
  const store = new Map<string, T>();
  return (a: A, b: B) => {
    const key = `${a}|${b}`;
    let value = store.get(key);
    if (value === undefined && !store.has(key)) {
      value = fn(a, b);
      store.set(key, value);
    }
    return value as T;
  };
}

/** Precomputed lookups so scoring stays fast inside the search loop. */
function prepare(input: OptimizeInput) {
  const cache = new WeakMap<OptimizeInput, ReturnType<typeof build>>();
  function build() {
    const ids = input.employees.map((employee) => employee.id);
    const weeks = [...new Set(input.days.map((day) => day.weekIndex))];
    const weekDays = new Map(weeks.map((week) => [week, input.days.filter((day) => day.weekIndex === week)]));
    const nextDay = new Map(input.days.map((day) => [day.offset, input.days.find((other) => other.offset === day.offset + 1)]));
    const editableDays = new Set(input.days.filter((day) => ids.some((id) => input.editable(id, day.offset))).map((day) => day.offset));
    const memo = <T,>(fn: (id: string, week: number) => T) => {
      const store = new Map<string, T>();
      return (id: string, week: number) => {
        const key = `${id}|${week}`;
        if (!store.has(key)) store.set(key, fn(id, week));
        return store.get(key)!;
      };
    };
    return {
      ids,
      weeks,
      weekDays,
      nextDay,
      editableDays,
      preferredOff: memo(input.preferredOff),
      avoidClosing: memo(input.avoidClosing),
      pattern: new Map(ids.map((id) => [id, input.closingPattern(id)])),
      role: new Map(ids.map((id) => [id, input.preferredRole(id)])),
      openersNeeded: new Map(input.days.map((day) => [day.offset, input.openersNeeded(day.offset)])),
      closersNeeded: new Map(input.days.map((day) => [day.offset, input.closersNeeded(day.offset)])),
      holiday: new Map(input.days.map((day) => [day.offset, input.isHoliday(day.offset)])),
      canWork: cached2((id: string, offset: number) => input.canWork(id, offset)),
      allowedOn: cached2((offset: number, value: string) => input.allowedOn(offset, value)),
      hoursFor: cached2((value: string, offset: number) => input.hoursFor(value, offset)),
    };
  }
  return () => {
    if (!cache.has(input)) cache.set(input, build());
    return cache.get(input)!;
  };
}
const prepared = new WeakMap<OptimizeInput, ReturnType<ReturnType<typeof prepare>>>();
function lookups(input: OptimizeInput) {
  if (!prepared.has(input)) prepared.set(input, prepare(input)());
  return prepared.get(input)!;
}

export function scoreSchedule(input: OptimizeInput, grid: Grid): { total: number; parts: Record<string, number> } {
  const { employees, days } = input;
  const L = lookups(input);
  const parts: Record<string, number> = {};
  const addCost = (name: string, value: number) => {
    if (value) parts[name] = (parts[name] ?? 0) + value;
  };
  const code = (id: string, offset: number) => grid[id]?.[String(offset)] ?? "OFF";
  const ids = L.ids;
  const editableDays = L.editableDays;
  const weeks = L.weeks;
  const isHoliday = (offset: number) => L.holiday.get(offset) ?? false;

  // --- per day: coverage, positions, hard limits
  for (const day of days) {
    if (!editableDays.has(day.offset) || isHoliday(day.offset)) continue;
    const openers = ids.filter((id) => input.isOpener(code(id, day.offset)));
    const closers = ids.filter((id) => input.isCloser(code(id, day.offset)));
    addCost("coverage", W.coverage * (Math.max(0, (L.openersNeeded.get(day.offset) ?? 0) - openers.length) + Math.max(0, (L.closersNeeded.get(day.offset) ?? 0) - closers.length)));
    addCost("position", W.position * input.positionShortfall(day.offset, openers, closers));
    for (const id of ids) {
      const value = code(id, day.offset);
      if (!input.isWorking(value)) continue;
      if (!L.canWork(id, day.offset)) addCost("cannotWork", W.cannotWork);
      if (!L.allowedOn(day.offset, value)) addCost("notAllowed", W.notAllowed);
    }
    // Close then open the next morning.
    const next = L.nextDay.get(day.offset);
    if (next) for (const id of ids) if (input.isCloser(code(id, day.offset)) && input.isOpener(code(id, next.offset))) addCost("clopen", W.clopen);
  }

  // --- per person per week: hours, preferred days off, avoid closing, pattern
  for (const week of weeks) {
    const weekDays = L.weekDays.get(week)!;
    if (!weekDays.some((day) => editableDays.has(day.offset))) continue;
    for (const id of ids) {
      const hours = weekDays.reduce((sum, day) => sum + L.hoursFor(code(id, day.offset), day.offset), 0);
      addCost("hours", W.hoursPerHour * Math.max(0, Math.abs(hours - input.targetHours) - 1));

      const preferred = L.preferredOff(id, week);
      const worksPreferred = weekDays.some((day) => preferred.has(day.weekday) && !isHoliday(day.offset) && input.isWorking(code(id, day.offset)));
      if (preferred.size > 0 && worksPreferred) {
        for (const day of weekDays) {
          if (day.weekday < 5 && !preferred.has(day.weekday) && !isHoliday(day.offset) && code(id, day.offset) === "OFF") addCost("preferredOff", W.preferredOff);
        }
      }

      const avoid = L.avoidClosing(id, week);
      for (const day of weekDays) if (avoid.has(day.weekday) && input.isCloser(code(id, day.offset))) addCost("avoidClosing", W.avoidClosing);

      const pattern = L.pattern.get(id);
      if (pattern) {
        const closeDays = weekDays.filter((day) => input.isCloser(code(id, day.offset))).map((day) => day.weekday);
        let runs = 0;
        let adjacent = 0;
        closeDays.forEach((weekday, index) => {
          if (index === 0 || closeDays[index - 1] !== weekday - 1) runs += 1;
          else adjacent += 1;
        });
        if (pattern === "Together" && closeDays.length > 1) addCost("pattern", W.pattern * (runs - 1));
        if (pattern === "Apart") addCost("pattern", W.pattern * adjacent);
      }

      const role = L.role.get(id);
      if (role) for (const day of weekDays) {
        const value = code(id, day.offset);
        if ((role === "open" && input.isCloser(value)) || (role === "close" && input.isOpener(value))) addCost("preferredRole", W.preferredRole);
      }
    }
  }

  // --- per week: closes shared fairly among the people working that week.
  // Without this, only the month's totals were compared, so one person could
  // close 4 times in a week and 0 the next and still look "even".
  for (const week of weeks) {
    const weekDays = L.weekDays.get(week)!;
    if (!weekDays.some((day) => editableDays.has(day.offset))) continue;
    const worked = ids.map((id) => weekDays.filter((day) => input.isWorking(code(id, day.offset))).length);
    const closed = ids.map((id) => weekDays.filter((day) => input.isCloser(code(id, day.offset))).length);
    const totalWorked = worked.reduce((sum, value) => sum + value, 0);
    const totalCloses = closed.reduce((sum, value) => sum + value, 0);
    if (totalWorked === 0 || totalCloses === 0) continue;
    ids.forEach((_, index) => {
      const share = (totalCloses * worked[index]) / totalWorked;
      const over = Math.max(0, closed[index] - Math.ceil(share - 1e-9));
      const under = Math.max(0, Math.floor(share + 1e-9) - closed[index]);
      addCost("weeklyClose", W.weeklyCloseOver * over * over + W.weeklyCloseUnder * under * under);
    });
  }

  // --- month: Saturdays off, manager Saturdays, fairness, monthly amounts
  const monthDays = days.filter((day) => day.inMonth);
  const saturdays = monthDays.filter((day) => day.weekday === 5 && !isHoliday(day.offset));
  const saturdaysOff = ids.map((id) => saturdays.filter((day) => !input.isWorking(code(id, day.offset))).length);
  if (saturdays.length > 0) {
    addCost("saturdayMissing", W.saturdayMissing * saturdaysOff.reduce((sum, count) => sum + Math.max(0, Math.min(input.saturdayOffGoal, saturdays.length) - count), 0));
    addCost("saturdaySpread", W.saturdaySpread * sumSquares(saturdaysOff));
  }
  const managers = employees.filter((employee) => employee.isManager).map((employee) => employee.id);
  // A manager's own Saturday off (worth more) can still win over this.
  const managerNeed = Math.min(input.managerSaturdayGoal, managers.length);
  for (const day of saturdays) {
    if (!editableDays.has(day.offset)) continue;
    const working = managers.filter((id) => input.isWorking(code(id, day.offset))).length;
    addCost("managerSaturday", W.managerSaturday * Math.max(0, managerNeed - working));
  }

  const history = input.history ?? {};
  const closes = ids.map((id) => monthDays.filter((day) => input.isCloser(code(id, day.offset))).length + (history[id]?.closes ?? 0) * 0.5);
  const opens = ids.map((id) => monthDays.filter((day) => input.isOpener(code(id, day.offset))).length + (history[id]?.opens ?? 0) * 0.5);
  addCost("closeSpread", W.closeSpread * sumSquares(closes));
  addCost("openSpread", W.openSpread * sumSquares(opens));
  for (let weekday = 0; weekday < 6; weekday += 1) {
    const perPerson = ids.map((id) => monthDays.filter((day) => day.weekday === weekday && input.isCloser(code(id, day.offset))).length);
    addCost("weekdayCloseSpread", W.weekdayCloseSpread * sumSquares(perPerson));
  }

  for (const role of ["open", "close"] as const) {
    const isRole = role === "open" ? input.isOpener : input.isCloser;
    for (let weekday = 0; weekday < 6; weekday += 1) {
      const counts = new Map(ids.map((id) => [id, monthDays.filter((day) => day.weekday === weekday && isRole(code(id, day.offset))).length]));
      const share = [...counts.values()].reduce((sum, count) => sum + count, 0) / Math.max(ids.length, 1);
      for (const id of ids) {
        const target =
          input.monthlyTargets.find((item) => item.employeeId === id && item.role === role && item.weekday === weekday) ??
          input.monthlyTargets.find((item) => item.employeeId === null && item.role === role && item.weekday === weekday);
        if (!target) continue;
        // Their own "prefers not to close on" wins over a store-wide amount.
        if (role === "close" && target.employeeId === null && weeks.some((week) => L.avoidClosing(id, week).has(weekday))) continue;
        const count = counts.get(id)!;
        if (target.count === 0) {
          addCost("monthlyAvoid", W.monthlyAvoid * count);
          continue;
        }
        const low = Math.min(target.count, Math.floor(share));
        const high = Math.max(target.count, Math.ceil(share));
        addCost("monthlyTarget", W.monthlyTarget * (Math.max(0, low - count) + Math.max(0, count - high)));
      }
    }
  }

  const total = Object.values(parts).reduce((sum, value) => sum + value, 0);
  return { total, parts };
}

export function optimizeSchedule(input: OptimizeInput): OptimizeResult {
  const random = mulberry32(input.seed ?? 12345);
  const ids = input.employees.map((employee) => employee.id);
  const grid: Grid = Object.fromEntries(ids.map((id) => [id, { ...(input.grid[id] ?? {}) }]));
  const editableDays = input.days.filter((day) => !input.isHoliday(day.offset) && ids.filter((id) => input.editable(id, day.offset)).length >= 1);
  const start = scoreSchedule(input, grid);
  if (editableDays.length === 0 || ids.length < 2) return { grid, before: start.total, after: start.total, changes: 0, breakdown: start.parts };

  const weeksOf = new Map<number, typeof editableDays>();
  editableDays.forEach((day) => weeksOf.set(day.weekIndex, [...(weeksOf.get(day.weekIndex) ?? []), day]));
  const get = (id: string, offset: number) => grid[id][String(offset)] ?? "OFF";
  const set = (id: string, offset: number, value: string) => {
    grid[id][String(offset)] = value;
  };
  const pick = <T,>(list: T[]) => list[Math.floor(random() * list.length)];

  let current = start.total;
  let best = start.total;
  let bestGrid: Grid = Object.fromEntries(ids.map((id) => [id, { ...grid[id] }]));
  let changes = 0;
  const deadline = Date.now() + (input.timeBudgetMs ?? 1200);
  // Slower devices (phones) get through far fewer trades in the same time, so
  // keep going until a minimum number have been tried (within a hard limit).
  const minIterations = input.minIterations ?? 20000;
  const hardDeadline = deadline + (input.extraBudgetMs ?? 4000);
  let temperature = 40;
  let iterations = 0;

  while (iterations < 200000) {
    const now = Date.now();
    if (now >= deadline && (iterations >= minIterations || now >= hardDeadline)) break;
    iterations += 1;
    if (iterations % 500 === 0) temperature *= 0.9;
    const kind = random();
    const edits: Array<[string, number, string]> = [];

    if (kind < 0.45) {
      // Two people trade shifts on one day.
      const day = pick(editableDays);
      const a = pick(ids);
      const b = pick(ids);
      if (a === b || !input.editable(a, day.offset) || !input.editable(b, day.offset)) continue;
      const codeA = get(a, day.offset);
      const codeB = get(b, day.offset);
      if (codeA === codeB) continue;
      edits.push([a, day.offset, codeB], [b, day.offset, codeA]);
    } else if (kind < 0.8) {
      // Two people trade on two days of the same week.
      const week = pick([...weeksOf.keys()]);
      const weekDays = weeksOf.get(week)!;
      if (weekDays.length < 2) continue;
      const d1 = pick(weekDays);
      const d2 = pick(weekDays);
      const a = pick(ids);
      const b = pick(ids);
      if (d1 === d2 || a === b) continue;
      if (![a, b].every((id) => input.editable(id, d1.offset) && input.editable(id, d2.offset))) continue;
      const a1 = get(a, d1.offset), b1 = get(b, d1.offset), a2 = get(a, d2.offset), b2 = get(b, d2.offset);
      if (a1 === b1 && a2 === b2) continue;
      edits.push([a, d1.offset, b1], [b, d1.offset, a1], [a, d2.offset, b2], [b, d2.offset, a2]);
    } else {
      // One person moves a shift to another day of the week.
      const week = pick([...weeksOf.keys()]);
      const weekDays = weeksOf.get(week)!;
      if (weekDays.length < 2) continue;
      const d1 = pick(weekDays);
      const d2 = pick(weekDays);
      const a = pick(ids);
      if (d1 === d2 || !input.editable(a, d1.offset) || !input.editable(a, d2.offset)) continue;
      const c1 = get(a, d1.offset), c2 = get(a, d2.offset);
      if (c1 === c2) continue;
      edits.push([a, d1.offset, c2], [a, d2.offset, c1]);
    }

    // Quick hard-rule screen before scoring.
    const fast = lookups(input);
    if (edits.some(([id, offset, value]) => input.isWorking(value) && (!fast.canWork(id, offset) || !fast.allowedOn(offset, value)))) continue;

    const previous = edits.map(([id, offset]) => [id, offset, get(id, offset)] as [string, number, string]);
    edits.forEach(([id, offset, value]) => set(id, offset, value));
    const next = scoreSchedule(input, grid).total;
    const delta = next - current;
    if (delta < 0 || (delta < temperature && delta > 0 && random() < Math.exp(-delta / Math.max(temperature, 1e-6)) * 0.3)) {
      current = next;
      changes += 1;
      if (current < best) {
        best = current;
        bestGrid = Object.fromEntries(ids.map((id) => [id, { ...grid[id] }]));
      }
    } else {
      previous.forEach(([id, offset, value]) => set(id, offset, value));
    }
  }

  // Return the best schedule seen (never worse than the draft).
  const end = scoreSchedule(input, bestGrid);
  return { grid: bestGrid, before: start.total, after: end.total, changes, breakdown: { ...end.parts, iterations } };
}
