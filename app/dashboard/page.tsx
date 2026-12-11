"use client";

import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import Link from "next/link";
import { computeOverallAvg, TIER_BOUNDS } from "@/lib/health/severity";
import { LogoutButton } from "../LogoutButton";

interface CognitiveAssessment {
  domain: string; score: number; confidence: number;
  evidence: string | null; note: string | null; session_date: string;
}
interface DomainAvg { domain: string; avg_score: number; count: number; }
interface DailyTrend { session_date: string; avg_score: number; check_count: number; normal: number; borderline: number; warning: number; }
interface Summary { anomalyCount: number; recentAnomaly: number; }
interface CognitiveTrend { status: string; delta: number; recentAvg: number; baselineAvg: number; text: string; }
interface CognitiveData { assessments: CognitiveAssessment[]; domainAverages: DomainAvg[]; dailyTrend: DailyTrend[]; trend: CognitiveTrend | null; }
interface Medication { id: string; label: string; times: string[]; enabled: boolean; }

interface EmergencyRecord {
  id: string;
  content: string;
  emergencyLevel: number;
  emergencyEvidence: string | null;
  speakerLabel: string | null;
  createdAt: string;
}
interface EmergencyDailyRow { day: string; l1: number; l2: number; l3: number; }
interface EmergencyData {
  summary: { totalL3: number; totalL2: number; totalL1: number; last24hCount: number };
  recent: EmergencyRecord[];
  daily: EmergencyDailyRow[];
}

const DOMAIN_LABELS: Record<string, string> = {
  orientation_time: "시간 지남력", orientation_place: "장소 지남력",
  memory_immediate: "즉시 기억력", memory_delayed: "지연 기억력",
  language: "언어 유창성", judgment: "판단력",
  attention_calculation: "주의력/계산",
};
const SCORE_LABELS = ["정상", "경계", "주의"];
const SCORE_SYMBOLS = ["✓", "⚠", "✗"]; // 색약 대비 — 색상 외 기호로도 구분
const SCORE_COLORS = ["bg-green-500", "bg-yellow-500", "bg-red-500"];
const SCORE_TEXT = ["text-green-700", "text-yellow-700", "text-red-700"]; // 대비 강화(600→700)

function formatShortDate(d: string): string {
  return new Date(d + "T00:00:00+09:00").toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric" });
}

