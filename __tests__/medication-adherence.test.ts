/**
 * 최근 7일 복약 이행률 — lib/health/medication-adherence(단일 출처) + 두 API 배선 + 화면 표시.
 *
 * 결함(2026-12-11 실측): 오늘 등록한 스케줄에 1회 복용을 확인했는데 보호자 요약에 "1회 복용 확인 / 예정 7회 · 14%"(빨강),
 *   의사 화면에 "이번 주 이행 14%". 예정 = (켜진 스케줄 시각 수) × 7로 고정해 등록 전 날짜·아직 안 온 오늘 슬롯까지 셌고,
 *   확인 건수도 DB 세션 날짜(UTC) 기준 창이었다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";

const h = vi.hoisted(() => ({
  session: null as null | { user: { id: string; screeningMode: string } },
  schedules: [] as unknown[],
  calls: [] as { sql: string; params: unknown[] }[],
}));

vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => h.session) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(async () => ({ name: "김순자", age: 79, gender: "female", createdAt: new Date("2026-01-01T00:00:00Z") })) },
    expertPatient: { findUnique: vi.fn(async () => ({ status: "active" })) },
    message: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async () => ({ _count: { _all: 0 }, _max: { createdAt: null } })),
    },
    medicationSchedule: { findMany: vi.fn(async () => h.schedules) },
    $queryRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
      h.calls.push({ sql, params });
      if (!sql.includes("medication_log")) return [];
      // 확인 건수(7일 창) 1건 · 오늘 복용 1건(09:00)
      return /COUNT\(\*\)/.test(sql) ? [{ c: 1 }] : [{ schedule_id: "s1", dose_time: "09:00" }];
    }),
    $executeRawUnsafe: vi.fn(async () => 0),
  },
}));

import { adherenceWindow, weeklyAdherence } from "@/lib/health/medication-adherence";
import { GET as expertPatientGET } from "@/app/api/expert/patients/[id]/route";
import { GET as medicationsGET } from "@/app/api/medications/route";

/** KST 벽시계 → Date. 예: at("2026-12-11T10:00:00") = 2026-12-11 10:00 KST */
const at = (kst: string) => new Date(`${kst}+09:00`);
const sched = (createdKst: string, times: string[], enabled = true) => ({ createdAt: at(createdKst), times, enabled });
const LONG_AGO = "2026-10-01T00:00:00";

describe("weeklyAdherence — 최근 7일(KST, 오늘 포함) 이행률", () => {
  const now = at("2026-12-11T10:00:00");

  it("오늘 등록 + 지난 슬롯 1회 복용 확인 → 1/1 · 100% (예전 산식: 예정 7회 · 14%)", () => {
    expect(weeklyAdherence([sched("2026-12-11T08:00:00", ["09:00"])], 1, now)).toEqual({ confirmed: 1, expected: 1, rate: 100 });
  });

  it("3일 전 등록 — 등록 시각 이후 슬롯만 예정에 든다", () => {
    // 12-08 08:00 등록 → 12-08·09·10·11의 09:00 = 4회
    expect(weeklyAdherence([sched("2026-12-08T08:00:00", ["09:00"])], 3, now)).toEqual({ confirmed: 3, expected: 4, rate: 75 });
    // 12-08 10:00 등록 → 그날 09:00은 등록 전이라 제외 = 3회
    expect(weeklyAdherence([sched("2026-12-08T10:00:00", ["09:00"])], 3, now)).toEqual({ confirmed: 3, expected: 3, rate: 100 });
  });

  it("오늘 아직 오지 않은 슬롯은 세지 않는다", () => {
    // 09:00·21:00 × 7일 = 14에서 오늘 21:00 제외 → 13
    expect(weeklyAdherence([sched(LONG_AGO, ["09:00", "21:00"])], 13, now)).toEqual({ confirmed: 13, expected: 13, rate: 100 });
  });

  it("꺼진(disabled) 스케줄은 예정에서 빠진다", () => {
    expect(weeklyAdherence([sched(LONG_AGO, ["12:00"], false)], 0, now)).toEqual({ confirmed: 0, expected: 0, rate: null });
    expect(weeklyAdherence([sched(LONG_AGO, ["09:00"]), sched(LONG_AGO, ["08:00"], false)], 7, now).expected).toBe(7);
  });

  it("하루 여러 번 — 시각마다 센다", () => {
    // 08:00·13:00·19:00, 지금 14:00 → 지난 6일 × 3 + 오늘 2 = 20
    expect(weeklyAdherence([sched(LONG_AGO, ["08:00", "13:00", "19:00"])], 10, at("2026-12-11T14:00:00")))
      .toEqual({ confirmed: 10, expected: 20, rate: 50 });
  });

  it("창은 오늘 포함 7일 — 7일 전(12-04) 슬롯은 세지 않는다", () => {
    expect(weeklyAdherence([sched(LONG_AGO, ["09:00"])], 7, now).expected).toBe(7);
  });

  it("경계 — 슬롯 시각이 등록 시각·지금과 같으면 센다", () => {
    expect(weeklyAdherence([sched("2026-12-11T09:00:00", ["09:00"])], 1, at("2026-12-11T09:00:00")).expected).toBe(1);
  });

  it("정시를 막 지나 등록한 슬롯도 센다 — 알림은 정시+30분 안이면 울린다(findDueSlot과 같은 기준)", () => {
    // 2026-12-11 실측: 08:54 슬롯을 08:55에 등록 → 알림·복용 확인이 생겼는데 예정 0으로 이행률이 숨었다
    expect(weeklyAdherence([sched("2026-12-11T08:55:00", ["08:54"])], 1, at("2026-12-11T09:10:00")))
      .toEqual({ confirmed: 1, expected: 1, rate: 100 });
    // 30분을 넘겨 등록한 슬롯은 알림이 울리지 않으므로 예정에 넣지 않는다
    expect(weeklyAdherence([sched("2026-12-11T09:40:00", ["09:00"])], 0, at("2026-12-11T10:00:00")).expected).toBe(0);
  });

  it("KST 날짜 기준 — 00:30 KST(UTC로는 전날)엔 오늘 23:00이 아직이다", () => {
    // 12-05 ~ 12-10의 23:00 = 6회
    expect(weeklyAdherence([sched(LONG_AGO, ["23:00"])], 0, at("2026-12-11T00:30:00")).expected).toBe(6);
  });

  it("예정 0이면 rate는 null(집계 전) — 0%가 아니다", () => {
    // 오늘 08:00 등록, 첫 슬롯(09:00) 전 — 미리 복용 확인을 눌렀어도 집계 전
    expect(weeklyAdherence([sched("2026-12-11T08:00:00", ["09:00"])], 1, at("2026-12-11T08:30:00")))
      .toEqual({ confirmed: 1, expected: 0, rate: null });
    expect(weeklyAdherence([], 0, now).rate).toBeNull();
  });

  it("확인이 예정보다 많아도(미리 확인 등) 100%를 넘지 않는다", () => {
    expect(weeklyAdherence([sched("2026-12-11T08:00:00", ["09:00", "21:00"])], 2, now)).toEqual({ confirmed: 2, expected: 1, rate: 100 });
  });

  it("시각 표기는 정규화해서 센다 — 중복·잘못된 값 무시(medication_log는 (스케줄·날짜·시각)당 1건)", () => {
    expect(weeklyAdherence([sched(LONG_AGO, ["9:00", "09:00", "25:00", "x"])], 0, now).expected).toBe(7);
  });
});

