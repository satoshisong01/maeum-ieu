/**
 * '오늘'은 KST 달력 날짜다 — SQL 날짜 창과 화면 날짜가 UTC로 밀리지 않는지 고정한다.
 *
 * 결함 1(2026-12-11 08:56 KST 실측): 전문가 환자 화면 "영역별 점수 — 최근 7일"이 전 영역 `7일 — (0)`.
 *   그날 19건이 채점됐는데(필터 없는 "회차별 분석"에는 보임) 09:00이 지나서야 집계에 잡혔다.
 *   session_date·taken_date는 KST 날짜로 쓰는데(toKstDateString — lib/chat/messages.ts, medications/check)
 *   창은 DB 세션 날짜(운영 RDS=UTC) 기준이라 00:00~09:00 KST엔 '오늘' 행이 창 밖이었다.
 *   → 창의 기준일을 쓰는 쪽과 같은 함수·같은 시계(toKstDateString(new Date()))로 만들어 `$n::date`로 넘긴다.
 *
 * 결함 2(같은 날): 08:57 KST에 시작한 검진이 결과지 "회차별 점수"에 2026-12-10으로 찍혔다(ISO 문자열 앞 10자 = UTC 날짜).
 *
 * DB 없이 검증한다 — prisma를 스텁해 실제로 나가는 SQL과 파라미터를 본다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

type RawCall = { sql: string; params: unknown[] };

const h = vi.hoisted(() => ({
  session: null as null | { user: { id: string; screeningMode: string } },
  calls: [] as { sql: string; params: unknown[] }[],
  respond: ((): unknown[] => []) as (sql: string) => unknown[],
}));

vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => h.session) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/chat/emergency-notify", () => ({ notifyGuardian: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(async () => ({ name: "김순자", age: 79, gender: "female", createdAt: new Date("2026-01-01T00:00:00Z") })) },
    expertPatient: { findUnique: vi.fn(async () => ({ status: "active" })) },
    conversation: { findUnique: vi.fn(async () => ({ id: "conv-1" })) },
    message: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async () => ({ _count: { _all: 0 }, _max: { createdAt: null } })),
    },
    medicationSchedule: { findMany: vi.fn(async () => []) },
    $queryRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => { h.calls.push({ sql, params }); return h.respond(sql); }),
    $executeRawUnsafe: vi.fn(async () => 0),
  },
}));

import { fetchDomainStats } from "@/lib/health/cognitive-alert";
import { getWeakDomainsForPrompt } from "@/lib/health/cognitive-level";
import { GET as expertPatientGET } from "@/app/api/expert/patients/[id]/route";
import { GET as summaryGET } from "@/app/api/summary/route";
import { GET as healthLogsGET } from "@/app/api/health-logs/route";
import { GET as medicationsGET } from "@/app/api/medications/route";
import { GET as sessionReportGET } from "@/app/api/expert/session-report/route";

/** 실측 시각 2026-12-11 08:56 KST — UTC로는 아직 2026-12-10 */
const OBSERVED = "2026-12-10T23:56:00Z";
const KST_TODAY = "2026-12-11";
const UTC_TODAY = "2026-12-10";
/** 복약 7일 창의 첫날(오늘 포함 7일) */
const KST_WEEK_START = "2026-12-05";
const PATIENT = "patient-1";

/** `$n::date`로 넘어간 날짜 파라미터(자리 번호 순) */
function dateParams(c: RawCall): unknown[] {
  const idx = new Set([...c.sql.matchAll(/\$(\d+)::date/g)].map((m) => Number(m[1])));
  return [...idx].sort((a, b) => a - b).map((i) => c.params[i - 1]);
}

/**
 * 자리표시자 $1..$N이 빠짐없이 쓰였고 N = 넘긴 파라미터 수 — 번호를 밀다 틀리면 운영 DB에서만 터진다
 * ("could not determine data type of parameter $n"). DB 없는 테스트에서 잡을 수 있는 유일한 지점.
 */
function expectPlaceholdersMatch(c: RawCall) {
  const used = new Set([...c.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  expect([...used].sort((a, b) => a - b), c.sql).toEqual(c.params.map((_, i) => i + 1));
}

/** 이 라우트가 낸 모든 SQL: CURRENT_DATE 없음 · 자리표시자 일치 · 날짜 파라미터는 KST 날짜뿐(UTC 날짜 아님) */
function expectKstWindows(calls: RawCall[], minAnchoredOnToday: number) {
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) {
    expect(c.sql, c.sql).not.toMatch(/\bcurrent_date\b/i);
    expectPlaceholdersMatch(c);
    for (const d of dateParams(c)) {
      expect(d).not.toBe(UTC_TODAY);
      expect([KST_TODAY, KST_WEEK_START]).toContain(d);
    }
  }
  expect(calls.filter((c) => dateParams(c).includes(KST_TODAY)).length).toBeGreaterThanOrEqual(minAnchoredOnToday);
}

function defaultRespond(sql: string): unknown[] {
  // 요약의 개인 기준선(B4) 분기까지 타도록 — 기록 기간 40일
  if (sql.includes("MAX(session_date) - MIN(session_date)")) return [{ days: 40 }];
  return [];
}

beforeEach(() => {
  h.calls.length = 0;
  h.respond = defaultRespond;
  h.session = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(OBSERVED));
});
afterEach(() => { vi.useRealTimers(); });

