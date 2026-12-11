/**
 * 최근 7일 복약 이행률 — 보호자 요약·의사 화면(/api/expert/patients/[id])과 대시보드(/api/medications)의 단일 출처.
 *
 * 결함(2026-12-11 실측): 예정 = (켜진 스케줄의 하루 시각 수) × 7로 고정해, 오늘 등록한 스케줄에 1회 복용을 확인해도
 *   보호자 요약에 "1회 복용 확인 / 예정 7회 · 14%"(빨강), 의사 화면에 "이번 주 이행 14%"가 떴다.
 *   등록 전 날짜와 아직 오지 않은 오늘 슬롯까지 '예정'에 넣었기 때문이다.
 *
 * 정의 — 창 = KST 오늘-6일 ~ 오늘(7일):
 *   예정 = 켜진 스케줄의 슬롯 중 KST 예정 시각이 (등록 시각 − 알림 유효 30분) 이상·지금 이하인 것.
 *     알림(findDueSlot)은 정시~정시+30분 안이면 울리므로, 정시를 막 지나 등록한 슬롯도 알림·복용 기록이 생긴다 —
 *     그 슬롯을 예정에서 빼면 확인 1·예정 0으로 이행률이 숨었다(2026-12-11 08:54 슬롯을 08:55에 등록한 실측).
 *   확인 = 같은 창의 confirmed 기록 수 — 호출부가 adherenceWindow()의 from~to로 센다
 *   이행률 = 확인/예정(100% 상한). 예정 0이면 null(집계 전) — 화면은 0%·빨강 대신 숨긴다.
 * 한계: times 수정·켜고 끈 이력은 남지 않아, 지금 설정을 등록 시점부터 소급 적용한다.
 *
 * lib/chat/medication.ts에 두지 않은 이유: 그 파일은 클라이언트(chat·live 화면)도 import한다 —
 *   여기서 쓰는 lib/chat/time.ts가 시스템 프롬프트 상수(constants.ts)를 끌고 들어가지 않게 서버 전용으로 분리.
 */
import type { MedicationSchedule } from "@/generated/prisma/client/client";
import { normalizeTimes, slotToTodayDate, TOLERANCE_MS } from "@/lib/chat/medication";
import { toKstDateString } from "@/lib/chat/time";

const ADHERENCE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000; // KST는 일광절약시간이 없어 하루 = 24시간

export interface WeekCompliance { confirmed: number; expected: number; rate: number | null }

/** medication_log.taken_date 비교용 KST 날짜 창(양끝 포함, "YYYY-MM-DD"). */
export function adherenceWindow(now: Date = new Date()): { from: string; to: string } {
  return {
    from: toKstDateString(new Date(now.getTime() - (ADHERENCE_DAYS - 1) * DAY_MS)),
    to: toKstDateString(now),
  };
}

export function weeklyAdherence(
  schedules: Pick<MedicationSchedule, "times" | "enabled" | "createdAt">[],
  confirmed: number,
  now: Date = new Date(),
): WeekCompliance {
  const nowMs = now.getTime();
  let expected = 0;
  for (const s of schedules) {
    if (!s.enabled) continue;
    const createdMs = s.createdAt.getTime();
    for (const t of normalizeTimes(s.times)) {
      const todayMs = slotToTodayDate(t, now)!.getTime(); // normalizeTimes가 유효한 HH:MM만 남긴다
      for (let d = 0; d < ADHERENCE_DAYS; d++) {
        const slotMs = todayMs - d * DAY_MS;
        if (slotMs + TOLERANCE_MS >= createdMs && slotMs <= nowMs) expected++;
      }
    }
  }
  const rate = expected > 0 ? Math.min(100, Math.round((confirmed / expected) * 100)) : null;
  return { confirmed, expected, rate };
}
