/**
 * GET /api/admin/overview — 관리자 대시보드 통계.
 *
 * 반환: ① 요약(역할별 회원·활성·발화량·응급) ② 회원별 사용량 표 ③ 최근 응급 이벤트.
 * 개인정보 원칙: 일상 대화 원문은 관리자에게도 비노출(동의서 §4) — 수치·메타데이터만.
 * 응급 발화 근거(emergencyEvidence)는 위급 대응 목적의 기존 노출 예외를 따른다.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getAdminSession } from "@/lib/admin";
import { checkRateLimit } from "@/lib/rate-limit";
import { isInternalOrTestAccount, isTestAccount } from "@/lib/test-accounts";

export async function GET() {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "관리자 전용입니다." }, { status: 403 });

  const rl = await checkRateLimit(`admin-overview:${session.user.id}`, 30, 60_000);
  if (!rl.ok) return NextResponse.json({ error: "잠시 후 다시 시도해주세요." }, { status: 429 });

  try {
    const [users, links, usageRows, timeRows, emergRecent] = await Promise.all([
      prisma.user.findMany({
        select: { id: true, name: true, email: true, screeningMode: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      }),
      prisma.expertPatient.findMany({
        where: { status: "active" },
        select: { expertUserId: true, patientUserId: true },
      }),
      // 회원별 사용량 — 발화 수(전체/7일)·30일 활동일수·마지막 사용·응급(30일). 1쿼리 집계.
      prisma.$queryRawUnsafe<{
        user_id: string; total_msgs: bigint; msgs_7d: bigint; active_days_30d: bigint; emerg_30d: bigint; last_at: Date | null;
      }[]>(
        `SELECT c."userId" AS user_id,
                COUNT(*) FILTER (WHERE m.role = 'user') AS total_msgs,
                COUNT(*) FILTER (WHERE m.role = 'user' AND m."createdAt" >= NOW() - INTERVAL '7 days') AS msgs_7d,
                COUNT(DISTINCT DATE((m."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Seoul'))
                  FILTER (WHERE m."createdAt" >= NOW() - INTERVAL '30 days') AS active_days_30d,
                COUNT(*) FILTER (WHERE m.role = 'user' AND m."emergencyLevel" >= 2 AND m."createdAt" >= NOW() - INTERVAL '30 days') AS emerg_30d,
                MAX(CASE WHEN m.role = 'user' THEN m."createdAt" END) AS last_at
         FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId"
         GROUP BY c."userId"`,
      ),
      // 사용시간 추정 — 메시지 타임스탬프 세션화(30분 이상 공백 = 새 세션, 세션당 최소 60초).
      //   별도 세션 기록 테이블 없이 산출(스키마 변경 회피). "추정"임을 화면에 명시.
      prisma.$queryRawUnsafe<{
        user_id: string; sessions: bigint; total_secs: unknown; secs_30d: unknown; secs_7d: unknown;
      }[]>(
        `WITH msgs AS (
           SELECT c."userId" AS uid, m."createdAt" AS ts
           FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId"
         ), marked AS (
           SELECT uid, ts,
                  CASE WHEN LAG(ts) OVER w IS NULL OR ts - LAG(ts) OVER w > INTERVAL '30 minutes' THEN 1 ELSE 0 END AS brk
           FROM msgs WINDOW w AS (PARTITION BY uid ORDER BY ts)
         ), sess AS (
           SELECT uid, ts, SUM(brk) OVER (PARTITION BY uid ORDER BY ts ROWS UNBOUNDED PRECEDING) AS sid
           FROM marked
         ), agg AS (
           SELECT uid, sid, MIN(ts) AS started,
                  GREATEST(EXTRACT(EPOCH FROM (MAX(ts) - MIN(ts))), 60) AS secs
           FROM sess GROUP BY uid, sid
         )
         SELECT uid AS user_id, COUNT(*) AS sessions, SUM(secs) AS total_secs,
                COALESCE(SUM(secs) FILTER (WHERE started >= NOW() - INTERVAL '30 days'), 0) AS secs_30d,
                COALESCE(SUM(secs) FILTER (WHERE started >= NOW() - INTERVAL '7 days'), 0) AS secs_7d
         FROM agg GROUP BY uid`,
      ),
      prisma.message.findMany({
        where: { emergencyLevel: { gte: 2 }, createdAt: { gte: new Date(Date.now() - 7 * 24 * 3600 * 1000) } },
        orderBy: { createdAt: "desc" },
        // 테스트 계정을 걸러낸 뒤 15건을 보여 준다(아래 realEmerg) — 거르기 전에 자르면 e2e 합성 응급이
        //   실제 응급을 목록 밖으로 밀어낸다
        take: 200,
        select: {
          emergencyLevel: true, emergencyEvidence: true, notifiedAt: true, createdAt: true,
          conversation: { select: { user: { select: { name: true, email: true } } } },
        },
      }),
    ]);

    const usage = new Map(usageRows.map((r) => [r.user_id, r]));
    const times = new Map(timeRows.map((r) => [r.user_id, r]));
    // 이름 정리 — 과거 curl cp949 깨짐(U+FFFD) 계정은 이메일 앞부분으로 대체 표시
    const cleanName = (name: string | null, email: string | null): string => {
      const n = (name || "").trim();
      if (n && !/�/.test(n)) return n;
      return (email || "").split("@")[0] || "(이름 없음)";
    };
    const guardianCount = new Map<string, number>(); // 어르신 → 연결 보호자 수
    const patientCount = new Map<string, number>();  // 전문가 → 담당 환자 수
    for (const l of links) {
      guardianCount.set(l.patientUserId, (guardianCount.get(l.patientUserId) ?? 0) + 1);
      patientCount.set(l.expertUserId, (patientCount.get(l.expertUserId) ?? 0) + 1);
    }

    const kstDayStart = () => {
      const now = new Date(Date.now() + 9 * 3600 * 1000);
      return new Date(Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00+09:00`));
    };
    const dayStart = kstDayStart();
    const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);

    const userRows = users.map((u) => {
      const s = usage.get(u.id);
      const t = times.get(u.id);
      const lastAt = s?.last_at ? new Date(s.last_at) : null;
      const secs30d = Number(t?.secs_30d ?? 0);
      const activeDays = Number(s?.active_days_30d ?? 0);
      return {
        id: u.id,
        name: cleanName(u.name, u.email),
        email: u.email ?? "",
        // 테스트 계정은 **숨기지 않는다**(관리자는 디버깅을 위해 봐야 한다).
        //   대신 플래그를 달아 아래 요약 수치에서 빼고, 화면에서 구분해 표시한다.
        // ⚠ 지표용 판정(사내·QA까지 제외)을 쓴다. 보수적 워치독 판정을 쓰면
        //   사내·QA 계정 10개가 '실사용자'로 섞인다 — 2026-10-02에 실제로 그랬다.
        isTest: isInternalOrTestAccount(u.email ?? ""),
        role: u.screeningMode ?? "user",
        createdAt: u.createdAt.toISOString(),
        guardians: guardianCount.get(u.id) ?? 0,
        patients: patientCount.get(u.id) ?? 0,
        totalMsgs: Number(s?.total_msgs ?? 0),
        msgs7d: Number(s?.msgs_7d ?? 0),
        activeDays30d: activeDays,
        emerg30d: Number(s?.emerg_30d ?? 0),
        lastAt: lastAt ? lastAt.toISOString() : null,
        sessions: Number(t?.sessions ?? 0),
        totalSecs: Number(t?.total_secs ?? 0),
        secs7d: Number(t?.secs_7d ?? 0),
        avgSecsPerActiveDay: activeDays > 0 ? Math.round(secs30d / activeDays) : 0,
      };
    });

    /**
     * ⚠ 요약 수치는 **실사용 계정만** 집계한다(2026-10-02 수정).
     *   이전에는 전수 집계라 "전체 회원 317명"으로 표시됐는데 실제 실사용은 6명이었다.
     *   나머지 311개는 scripts/e2e-roles.mjs가 만든 role_*@example.com 테스트 계정이다.
     *   같은 오염이 scripts/usage-stats.ts에도 있었고, 그 숫자가 일일 상한·가격 결정의
     *   근거로 쓰였다 — 대시보드도 같은 거짓을 경영 판단에 공급하고 있었다.
     *   (테이블 행은 그대로 내려보내고 isTest 플래그로 구분한다 — 관리자는 테스트도 봐야 한다.)
     *
     * ⚠ 이 수정은 **두 번에 걸렸다**. 1차(2026-10-02 오전)에는 집계 대상만 realRows로
     *   바꾸고 판정자는 보수적인 isTestAccount를 그대로 썼다. 그래서 이 주석이 "6명"을
     *   약속하는 동안 코드는 16명을 만들었다 — 사내·QA 계정 10개가 남아 있었다(가이드 F6:
     *   주석이 코드보다 많은 걸 약속). 2차에서 판정자를 isInternalOrTestAccount로 바꿨다.
     *   교훈: 지표 오염은 "어디서 집계하나"가 아니라 "무엇을 테스트로 보나"의 문제다.
     */
    const realRows = userRows.filter((u) => !u.isTest);
    const byRole = { user: 0, pro: 0, general: 0 } as Record<string, number>;
    for (const u of realRows) byRole[u.role] = (byRole[u.role] ?? 0) + 1;
    const activeToday = realRows.filter((u) => u.lastAt && new Date(u.lastAt) >= dayStart).length;
    const active7d = realRows.filter((u) => u.lastAt && new Date(u.lastAt) >= weekAgo).length;
    const msgs7dTotal = realRows.reduce((s, u) => s + u.msgs7d, 0);
    const secs7dTotal = realRows.reduce((s, u) => s + u.secs7d, 0);
    /**
     * 응급 요약은 **보수적** 판정(isTestAccount)으로 테스트만 뺀다(2026-10-06 재검토).
     *   e2e:safety·e2e:roles가 만든 합성 응급(@example.com)이 '미발송' 경고를 상시 켜고, 15행 목록에서
     *   실제 응급을 밀어냈다. 지표와 달리 여기는 **행동해야 하는 목록**이라, 사내·QA 패턴까지 빼는
     *   공격적 판정을 쓰면 실사용 어르신의 미발송 응급이 사라질 수 있다(pilot-daily-check [5]와 같은 원칙).
     */
    const realEmerg = emergRecent.filter((e) => !isTestAccount(e.conversation.user.email));
    const emergUnnotified = realEmerg.filter((e) => !e.notifiedAt).length;

    return NextResponse.json({
      summary: {
        totalUsers: realRows.length,
        testUsers: userRows.length - realRows.length,
        byRole,
        activeToday,
        active7d,
        msgs7dTotal,
        secs7dTotal,
        emerg7d: realEmerg.length,
        emergUnnotified,
      },
      users: userRows,
      emergencies: realEmerg.slice(0, 15).map((e) => ({
        level: e.emergencyLevel,
        evidence: e.emergencyEvidence ?? "",
        notified: !!e.notifiedAt,
        at: e.createdAt.toISOString(),
        userName: cleanName(e.conversation.user.name, e.conversation.user.email),
      })),
    });
  } catch (e) {
    console.error("[admin-overview]", e);
    return NextResponse.json({ error: "통계 조회에 실패했습니다." }, { status: 500 });
  }
}