describe("인지 집계 창 — 00:00~09:00 KST 경계", () => {
  it.each([
    ["2026-12-10T14:59:59Z", "2026-12-10"], // KST 12-10 23:59:59
    ["2026-12-10T15:00:00Z", "2026-12-11"], // KST 12-11 00:00 — UTC는 아직 12-10(결함 구간 시작)
    [OBSERVED, "2026-12-11"],               // KST 08:56 — 실측 시각
    ["2026-12-10T23:59:59Z", "2026-12-11"], // KST 08:59:59
    ["2026-12-11T00:00:00Z", "2026-12-11"], // KST 09:00 — UTC가 따라잡는 시각(예전엔 여기서야 보였다)
  ])("fetchDomainStats @ %s → 창 기준일 %s(KST)", async (iso, kstDate) => {
    vi.setSystemTime(new Date(iso));
    await fetchDomainStats("u1", 6, 0);
    expect(h.calls).toHaveLength(1);
    const [c] = h.calls;
    expect(c.sql).not.toMatch(/\bcurrent_date\b/i);
    expectPlaceholdersMatch(c);
    expect(dateParams(c)).toEqual([kstDate]);
    // 창 길이는 그대로 — 오늘-6 ~ 오늘-0
    expect(c.params.slice(1, 3)).toEqual([6, 0]);
  });

  it("getWeakDomainsForPrompt — 최근 30일 창도 KST 오늘 기준", async () => {
    await getWeakDomainsForPrompt("u1");
    expect(h.calls).toHaveLength(1);
    expectKstWindows(h.calls, 1);
  });
});

describe("라우트 — 08:56 KST(UTC로는 전날)에도 '오늘'은 2026-12-11", () => {
  const ctx = { params: Promise.resolve({ id: PATIENT }) };

  it("전문가 환자 상세(의사) — 영역별 7일/이전 30일·8주 추이·복약 창", async () => {
    h.session = { user: { id: "doctor-1", screeningMode: "pro" } };
    const res = await expertPatientGET(new Request(`http://t/api/expert/patients/${PATIENT}`), ctx);
    expect(res.status).toBe(200);
    // 최근 7일·이전 30일·8주 추이·오늘 복용·7일 확인 건수
    expectKstWindows(h.calls, 5);
    // 최근 7일 = 오늘-6 ~ 오늘-0 (창 길이 불변)
    const recent = h.calls.find((c) => c.params[1] === 6 && c.params[2] === 0);
    expect(recent && dateParams(recent)).toEqual([KST_TODAY]);
  });

  it("전문가 환자 상세(보호자)", async () => {
    h.session = { user: { id: "guardian-1", screeningMode: "guardian" } };
    const res = await expertPatientGET(new Request(`http://t/api/expert/patients/${PATIENT}`), ctx);
    expect(res.status).toBe(200);
    expectKstWindows(h.calls, 5);
  });

  it("/api/summary — 기간·최근 7일·베이스라인·최근 14일", async () => {
    h.session = { user: { id: "guardian-1", screeningMode: "guardian" } };
    const res = await summaryGET(new Request("http://t/api/summary?period=week"));
    expect(res.status).toBe(200);
    expectKstWindows(h.calls, 4);
  });

  it("/api/health-logs — 14일 추이·최근 7일 vs 이전 30일", async () => {
    h.session = { user: { id: "guardian-1", screeningMode: "guardian" } };
    const res = await healthLogsGET();
    expect(res.status).toBe(200);
    expectKstWindows(h.calls, 3);
  });

  it("/api/medications — 오늘 복용·7일 창(12-05 ~ 12-11)", async () => {
    h.session = { user: { id: "guardian-1", screeningMode: "guardian" } };
    const res = await medicationsGET();
    expect(res.status).toBe(200);
    expectKstWindows(h.calls, 2);
    const week = h.calls.find((c) => /COUNT\(\*\)/.test(c.sql));
    expect(week && dateParams(week)).toEqual([KST_WEEK_START, KST_TODAY]);
  });

  it("/api/expert/session-report — date가 없으면 오늘(KST), 있으면 그 날짜", async () => {
    h.session = { user: { id: "doctor-1", screeningMode: "pro" } };
    expect((await sessionReportGET(new Request("http://t/api/expert/session-report"))).status).toBe(200);
    expectKstWindows(h.calls, 1);

    h.calls.length = 0;
    await sessionReportGET(new Request("http://t/api/expert/session-report?date=2026-12-01"));
    const day = h.calls.find((c) => dateParams(c).length > 0);
    expect(day && dateParams(day)).toEqual(["2026-12-01"]);
  });
});

