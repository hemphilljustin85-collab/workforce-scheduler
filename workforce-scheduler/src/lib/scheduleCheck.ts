import { closingPrefsFor } from "./closingPrefs";
import { appliesOn, meets, requirementsFromRules, unmetMessage } from "./positionRequirements";

// Live schedule check: looks over the schedule on screen (after Auto Generate
// or any manual change) and lists anything that needs a manager's attention.

export type CheckDay = {
  name: string;
  /** 0 = Monday ... 5 = Saturday. */
  weekday: number;
  offset: number;
  date: string;
  weekIndex: number;
  inMonth: boolean;
};

export type CheckSeverity = "problem" | "heads-up";

export type CheckIssue = {
  id: string;
  /** Stable identity (no counts), so a fix can tell whether the issue is gone. */
  key: string;
  severity: CheckSeverity;
  category: string;
  message: string;
  /** Days (grid offsets) a Fix may change; no Fix is offered when empty. */
  scopeDays: number[];
  employeeId?: string;
  /** Day the issue is about (grid offset). */
  offset?: number;
};

type RuleLike = {
  rule_type: string;
  rule_value: string;
  employee_id: string | null;
  start_date: string | null;
  end_date: string | null;
};

export type CheckInput = {
  employees: Array<{ id: string; employee_name: string; position?: string | null }>;
  days: CheckDay[];
  weekStarts: string[];
  grid: Record<string, Record<string, string>>;
  rules: {
    openersPerDay: number;
    closersPerDay: number;
    targetHours: number;
    daysOffPerWeek: number;
    saturdayOffGoal: number;
  };
  savedRules: RuleLike[];
  isOpener: (code: string) => boolean;
  isCloser: (code: string) => boolean;
  isWorking: (code: string) => boolean;
  hoursFor: (code: string, offset: number) => number;
  /** Start and end times ("HH:MM") of a shift on a day; null for days off. */
  timesFor: (code: string, offset: number) => { start: string | null; end: string | null };
  holidayFor: (offset: number) => { name: string; mode: "closed" | "short" } | undefined;
  /** First of the month in Month view ("YYYY-MM-01"); null in Week view. */
  month: string | null;
};

const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Weekdays (0 = Monday) someone prefers off, from preferred_day_off rules:
 * their own rules, or else the store-wide ones (no employee). Values can list
 * several days ("Tuesday, Wednesday") and use short names ("Tue").
 */
export function preferredDaysOffFor(rules: RuleLike[], employeeId: string, weekStart: string): Set<number> {
  const weekEnd = addDays(weekStart, 5);
  const applies = (rule: RuleLike) =>
    rule.rule_type === "preferred_day_off" &&
    (!rule.start_date || rule.start_date <= weekEnd) &&
    (!rule.end_date || rule.end_date >= weekStart);
  const toDays = (list: RuleLike[]) => {
    const result = new Set<number>();
    for (const rule of list) {
      for (const part of rule.rule_value.split(/[,|/]|\band\b/)) {
        const text = part.trim().toLowerCase().replace(/\.$/, "");
        if (text.length < 3) continue;
        const index = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase().startsWith(text));
        if (index >= 0) result.add(index);
      }
    }
    return result;
  };
  const own = toDays(rules.filter((rule) => applies(rule) && rule.employee_id === employeeId));
  return own.size > 0 ? own : toDays(rules.filter((rule) => applies(rule) && !rule.employee_id));
}

/** Order categories are shown in. */
export const CHECK_CATEGORIES = ["Not started", "Coverage", "Position rules", "Rules", "Days off", "Saturdays off", "Hours", "Short rest", "Preferences", "Fairness", "Monthly amounts"];

/** Someone this far from what most people got this month is flagged. */
export const FAIRNESS_GAP = 2;

/** The middle value (what "most people" got), rounded to a whole number. */
function typical(values: number[]) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

/** Less rest than this between one shift's end and the next day's start is flagged. */
export const MIN_REST_HOURS = 10;

function minutes(time: string | null) {
  if (!time) return null;
  const [hours, mins] = time.split(":").map(Number);
  return Number.isFinite(hours) ? hours * 60 + (mins || 0) : null;
}