describe("adherenceWindow — taken_date 비교용 KST 7일 창", () => {
  it("08:56 KST(UTC로는 전날 23:56)에도 KST 기준 12-05 ~ 12-11", () => {
    expect(adherenceWindow(new Date("2026-12-10T23:56:00Z"))).toEqual({ from: "2026-12-05", to: "2026-12-11" });
  });
  it("00:00 KST 직전 — 12-04 ~ 12-10", () => {
    expect(adherenceWindow(new Date("2026-12-10T14:59:59Z"))).toEqual({ from: "2026-12-04", to: "2026-12-10" });
  });
});

describe("API 배선 — 오늘 08:00 등록(09:00)·1회 확인, 지금 10:00 KST", () => {
  const PATIENT = "patient-1";
  const ctx = { params: Promise.resolve({ id: PATIENT }) };
  const expected = { confirmed: 1, expected: 1, rate: 100 };

  beforeEach(() => {
    h.calls.length = 0;
    h.schedules = [{
      id: "s1", userId: PATIENT, label: "혈압약", times: ["09:00"], enabled: true, lastTriggeredAt: null,
      createdAt: at("2026-12-11T08:00:00"), updatedAt: at("2026-12-11T08:00:00"),
    }];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at("2026-12-11T10:00:00"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it("보호자 요약 — 1/1 · 100%", async () => {
    h.session = { user: { id: "guardian-1", screeningMode: "guardian" } };
    const json = await (await expertPatientGET(new Request(`http://t/api/expert/patients/${PATIENT}`), ctx)).json();
    expect(json.medication.weekCompliance).toEqual(expected);
  });

  it("의사 화면 — 1/1 · 100%", async () => {
    h.session = { user: { id: "doctor-1", screeningMode: "pro" } };
    const json = await (await expertPatientGET(new Request(`http://t/api/expert/patients/${PATIENT}`), ctx)).json();
    expect(json.medication.weekCompliance).toEqual(expected);
  });

  it("/api/medications — 같은 산식, 확인 건수는 같은 KST 7일 창(12-05 ~ 12-11)으로 센다", async () => {
    h.session = { user: { id: PATIENT, screeningMode: "user" } };
    const json = await (await medicationsGET()).json();
    expect(json.weekCompliance).toEqual(expected);
    const week = h.calls.find((c) => /COUNT\(\*\)/.test(c.sql) && c.sql.includes("medication_log"));
    expect(week?.params.slice(1)).toEqual(["2026-12-05", "2026-12-11"]);
  });
});

describe("화면 — 이행률은 API의 rate만 쓴다(100% 상한·예정 0이면 숨김을 한 곳에서)", () => {
  it.each(["app/expert/patients/[id]/page.tsx", "app/dashboard/page.tsx"])("%s", (file) => {
    const src = readFileSync(file, "utf-8");
    // 화면이 confirmed/expected를 직접 나누면 상한·0 처리가 갈라진다(예정 0 → 0%·빨강, 미리 확인 → 200%)
    expect(src).not.toMatch(/confirmed\s*\/\s*[\w.!?]*expected/);
    expect(src).toMatch(/weekCompliance\??\.rate\b/);
  });
});