describe("검진일 표시 — KST 날짜(ISO 앞 10자 = UTC 날짜 금지)", () => {
  it("회차 추세 날짜: 08:57 KST에 시작한 검진은 2026-12-11", async () => {
    h.session = { user: { id: "doctor-1", screeningMode: "pro" } };
    h.respond = (sql) => sql.includes("FROM exam_session")
      ? [{
          id: "ex-1", started_at: new Date("2026-12-10T23:57:00Z"), ended_at: new Date("2026-12-11T00:20:00Z"),
          doctor_comment: null, total_score: 25, max_score: 29, eval_band: null, coverage_status: "sufficient",
          answered_domains: 7, total_domains: 7, education_years: null, visuospatial_score: null,
        }]
      : defaultRespond(sql);
    const res = await expertPatientGET(new Request(`http://t/api/expert/patients/${PATIENT}`), { params: Promise.resolve({ id: PATIENT }) });
    const json = await res.json() as { examSessions: { startedAt: string }[]; examTrendPoints: { date: string }[] };
    expect(json.examSessions[0].startedAt).toBe("2026-12-10T23:57:00.000Z"); // 원본 시각은 그대로(UTC ISO)
    expect(json.examTrendPoints[0].date).toBe("2026-12-11");
  });

  it.each(["app/expert/patients/[id]/report/page.tsx", "app/expert/patients/[id]/page.tsx"])(
    "%s — 시각 ISO 문자열을 잘라 날짜로 쓰지 않는다", (file) => {
      expect(readFileSync(file, "utf-8")).not.toMatch(/(startedAt|endedAt|\bat)\.slice\(0,\s*10\)/);
    },
  );

  it("결과지 '회차별 점수' 검진일은 Asia/Seoul로 포맷한다", () => {
    const src = readFileSync("app/expert/patients/[id]/report/page.tsx", "utf-8");
    expect(src).toMatch(/e\.startedAt\)\.toLocaleDateString\("sv-SE", \{ timeZone: "Asia\/Seoul" \}\)/);
  });
});

describe("정적 가드 — 운영 코드(app/·lib/)의 SQL에 CURRENT_DATE 금지", () => {
  /**
   * DB 세션 날짜(운영 RDS=UTC)는 KST로 저장한 session_date·taken_date와 00~09시에 어긋난다.
   * 오늘은 toKstDateString(new Date())를 `$n::date`로 넘긴다. scripts/는 개발용이라 대상에서 뺐다.
   */
  it("app/·lib/에 CURRENT_DATE가 없다(주석 제외)", () => {
    const offenders: string[] = [];
    for (const root of ["app", "lib"]) {
      for (const rel of readdirSync(root, { recursive: true }) as string[]) {
        if (!/\.(ts|tsx)$/.test(rel)) continue;
        const code = readFileSync(join(root, rel), "utf-8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/.*$/gm, "");
        if (/\bcurrent_date\b/i.test(code)) offenders.push(join(root, rel));
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * Prisma DateTime 칼럼("createdAt" 등)은 시간대 없는 timestamp에 UTC 값을 담는다. 여기에 AT TIME ZONE 'Asia/Seoul'만
   *   붙이면 그 값을 서울 시각으로 읽어 9시간을 '빼' — KST 날짜보다 18시간 이르게 묶였다(health-logs 응급 일별·admin 활동일, 2026-12-11).
   *   UTC로 먼저 읽고(AT TIME ZONE 'UTC') 서울 시각으로 바꾼다. raw 테이블의 created_at(TIMESTAMPTZ)은 'Asia/Seoul' 한 번이 맞다.
   */
  it("Prisma timestamp(\"createdAt\")를 'Asia/Seoul'로 바로 바꾸지 않는다(UTC로 먼저 읽기)", () => {
    const offenders: string[] = [];
    for (const root of ["app", "lib"]) {
      for (const rel of readdirSync(root, { recursive: true }) as string[]) {
        if (!/\.(ts|tsx)$/.test(rel)) continue;
        const code = readFileSync(join(root, rel), "utf-8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/.*$/gm, "");
        if (/"createdAt"\s+AT TIME ZONE 'Asia\/Seoul'/i.test(code)) offenders.push(join(root, rel));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("/api/health-logs 응급 일별 집계 — UTC로 읽고 KST 날짜로 묶는다", async () => {
    h.session = { user: { id: "guardian-1", screeningMode: "guardian" } };
    await healthLogsGET();
    const daily = h.calls.find((c) => c.sql.includes(`"emergencyLevel" = 1`));
    expect(daily?.sql).toContain(`(m."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Seoul'`);
  });
});