function parseDate(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function addDays(value: string, count: number) {
  const date = parseDate(value);
  date.setDate(date.getDate() + count);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function shortDate(value: string) {
  return parseDate(value).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function dayLabel(day: CheckDay) {
  return `${day.name.slice(0, 3)} ${shortDate(day.date)}`;
}

function weekdayIndex(value: string) {
  const index = WEEKDAY_NAMES.findIndex((name) => name.toLowerCase() === value.trim().toLowerCase());
  return index >= 0 ? index : null;
}

function appliesToWeek(rule: RuleLike, weekStart: string) {
  const weekEnd = addDays(weekStart, 5);
  if (rule.start_date && rule.start_date > weekEnd) return false;
  if (rule.end_date && rule.end_date < weekStart) return false;
  return true;
}

function parseShiftDays(value: string) {
  const [shift, dayValues] = value.split("|");
  if (!shift || !dayValues) return null;
  const days = dayValues.split(",").map(weekdayIndex).filter((day): day is number => day !== null);
  return days.length ? { shift: shift.trim(), days } : null;
}

export function checkSchedule(input: CheckInput): CheckIssue[] {
  const { employees, weekStarts, grid, rules, savedRules } = input;
  const issues: CheckIssue[] = [];
  const add = (issue: Omit<CheckIssue, "id">) =>
    issues.push({ ...issue, id: `${issue.key}|${issues.length}` });
  const codeAt = (employeeId: string, offset: number) => grid[employeeId]?.[String(offset)] ?? "OFF";
  const weekLabel = (weekIndex: number) => `the week of ${shortDate(weekStarts[weekIndex])}`;

  // A week with no shifts at all hasn't been built yet: note it once and skip
  // its other checks, so an empty week doesn't fill the list.
  const notStarted = new Set(
    weekStarts
      .map((_, weekIndex) => weekIndex)
      .filter((weekIndex) =>
        input.days
          .filter((day) => day.weekIndex === weekIndex)
          .every((day) => employees.every((employee) => !input.isWorking(codeAt(employee.id, day.offset)))),
      ),
  );
  for (const weekIndex of notStarted) {
    add({
      severity: "heads-up",
      category: "Not started",
      key: `Not started:w${weekIndex}`,
      scopeDays: [],
      message: `Nothing is scheduled ${weekLabel(weekIndex)} yet. Use Auto Generate or add shifts.`,
    });
  }
  const days = input.days.filter((day) => !notStarted.has(day.weekIndex));

  // Coverage: openers, closers and anyone working each day.
  for (const day of days) {
    const codes = employees.map((employee) => codeAt(employee.id, day.offset));
    const working = codes.filter(input.isWorking).length;
    const holiday = input.holidayFor(day.offset);

    if (holiday) {
      if (holiday.mode === "short" && working === 0) {
        add({ severity: "problem", category: "Coverage", key: `Coverage:short-holiday:${day.offset}`, scopeDays: [day.offset], offset: day.offset, message: `${dayLabel(day)} (${holiday.name}): nobody is scheduled for the short day.` });
      }
      continue;
    }

    if (working === 0) {
      add({ severity: "problem", category: "Coverage", key: `Coverage:nobody:${day.offset}`, scopeDays: [day.offset], offset: day.offset, message: `${dayLabel(day)}: nobody is scheduled.` });
      continue;
    }

    const openers = codes.filter(input.isOpener).length;
    const closers = codes.filter(input.isCloser).length;
    if (openers < rules.openersPerDay) {
      add({ severity: "problem", category: "Coverage", key: `Coverage:opener:${day.offset}`, scopeDays: [day.offset], offset: day.offset, message: `${dayLabel(day)}: ${openers} opener${openers === 1 ? "" : "s"}, needs ${rules.openersPerDay}.` });
    }
    if (closers < rules.closersPerDay) {
      add({ severity: "problem", category: "Coverage", key: `Coverage:closer:${day.offset}`, scopeDays: [day.offset], offset: day.offset, message: `${dayLabel(day)}: ${closers} closer${closers === 1 ? "" : "s"}, needs ${rules.closersPerDay}.` });
    }
  }

  // Position rules: who can open/close by position (set on the Positions page).
  const requirements = requirementsFromRules(savedRules as Array<RuleLike & { id?: string }>);
  if (requirements.length > 0) {
    for (const day of days) {
      if (input.holidayFor(day.offset)) continue;
      const codes = employees.map((employee) => ({ employee, code: codeAt(employee.id, day.offset) }));
      if (!codes.some(({ code }) => input.isWorking(code))) continue;
      requirements.forEach((item, index) => {
        const requirement = item.requirement;
        if (!appliesOn(requirement, day.weekday)) return;
        const members = codes
          .filter(({ code }) => (requirement.role === "open" ? input.isOpener(code) : input.isCloser(code)))
          .map(({ employee }) => employee.position);
        if (meets(requirement, members)) return;
        add({
          severity: "problem",
          category: "Position rules",
          key: `Position rules:${item.id ?? index}:${day.offset}`,
          scopeDays: [day.offset],
          offset: day.offset,
          message: unmetMessage(requirement, dayLabel(day), members),
        });
      });
    }
  }

  // Rules: unavailable days, shifts on days they can't be used, required shifts.
  for (const day of days) {
    const weekOf = weekStarts[day.weekIndex];
    const active = savedRules.filter((rule) => appliesToWeek(rule, weekOf));
    const allowed = active.filter((rule) => !rule.employee_id && rule.rule_type === "allowed_days_for_shift").map((rule) => parseShiftDays(rule.rule_value)).filter((rule) => rule !== null);
    const blocked = active.filter((rule) => !rule.employee_id && rule.rule_type === "blocked_days_for_shift").map((rule) => parseShiftDays(rule.rule_value)).filter((rule) => rule !== null);

    for (const employee of employees) {
      const code = codeAt(employee.id, day.offset);
      const own = active.filter((rule) => rule.employee_id === employee.id);

      if (input.isWorking(code)) {
        const unavailable = own.some(
          (rule) => rule.rule_type === "unavailable" && rule.rule_value.split(",").map(weekdayIndex).includes(day.weekday),
        );
        if (unavailable) {
          add({ severity: "problem", category: "Rules", key: `Rules:unavailable:${employee.id}:${day.offset}`, scopeDays: [day.offset], employeeId: employee.id, offset: day.offset, message: `${employee.employee_name} is unavailable ${day.name}s but is scheduled ${dayLabel(day)}.` });
        }

        const limits = allowed.filter((rule) => rule.shift === code);
        const notAllowed = limits.length > 0 && !limits.some((rule) => rule.days.includes(day.weekday));
        const isBlocked = blocked.some((rule) => rule.shift === code && rule.days.includes(day.weekday));
        if (notAllowed || isBlocked) {
          add({ severity: "problem", category: "Rules", key: `Rules:shift-day:${employee.id}:${day.offset}`, scopeDays: [day.offset], employeeId: employee.id, offset: day.offset, message: `${employee.employee_name} has shift ${code} on ${dayLabel(day)}, but that shift can't be used on ${day.name}s.` });
        }
      }

      for (const rule of own.filter((item) => item.rule_type === "required_shift")) {
        const [dayValue, shiftValue] = rule.rule_value.split("|");
        const required = (shiftValue || "").trim();
        if (weekdayIndex(dayValue || "") !== day.weekday || !required || code === required) continue;
        // Approved days off and holidays win over a required shift.
        if (["PTO", "HOLIDAY", "HOLIDAY_SHORT"].includes(code)) continue;
        add({ severity: "heads-up", category: "Rules", key: `Rules:required:${employee.id}:${day.offset}`, scopeDays: [day.offset], employeeId: employee.id, offset: day.offset, message: `${employee.employee_name} should work ${required} on ${day.name}s but has ${code} on ${dayLabel(day)}.` });
      }
    }
  }

  // Each week: days off and hours.
  weekStarts.forEach((_, weekIndex) => {
    if (notStarted.has(weekIndex)) return;
    const weekDays = days.filter((day) => day.weekIndex === weekIndex);
    for (const employee of employees) {
      const codes = weekDays.map((day) => codeAt(employee.id, day.offset));
      const daysOff = codes.filter((code) => !input.isWorking(code)).length;
      if (daysOff < rules.daysOffPerWeek) {
        add({
          severity: "problem",
          category: "Days off",
          key: `Days off:${employee.id}:w${weekIndex}`,
          scopeDays: weekDays.map((day) => day.offset),
          employeeId: employee.id,
          offset: weekDays[weekDays.length - 1]?.offset,
          message:
            daysOff === 0
              ? `${employee.employee_name} has no day off ${weekLabel(weekIndex)}.`
              : `${employee.employee_name} has ${daysOff} day${daysOff === 1 ? "" : "s"} off ${weekLabel(weekIndex)}, needs ${rules.daysOffPerWeek}.`,
        });
      }

      const hours = weekDays.reduce((sum, day) => sum + input.hoursFor(codeAt(employee.id, day.offset), day.offset), 0);
      if (hours > rules.targetHours + 1) {
        add({ severity: "heads-up", category: "Hours", key: `Hours:over:${employee.id}:w${weekIndex}`, scopeDays: weekDays.map((day) => day.offset), employeeId: employee.id, message: `${employee.employee_name} has ${hours.toFixed(2)} hours ${weekLabel(weekIndex)} (target ${rules.targetHours}).` });
      } else if (hours < rules.targetHours - 4) {
        add({ severity: "heads-up", category: "Hours", key: `Hours:under:${employee.id}:w${weekIndex}`, scopeDays: weekDays.map((day) => day.offset), employeeId: employee.id, message: `${employee.employee_name} has ${hours.toFixed(2)} hours ${weekLabel(weekIndex)} (target ${rules.targetHours}).` });
      }

      // Preferred days off: a weekday off that isn't a preferred day, in a week
      // where they work one of their preferred days (so it could have been there).
      const preferredOff = preferredDaysOffFor(savedRules, employee.id, weekStarts[weekIndex]);
      if (preferredOff.size > 0) {
        const workingPreferred = weekDays.some(
          (day) => preferredOff.has(day.weekday) && !input.holidayFor(day.offset) && input.isWorking(codeAt(employee.id, day.offset)),
        );
        for (const day of weekDays) {
          if (!workingPreferred) break;
          if (day.weekday >= 5 || preferredOff.has(day.weekday) || input.holidayFor(day.offset)) continue;
          if (codeAt(employee.id, day.offset) !== "OFF") continue;
          add({
            severity: "heads-up",
            category: "Preferences",
            key: `Preferences:dayoff:${employee.id}:${day.offset}`,
            scopeDays: [day.offset],
            employeeId: employee.id,
            offset: day.offset,
            message: `${employee.employee_name} is off ${dayLabel(day)}; preferred days off are ${[...preferredOff].sort().map((weekday) => WEEKDAY_NAMES[weekday]?.slice(0, 3)).join(", ")}.`,
          });
        }
      }

      // Closing preferences for this week.
      const prefs = closingPrefsFor(savedRules, employee.id, weekStarts[weekIndex]);
      for (const day of weekDays) {
        if (prefs.avoidDays.has(day.weekday) && input.isCloser(codeAt(employee.id, day.offset))) {
          add({
            severity: "heads-up",
            category: "Preferences",
            key: `Preferences:avoid:${employee.id}:${day.offset}`,
            scopeDays: [day.offset],
            employeeId: employee.id,
            offset: day.offset,
            message: `${employee.employee_name} prefers not to close ${day.name}s but closes ${dayLabel(day)}.`,
          });
        }
      }
      const closeDays = weekDays.filter((day) => input.isCloser(codeAt(employee.id, day.offset)));
      if (prefs.pattern === "together" && closeDays.length >= 2) {
        const runs = closeDays.filter((day, index) => index === 0 || closeDays[index - 1].weekday !== day.weekday - 1).length;
        if (runs > 1) {
          add({
            severity: "heads-up",
            category: "Preferences",
            key: `Preferences:together:${employee.id}:w${weekIndex}`,
            scopeDays: weekDays.map((day) => day.offset),
            employeeId: employee.id,
            offset: closeDays[0].offset,
            message: `${employee.employee_name} prefers closing shifts back-to-back, but closes ${closeDays.map((day) => day.name.slice(0, 3)).join(", ")} ${weekLabel(weekIndex)}.`,
          });
        }
      }
      if (prefs.pattern === "apart") {
        for (let index = 1; index < closeDays.length; index += 1) {
          if (closeDays[index - 1].weekday !== closeDays[index].weekday - 1) continue;
          add({
            severity: "heads-up",
            category: "Preferences",
            key: `Preferences:apart:${employee.id}:${closeDays[index].offset}`,
            scopeDays: weekDays.map((day) => day.offset),
            employeeId: employee.id,
            offset: closeDays[index].offset,
            message: `${employee.employee_name} prefers closing shifts spread out, but closes ${dayLabel(closeDays[index - 1])} and ${dayLabel(closeDays[index])} back-to-back.`,
          });
        }
      }
    }
  });

  // Closing shifts shared fairly within each week: flag anyone with more than a
  // fair share for the days they work (e.g. 4 closes while others have 0–1).
  weekStarts.forEach((_, weekIndex) => {
    if (notStarted.has(weekIndex)) return;
    const weekDays = days.filter((day) => day.weekIndex === weekIndex);
    const worked = employees.map((employee) => weekDays.filter((day) => input.isWorking(codeAt(employee.id, day.offset))).length);
    const closed = employees.map((employee) => weekDays.filter((day) => input.isCloser(codeAt(employee.id, day.offset))).length);
    const totalWorked = worked.reduce((sum, value) => sum + value, 0);
    const totalCloses = closed.reduce((sum, value) => sum + value, 0);
    if (employees.length < 3 || totalWorked === 0) return;
    employees.forEach((employee, index) => {
      const fair = Math.ceil((totalCloses * worked[index]) / totalWorked - 1e-9);
      if (closed[index] <= fair) return;
      add({
        severity: "heads-up",
        category: "Fairness",
        key: `Fairness:weekly-closes:${employee.id}:w${weekIndex}`,
        scopeDays: weekDays.map((day) => day.offset),
        employeeId: employee.id,
        message: `${employee.employee_name} closes ${closed[index]} times ${weekLabel(weekIndex)}; a fair share is ${fair}.`,
      });
    });
  });

  // Short rest: less than MIN_REST_HOURS between one day's shift and the next day's.
  for (const day of days) {
    const nextDay = days.find((item) => item.date === addDays(day.date, 1));
    if (!nextDay) continue;
    for (const employee of employees) {
      const today = input.timesFor(codeAt(employee.id, day.offset), day.offset);
      const tomorrow = input.timesFor(codeAt(employee.id, nextDay.offset), nextDay.offset);
      const start = minutes(today.start);
      let end = minutes(today.end);
      const nextStart = minutes(tomorrow.start);
      if (start === null || end === null || nextStart === null) continue;
      if (end <= start) end += 24 * 60; // overnight shift
      const restMinutes = 24 * 60 + nextStart - end;
      if (restMinutes < MIN_REST_HOURS * 60) {
        add({
          severity: "heads-up",
          category: "Short rest",
          key: `Short rest:${employee.id}:${nextDay.offset}`,
          scopeDays: [day.offset, nextDay.offset],
          employeeId: employee.id,
          offset: nextDay.offset,
          message: `${employee.employee_name} has only ${(restMinutes / 60).toFixed(1)} hours between shifts ${dayLabel(day)} → ${dayLabel(nextDay)}.`,
        });
      }
    }
  }

  if (input.month) {
    const monthKey = input.month.slice(0, 7);
    const monthName = parseDate(input.month).toLocaleDateString("en-US", { month: "long" });
    const monthDays = days.filter((day) => day.date.slice(0, 7) === monthKey);
    // Saturday and monthly-amount checks wait until the whole month is built.
    const monthComplete = !input.days.some((day) => day.date.slice(0, 7) === monthKey && notStarted.has(day.weekIndex));
    const saturdays = monthDays.filter((day) => day.weekday === 5);

    // Saturdays off this month.
    if (monthComplete && rules.saturdayOffGoal > 0 && saturdays.length > 0) {
      for (const employee of employees) {
        const off = saturdays.filter((day) => !input.isWorking(codeAt(employee.id, day.offset))).length;
        if (off === 0) {
          add({ severity: "heads-up", category: "Saturdays off", key: `Saturdays off:${employee.id}`, scopeDays: saturdays.map((day) => day.offset), employeeId: employee.id, message: `${employee.employee_name} has no Saturday off in ${monthName}.` });
        }
      }
    }

    // Fairness: compare each person's closes, opens and Saturday closes this
    // month with what most people got.
    if (monthComplete && employees.length >= 3) {
      const count = (employeeId: string, test: (code: string, day: CheckDay) => boolean) =>
        monthDays.filter((day) => test(codeAt(employeeId, day.offset), day)).length;
      const workedDays = new Map(employees.map((employee) => [employee.id, count(employee.id, (code) => input.isWorking(code))]));
      const typicalWorked = typical([...workedDays.values()]);

      // People with a monthly preferred amount for a day are expected to differ on that day.
      // Totals (no weekday): only a person's own amount makes them differ; a
      // store-wide amount applies to everyone, so totals should still match.
      const hasTarget = (employeeId: string, ruleType: string, weekday?: number) =>
        savedRules.some(
          (rule) =>
            rule.rule_type === ruleType &&
            (rule.employee_id === employeeId || (!rule.employee_id && weekday !== undefined)) &&
            (weekday === undefined || weekdayIndex(rule.rule_value.split("|")[0] || "") === weekday),
        );

      const measures: Array<{ verb: string; noun: string; test: (code: string, day: CheckDay) => boolean; skip: (employeeId: string) => boolean }> = [
        { verb: "closes", noun: "times", test: (code) => input.isCloser(code), skip: (id) => hasTarget(id, "monthly_close_target") },
        { verb: "opens", noun: "times", test: (code) => input.isOpener(code), skip: (id) => hasTarget(id, "monthly_open_target") },
        { verb: "closes", noun: "Saturdays", test: (code, day) => day.weekday === 5 && input.isCloser(code), skip: (id) => hasTarget(id, "monthly_close_target", 5) },
      ];

      for (const measure of measures) {
        const compared = employees.filter((employee) => !measure.skip(employee.id));
        if (compared.length < 3) continue;
        const counts = new Map(compared.map((employee) => [employee.id, count(employee.id, measure.test)]));
        const usual = typical([...counts.values()]);
        for (const employee of compared) {
          const value = counts.get(employee.id) ?? 0;
          if (Math.abs(value - usual) < FAIRNESS_GAP) continue;
          const worked = workedDays.get(employee.id) ?? 0;
          const context =
            Math.abs(worked - typicalWorked) >= 3
              ? ` (worked ${worked} days; most worked ${typicalWorked})`
              : "";
          const unit = measure.noun === "times" ? (value === 1 ? "time" : "times") : value === 1 ? "Saturday" : "Saturdays";
          add({
            severity: "heads-up",
            category: "Fairness",
            key: `Fairness:${measure.verb}-${measure.noun}:${employee.id}`,
            scopeDays: monthDays.filter((day) => measure.noun !== "Saturdays" || day.weekday === 5).map((day) => day.offset),
            employeeId: employee.id,
            message: `${employee.employee_name} ${measure.verb} ${value} ${unit} in ${monthName}; most people ${measure.verb === "closes" ? "close" : "open"} ${usual}${context}.`,
          });
        }
      }
    }

    // Monthly preferred amounts (opens/closes on a day).
    const monthRules = savedRules.filter(
      (rule) =>
        (rule.rule_type === "monthly_open_target" || rule.rule_type === "monthly_close_target") &&
        (!rule.start_date || rule.start_date <= `${monthKey}-31`) &&
        (!rule.end_date || rule.end_date >= `${monthKey}-01`),
    );
    for (const employee of monthComplete ? employees : []) {
      for (const kind of ["open", "close"] as const) {
        const ruleType = kind === "open" ? "monthly_open_target" : "monthly_close_target";
        for (let weekday = 0; weekday < 6; weekday += 1) {
          const matches = (rule: RuleLike) => rule.rule_type === ruleType && weekdayIndex(rule.rule_value.split("|")[0] || "") === weekday;
          const rule = monthRules.find((item) => item.employee_id === employee.id && matches(item)) ?? monthRules.find((item) => !item.employee_id && matches(item));
          if (!rule) continue;
          const target = Number(rule.rule_value.split("|")[1]);
          if (!Number.isFinite(target)) continue;
          // Someone's own "prefers not to close on" that day wins over a store-wide amount.
          if (kind === "close" && !rule.employee_id && weekStarts.some((start) => closingPrefsFor(savedRules, employee.id, start).avoidDays.has(weekday))) continue;
          const countFor = (personId: string) =>
            monthDays.filter(
              (day) => day.weekday === weekday && (kind === "open" ? input.isOpener : input.isCloser)(codeAt(personId, day.offset)),
            ).length;
          const count = countFor(employee.id);
          // When there are more of these shifts than people × amount (e.g. 8
          // Saturday closes for 6 people), some people have to do one more:
          // only flag counts outside what's possible to share evenly.
          const share = employees.reduce((sum, person) => sum + countFor(person.id), 0) / Math.max(employees.length, 1);
          const low = target === 0 ? 0 : Math.min(target, Math.floor(share));
          const high = target === 0 ? 0 : Math.max(target, Math.ceil(share));
          if (count < low || count > high) {
            add({
              severity: "heads-up",
              category: "Monthly amounts",
              key: `Monthly amounts:${kind}:${weekday}:${employee.id}`,
              scopeDays: monthDays.filter((day) => day.weekday === weekday).map((day) => day.offset),
              employeeId: employee.id,
              message: `${employee.employee_name} ${kind === "open" ? "opens" : "closes"} ${count} ${WEEKDAY_NAMES[weekday]}${count === 1 ? "" : "s"} in ${monthName}; preferred amount is ${target}${high > target ? ` (up to ${high} when there are more than enough to share)` : ""}.`,
            });
          }
        }
      }
    }
  }

  return issues;
}