export default function DashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  // 사용자(어르신) 본인은 건강기록 비공개 — 결과는 보호자·전문가만. 잘못 진입 시 대화로 돌려보냄(A안).
  useEffect(() => {
    if (status === "authenticated" && session?.user?.screeningMode === "user") {
      router.replace("/chat");
    }
  }, [status, session, router]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [cognitive, setCognitive] = useState<CognitiveData | null>(null);
  const [emergency, setEmergency] = useState<EmergencyData | null>(null);
  const [medications, setMedications] = useState<Medication[] | null>(null);
  const [todayConfirmed, setTodayConfirmed] = useState<string[]>([]);
  const [weekCompliance, setWeekCompliance] = useState<{ confirmed: number; expected: number; rate: number | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [showExport, setShowExport] = useState(false);
  const [reportPeriod, setReportPeriod] = useState<"week" | "month">("week");
  const [report, setReport] = useState<{
    period: string; activeDays: number; userMessages: number; anomalyCount: number;
    overallAvg: number | null; totalAssessments: number; summaryText: string;
    riskDomains: { label: string; avgScore: number; count: number }[];
    normalDomains: { label: string; avgScore: number; count: number }[];
  } | null>(null);

  useEffect(() => {
    if (status !== "authenticated") return;
    setLoading(true); setLoadError(false);
    (async () => {
      try {
        const [hres, mres] = await Promise.all([
          fetch("/api/health-logs"),
          fetch("/api/medications").catch(() => null),
        ]);
        if (!hres.ok) { setLoadError(true); return; }
        const data = await hres.json();
        setSummary(data.summary ?? null);
        setCognitive(data.cognitive ?? null);
        setEmergency(data.emergency ?? null);
        if (mres && mres.ok) {
          const md = await mres.json();
          setMedications(Array.isArray(md.items) ? md.items : []);
          setTodayConfirmed(Array.isArray(md.todayConfirmed) ? md.todayConfirmed : []);
          setWeekCompliance(md.weekCompliance ?? null);
        }
      } catch (e) { console.error(e); setLoadError(true); }
      finally { setLoading(false); }
    })();
  }, [status, reloadKey]);

  useEffect(() => {
    if (status !== "authenticated") return;
    fetch(`/api/summary?period=${reportPeriod}`)
      .then((r) => r.ok ? r.json() : null)
      .then((d) => { if (d) setReport(d); })
      .catch(() => {});
  }, [status, reportPeriod]);

  if (status === "loading" || loading) {
    return <div className="flex min-h-screen items-center justify-center bg-[#f0f2f5]"><p className="text-base text-zinc-600">불러오는 중…</p></div>;
  }
  if (loadError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[#f0f2f5] px-6 text-center">
        <p className="text-base text-zinc-700">건강 정보를 불러오지 못했어요.<br />잠시 후 다시 시도해 주세요.</p>
        <button type="button" onClick={() => setReloadKey((k) => k + 1)} className="rounded-lg bg-blue-600 px-5 py-3 text-base font-medium text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-400 focus:ring-offset-2">다시 시도</button>
        <Link href="/chat" className="text-sm text-zinc-500 underline">대화로 돌아가기</Link>
      </div>
    );
  }

  const totalChecks = cognitive?.domainAverages.reduce((s, d) => s + d.count, 0) ?? 0;
  // 종합 평균·등급 경계는 lib/health/severity.ts 단일 출처 사용(요약 리포트·CDR 카드와 동일 산식).
  const overallAvg = computeOverallAvg(cognitive?.domainAverages ?? []);
  const oi = overallAvg < 0 ? -1 : overallAvg < TIER_BOUNDS.normal ? 0 : overallAvg < TIER_BOUNDS.moderate ? 1 : 2;

  // 평가된 영역 수 (최소 3개 영역에서 각 2회 이상 평가되어야 신뢰할 수 있음)
  const evaluatedDomains = (cognitive?.domainAverages ?? []).filter((d) => d.count >= 2).length;
  const isReliable = totalChecks >= 10 && evaluatedDomains >= 3;
  // 잠정(참고용) 등급 — 5회+2영역이면 '판정 보류' 대신 잠정 결과를 미리 보여줌(보호자가 기다리는 시간 단축)
  const isProvisional = !isReliable && totalChecks >= 5 && evaluatedDomains >= 2;
  const showLevel = isReliable || isProvisional;

  // CDR 기반 종합 위험도 등급
  const getCdrLevel = (avg: number): { level: string; desc: string; color: string; bgColor: string } => {
    if (avg < 0) return { level: "-", desc: "아직 평가 데이터가 부족합니다. 대화를 더 진행해주세요.", color: "text-zinc-400", bgColor: "bg-zinc-50" };
    if (!showLevel) return { level: "판정 보류", desc: `데이터가 부족하여 정확한 판정이 어렵습니다. 최소 3개 이상 영역에서 충분한 대화가 필요합니다. (현재 ${evaluatedDomains}개 영역, ${totalChecks}회 평가)`, color: "text-zinc-500", bgColor: "bg-zinc-50" };
    const prov = isProvisional ? " ※ 참고용 잠정 결과 — 대화가 더 쌓이면 정확해집니다" : "";
    const tag = isProvisional ? " (잠정)" : "";
    if (avg < TIER_BOUNDS.normal) return { level: "CDR 0" + tag, desc: "정상 — 인지 기능에 특이 사항이 없습니다" + prov, color: "text-green-700", bgColor: "bg-green-50" };
    if (avg < TIER_BOUNDS.mild) return { level: "CDR 0.5" + tag, desc: "관찰 필요 — 경미한 인지 변화가 관찰됩니다. 지속적인 모니터링을 권장합니다" + prov, color: "text-yellow-700", bgColor: "bg-yellow-50" };
    if (avg < TIER_BOUNDS.moderate) return { level: "CDR 1" + tag, desc: "경도 인지 저하 의심 — 전문의 상담을 권장합니다. 단, AI 분석은 참고용이며 정확한 진단은 전문의만 가능합니다" + prov, color: "text-orange-700", bgColor: "bg-orange-50" };
    return { level: "CDR 2+" + tag, desc: "인지 저하 가능성 높음 — 전문의 상담을 강력히 권장합니다. 본 결과는 AI 기반 선별 검사이며, 최종 진단은 반드시 전문의 상담이 필요합니다" + prov, color: "text-red-700", bgColor: "bg-red-50" };
  };
  const cdr = getCdrLevel(overallAvg);

  // 영역별 취약 분석
  const weakDomains = (cognitive?.domainAverages ?? [])
    .filter((d) => d.avg_score >= 1.0 && d.count >= 2)
    .sort((a, b) => b.avg_score - a.avg_score);

  const confirmDose = async (scheduleId: string, doseTime: string) => {
    const key = `${scheduleId}|${doseTime}`;
    if (todayConfirmed.includes(key)) return;
    try {
      const r = await fetch("/api/medications/check", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scheduleId, doseTime, status: "confirmed" }),
      });
      if (r.ok) {
        setTodayConfirmed((prev) => (prev.includes(key) ? prev : [...prev, key]));
        setWeekCompliance((prev) => (prev ? { ...prev, confirmed: prev.confirmed + 1 } : prev));
      }
    } catch { /* 무해화 */ }
  };

  return (
    <div className="min-h-screen bg-[#f0f2f5]">
      <header className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-3">
        <h1 className="text-lg font-semibold text-zinc-800">건강 모니터링</h1>
        <div className="flex items-center gap-2">
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowExport((v) => !v)}
              className="rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-200"
            >
              내보내기
            </button>
            {showExport && (
              <div className="absolute right-0 top-full z-10 mt-1 w-44 rounded-lg border border-zinc-200 bg-white py-1 shadow-lg">
                <a href="/api/export?type=chat" className="block px-4 py-2 text-sm text-zinc-700 hover:bg-zinc-50" onClick={() => setShowExport(false)}>
                  대화 기록 (CSV)
                </a>
                <a href="/api/export?type=assessment" className="block px-4 py-2 text-sm text-zinc-700 hover:bg-zinc-50" onClick={() => setShowExport(false)}>
                  인지 평가 (CSV)
                </a>
              </div>
            )}
          </div>
          <Link href="/chat" className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100">대화로 돌아가기</Link>
          <LogoutButton className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100" />
        </div>
      </header>

      <div className="mx-auto max-w-3xl px-4 py-6">
        {/* 요약 카드 */}
        <div className="mb-6 grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3">
          <div className="rounded-xl bg-white p-4 shadow-sm">
            <p className="text-xs text-zinc-500">인지 종합</p>
            <p className={`text-xl font-bold ${oi < 0 || !showLevel ? "text-zinc-400" : SCORE_TEXT[oi]}`}>
              {oi < 0 ? "미평가" : !showLevel ? "수집 중" : `${SCORE_SYMBOLS[oi]} ${SCORE_LABELS[oi]}`}
            </p>
            {overallAvg >= 0 && <p className="text-xs text-zinc-500">{overallAvg.toFixed(1)} / 2.0{!showLevel ? " (데이터 부족)" : isProvisional ? " (잠정)" : ""}</p>}
          </div>
          <div className="rounded-xl bg-white p-4 shadow-sm">
            <p className="text-xs text-zinc-500">총 평가</p>
            <p className="text-xl font-bold text-zinc-800">{totalChecks}회</p>
          </div>
          <div className="rounded-xl bg-white p-4 shadow-sm">
            <p className="text-xs text-zinc-500">이상 징후 (7일)</p>
            <p className={`text-xl font-bold ${(summary?.recentAnomaly ?? 0) > 0 ? "text-red-600" : "text-green-600"}`}>{summary?.recentAnomaly ?? 0}건</p>
          </div>
        </div>

        {/* CDR 종합 위험도 등급 */}
        <div className={`mb-6 rounded-xl p-4 shadow-sm ${cdr.bgColor}`}>
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs text-zinc-500">종합 위험도 (CDR 기반)</p>
              <p className={`text-2xl font-bold ${cdr.color}`}>{cdr.level}</p>
            </div>
            {isReliable && overallAvg >= 0.8 && (
              <span className="rounded-full bg-red-100 px-3 py-1 text-xs font-medium text-red-700">전문의 상담 권장</span>
            )}
          </div>
          <p className={`mt-2 text-sm ${cdr.color}`}>{cdr.desc}</p>
          {!isReliable && totalChecks > 0 && (
            <div className="mt-2 rounded-lg bg-zinc-100 px-3 py-2">
              <p className="text-xs text-zinc-500">
                신뢰도 조건: 최소 10회 평가 + 3개 이상 영역 (현재 {totalChecks}회, {evaluatedDomains}개 영역)
              </p>
              <div className="mt-1 h-1.5 rounded-full bg-zinc-200">
                <div className="h-full rounded-full bg-blue-400" style={{ width: `${Math.min(100, (totalChecks / 10) * 100)}%` }} />
              </div>
            </div>
          )}
          <p className="mt-2 text-[10px] text-zinc-400">* 본 결과는 AI 기반 선별 검사이며 의료 진단이 아닙니다</p>
        </div>

        {/* 인지 점수 추세 — 최근 vs 평소 (점수↑=이상↑) */}
        {cognitive?.trend && (() => {
          const t = cognitive.trend!;
          const tone = t.status === "급성악화" ? "text-red-700 bg-red-50" : t.status === "악화" ? "text-orange-700 bg-orange-50" : t.status === "개선" ? "text-green-700 bg-green-50" : "text-zinc-700 bg-zinc-50";
          const arrow = (t.status === "급성악화" || t.status === "악화") ? "▲ 악화" : t.status === "개선" ? "▼ 개선" : "= 비슷";
          return (
            <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
              <h2 className="mb-3 text-sm font-semibold text-zinc-700">인지 점수 추세 (최근 7일 vs 평소)</h2>
              <div className={`rounded-lg px-3 py-3 ${tone}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-lg font-bold">{arrow}</span>
                  <span className="text-sm">최근 {t.recentAvg.toFixed(2)} · 평소 {t.baselineAvg.toFixed(2)} (Δ{t.delta > 0 ? "+" : ""}{t.delta.toFixed(2)})</span>
                </div>
                {t.text && <p className="mt-1.5 text-sm leading-relaxed">{t.text}</p>}
              </div>
              <p className="mt-2 text-[11px] text-zinc-400">점수는 높을수록 인지 이상 신호가 많음을 뜻합니다.</p>
            </div>
          );
        })()}

        {/* 복약 일정 · 오늘 복용 확인 · 주간 이행률 */}
        {medications && medications.length > 0 && (
          <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-zinc-700">복약 일정 · 오늘</h2>
              <div className="flex items-center gap-2">
                {/* 이행률은 서버 계산(100% 상한) — null = 예정 0회(오늘 등록·첫 슬롯 전)라 배지 숨김(2026-12-11) */}
                {weekCompliance && weekCompliance.rate != null && (() => {
                  const pct = weekCompliance.rate;
                  const tone = pct >= 80 ? "bg-green-100 text-green-700" : pct >= 50 ? "bg-yellow-100 text-yellow-700" : "bg-red-100 text-red-700";
                  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}>이번 주 이행 {pct}%</span>;
                })()}
                <Link href="/mypage" className="text-xs text-blue-600 underline">편집</Link>
              </div>
            </div>
            <div className="space-y-2">
              {medications.map((m) => (
                <div key={m.id} className={`rounded-lg px-3 py-2.5 ${m.enabled ? "bg-blue-50" : "bg-zinc-50 opacity-60"}`}>
                  <div className="mb-1.5 text-sm font-medium text-zinc-800">{m.label}{!m.enabled && <span className="ml-1 text-xs text-zinc-400">(알림 꺼짐)</span>}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {m.times.map((tm) => {
                      const done = todayConfirmed.includes(`${m.id}|${tm}`);
                      return done ? (
                        <span key={tm} className="rounded-full bg-green-100 px-2.5 py-1 text-xs font-semibold text-green-700">✓ {tm} 복용함</span>
                      ) : (
                        <button
                          key={tm}
                          type="button"
                          onClick={() => confirmDose(m.id, tm)}
                          className="rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-blue-700 shadow-sm hover:bg-blue-100 focus:outline-none focus:ring-2 focus:ring-blue-300"
                        >
                          {tm} · 복용 확인
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-zinc-400">시각을 눌러 복용을 기록하세요. 이번 주 이행률로 챙김 정도를 확인할 수 있어요.</p>
          </div>
        )}

        {/* 응급 신호 요약 + 추세 */}
        {emergency && (emergency.summary.totalL1 + emergency.summary.totalL2 + emergency.summary.totalL3) > 0 && (
          <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-700">응급 신호</h2>
              {emergency.summary.last24hCount > 0 && (
                <span className="rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-semibold text-red-700">
                  최근 24시간 {emergency.summary.last24hCount}건
                </span>
              )}
            </div>

            <div className="mb-4 grid grid-cols-3 gap-2">
              <div className="rounded-lg bg-red-50 p-3 text-center">
                <p className="text-[11px] text-red-600">L3 즉시</p>
                <p className="text-lg font-bold text-red-700">{emergency.summary.totalL3}</p>
              </div>
              <div className="rounded-lg bg-orange-50 p-3 text-center">
                <p className="text-[11px] text-orange-600">L2 주의</p>
                <p className="text-lg font-bold text-orange-700">{emergency.summary.totalL2}</p>
              </div>
              <div className="rounded-lg bg-yellow-50 p-3 text-center">
                <p className="text-[11px] text-yellow-600">L1 관찰</p>
                <p className="text-lg font-bold text-yellow-700">{emergency.summary.totalL1}</p>
              </div>
            </div>

            {emergency.daily.length > 0 && (
              <div className="mb-4">
                <p className="mb-2 text-xs text-zinc-500">최근 14일 응급 신호 일별 발생</p>
                <div className="flex items-end gap-1">
                  {emergency.daily.map((d) => {
                    const total = d.l1 + d.l2 + d.l3;
                    const max = Math.max(...emergency.daily.map((x) => x.l1 + x.l2 + x.l3), 1);
                    const heightPct = (total / max) * 100;
                    return (
                      <div key={d.day} className="flex-1 flex flex-col items-center gap-0.5" title={`${d.day}: L1=${d.l1} L2=${d.l2} L3=${d.l3}`}>
                        <div className="w-full flex flex-col justify-end" style={{ height: 48 }}>
                          {d.l3 > 0 && <div className="w-full bg-red-500" style={{ height: `${(d.l3 / total) * heightPct}%` }} />}
                          {d.l2 > 0 && <div className="w-full bg-orange-400" style={{ height: `${(d.l2 / total) * heightPct}%` }} />}
                          {d.l1 > 0 && <div className="w-full bg-yellow-300" style={{ height: `${(d.l1 / total) * heightPct}%` }} />}
                        </div>
                        <span className="text-[9px] text-zinc-400">{formatShortDate(d.day)}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {emergency.recent.length > 0 && (
              <div>
                <p className="mb-2 text-xs text-zinc-500">최근 응급 발화</p>
                <div className="max-h-64 overflow-y-auto space-y-1.5">
                  {emergency.recent.slice(0, 10).map((e) => {
                    const lvlBg = e.emergencyLevel === 3 ? "bg-red-50 border-red-200" : e.emergencyLevel === 2 ? "bg-orange-50 border-orange-200" : "bg-yellow-50 border-yellow-200";
                    const lvlText = e.emergencyLevel === 3 ? "text-red-700" : e.emergencyLevel === 2 ? "text-orange-700" : "text-yellow-700";
                    const lvlLabel = e.emergencyLevel === 3 ? "L3" : e.emergencyLevel === 2 ? "L2" : "L1";
                    const time = new Date(e.createdAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
                    const isVisitor = e.speakerLabel === "visitor";
                    const toggleVisitor = async () => {
                      const next = isVisitor ? null : "visitor";
                      const r = await fetch("/api/messages/speaker", {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ messageId: e.id, label: next }),
                      });
                      if (r.ok && emergency) {
                        setEmergency({
                          ...emergency,
                          recent: emergency.recent.map((m) => m.id === e.id ? { ...m, speakerLabel: next } : m),
                        });
                      }
                    };
                    return (
                      <div key={e.id} className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 ${lvlBg} ${isVisitor ? "opacity-50" : ""}`}>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${lvlText} bg-white/60`}>{lvlLabel}</span>
                        <div className="flex-1 min-w-0">
                          <p className="text-xs text-zinc-700 truncate">{e.content}{isVisitor && <span className="ml-1 text-zinc-400">(방문객 발화)</span>}</p>
                          <p className="text-[10px] text-zinc-400">
                            {time}
                            {e.emergencyEvidence && <> · {e.emergencyEvidence}</>}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={toggleVisitor}
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${isVisitor ? "bg-zinc-200 text-zinc-600" : "bg-white/80 text-zinc-500 hover:bg-zinc-100"}`}
                          title={isVisitor ? "라벨 해제" : "방문객 발화로 표시 (집계 제외)"}
                        >
                          {isVisitor ? "복원" : "방문객"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 취약 영역 안내 */}
        {weakDomains.length > 0 && (
          <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
            <h2 className="mb-3 text-sm font-semibold text-zinc-700">주의가 필요한 영역</h2>
            <div className="space-y-2">
              {weakDomains.map((d) => (
                <div key={d.domain} className="flex items-center justify-between rounded-lg bg-red-50 px-3 py-2">
                  <span className="text-sm font-medium text-red-700">{DOMAIN_LABELS[d.domain] ?? d.domain}</span>
                  <span className="text-xs text-red-600">평균 {d.avg_score.toFixed(1)} ({d.count}회 평가)</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 영역별 점수 */}
        {cognitive && (
          <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
            <h2 className="mb-4 text-sm font-semibold text-zinc-700">영역별 인지 점수</h2>
            <div className="space-y-3">
              {Object.keys(DOMAIN_LABELS).map((domain) => {
                const item = cognitive.domainAverages.find((d) => d.domain === domain);
                const avg = item?.avg_score ?? -1;
                const ci = avg < 0 ? -1 : avg < TIER_BOUNDS.normal ? 0 : avg < TIER_BOUNDS.moderate ? 1 : 2;
                return (
                  <div key={domain}>
                    <div className="mb-1 flex justify-between">
                      <span className="text-sm text-zinc-700">{DOMAIN_LABELS[domain]}</span>
                      <span className={`text-xs font-medium ${ci < 0 ? "text-zinc-400" : SCORE_TEXT[ci]}`}>
                        {ci < 0 ? "미평가" : `${SCORE_SYMBOLS[ci]} ${avg.toFixed(1)} (${item!.count}회)`}
                      </span>
                    </div>
                    <div className="h-3 rounded-full bg-zinc-100">
                      {ci >= 0 && <div className={`h-full rounded-full ${SCORE_COLORS[ci]}`} style={{ width: `${Math.max(5, (avg / 2) * 100)}%` }} />}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="mt-3 text-xs text-zinc-400">0.0=정상 | 1.0=경계 | 2.0=주의</p>
          </div>
        )}

        {/* 14일 추세 — 이상 비율 + 스택 바 */}
        {cognitive && cognitive.dailyTrend.length > 0 && (
          <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
            <h2 className="mb-4 text-sm font-semibold text-zinc-700">최근 14일 추세</h2>
            <div className="space-y-4">
              {cognitive.dailyTrend.map((d) => {
                const total = d.check_count;
                const normalPct = total > 0 ? Math.round((d.normal / total) * 100) : 0;
                const borderPct = total > 0 ? Math.round((d.borderline / total) * 100) : 0;
                const warningPct = total > 0 ? Math.round((d.warning / total) * 100) : 0;
                const anomalyPct = borderPct + warningPct;
                return (
                  <div key={d.session_date}>
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-sm font-medium text-zinc-700">{formatShortDate(d.session_date)}</span>
                      <div className="flex items-center gap-3">
                        <span className={`text-xs font-semibold ${anomalyPct > 50 ? "text-red-600" : anomalyPct > 20 ? "text-yellow-600" : "text-green-600"}`}>
                          이상 {anomalyPct}%
                        </span>
                        <span className="text-xs text-zinc-400">{total}건</span>
                      </div>
                    </div>
                    {/* 스택 바 */}
                    <div className="flex h-4 overflow-hidden rounded-full bg-zinc-100">
                      {normalPct > 0 && (
                        <div className="flex items-center justify-center bg-green-400" style={{ width: `${normalPct}%` }}>
                          {normalPct >= 15 && <span className="text-[9px] font-medium text-white">{d.normal}</span>}
                        </div>
                      )}
                      {borderPct > 0 && (
                        <div className="flex items-center justify-center bg-yellow-400" style={{ width: `${borderPct}%` }}>
                          {borderPct >= 15 && <span className="text-[9px] font-medium text-white">{d.borderline}</span>}
                        </div>
                      )}
                      {warningPct > 0 && (
                        <div className="flex items-center justify-center bg-red-400" style={{ width: `${warningPct}%` }}>
                          {warningPct >= 15 && <span className="text-[9px] font-medium text-white">{d.warning}</span>}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="mt-4 flex justify-center gap-4 text-[10px] text-zinc-400">
              <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full bg-green-400" />정상</span>
              <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full bg-yellow-400" />경계</span>
              <span className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full bg-red-400" />주의</span>
            </div>
          </div>
        )}

        {/* 요약 리포트 */}
        {report && (
          <div className="mb-6 rounded-xl bg-white p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-700">요약 리포트</h2>
              <div className="flex rounded-lg bg-zinc-100 p-0.5">
                <button
                  type="button"
                  onClick={() => setReportPeriod("week")}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition ${reportPeriod === "week" ? "bg-white text-zinc-800 shadow-sm" : "text-zinc-500"}`}
                >
                  7일
                </button>
                <button
                  type="button"
                  onClick={() => setReportPeriod("month")}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition ${reportPeriod === "month" ? "bg-white text-zinc-800 shadow-sm" : "text-zinc-500"}`}
                >
                  30일
                </button>
              </div>
            </div>
            <p className="mb-3 text-sm leading-relaxed text-zinc-700">{report.summaryText}</p>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-zinc-50 px-2 py-2">
                <p className="text-lg font-bold text-zinc-800">{report.activeDays}일</p>
                <p className="text-[10px] text-zinc-400">대화 일수</p>
              </div>
              <div className="rounded-lg bg-zinc-50 px-2 py-2">
                <p className="text-lg font-bold text-zinc-800">{report.userMessages}건</p>
                <p className="text-[10px] text-zinc-400">사용자 발화</p>
              </div>
              <div className="rounded-lg bg-zinc-50 px-2 py-2">
                <p className={`text-lg font-bold ${report.anomalyCount > 0 ? "text-red-600" : "text-green-600"}`}>{report.anomalyCount}건</p>
                <p className="text-[10px] text-zinc-400">이상 징후</p>
              </div>
            </div>
            {report.riskDomains.length > 0 && (
              <div className="mt-3">
                <p className="mb-1 text-xs font-medium text-red-600">주의 영역</p>
                <div className="flex flex-wrap gap-1">
                  {report.riskDomains.map((d) => (
                    <span key={d.label} className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">
                      {d.label} ({d.avgScore.toFixed(1)})
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 최근 기록 */}
        <div className="rounded-xl bg-white shadow-sm">
          <h2 className="border-b border-zinc-100 px-4 py-3 text-sm font-semibold text-zinc-700">최근 인지 평가 기록</h2>
          {(!cognitive || cognitive.assessments.length === 0) ? (
            <p className="px-4 py-8 text-center text-zinc-400">아직 기록이 없습니다. 대화를 통해 자동으로 수집됩니다.</p>
          ) : (
            <ul className="divide-y divide-zinc-100">
              {cognitive.assessments.map((a, i) => {
                const si = Math.min(2, Math.max(0, a.score));
                return (
                  <li key={`${a.domain}-${i}`} className="px-4 py-3">
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="text-sm font-medium text-zinc-700">{DOMAIN_LABELS[a.domain] ?? a.domain}</span>
                        <span className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${si === 0 ? "bg-green-100 text-green-700" : si === 1 ? "bg-yellow-100 text-yellow-700" : "bg-red-100 text-red-700"}`}>
                          {SCORE_SYMBOLS[si]} {SCORE_LABELS[si]}
                        </span>
                        {a.evidence && <p className="mt-1 text-sm text-zinc-600">&ldquo;{a.evidence}&rdquo;</p>}
                        {a.note && <p className="mt-0.5 text-xs text-zinc-400">{a.note}</p>}
                      </div>
                      <span className="ml-3 shrink-0 text-xs text-zinc-400">{a.session_date}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
