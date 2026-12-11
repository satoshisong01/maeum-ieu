/**
 * fact-checker 이름 후보 오추출 — 2026-12-11 김장 대화 오발동 재현.
 *
 * 어르신이 질문도 안 했는데("그래서 올겨울 김치 걱정은 없어. 든든하지.") 답이 통째로
 *   "할머니, 죄송해요. 가족분 정보를 민지가 정확히 알지 못해서요. 혹시 다시 한 번 말씀해주실 수 있으세요?"로 바뀌었다.
 *   원래 답은 로그에 없다(개인정보 미로깅) — 그 턴에 나왔을 법한 답으로 재현했다.
 *   원인 ① 이름 후보 추출이 '든든한 아드님'·'아드님이 효자시네요'·'아드님 덕분이네요' 같은 일반어를 이름으로 잡았다.
 *   원인 ② 짧아진 답을 바꾸는 문구가 최근 발화에 '아들'만 있어도 "가족분 정보를 모른다"로 나갔다.
 */
import { describe, it, expect } from "vitest";
import { extractNameCandidates, factCheckResponse } from "@/lib/chat/fact-checker";
import type { FullProfile } from "@/lib/chat/profile";

const EMPTY: FullProfile = { family: [], profile: null, facts: [] };
/** 직전 두 턴(이력) — 아들 이야기는 했지만 이름은 말한 적 없다 */
const PRIOR = "김장은 지난달에 아들네랑 같이 했어. 배추를 스무 포기나 했지. 아들이 일 끝나고 와서 무거운 건 다 날라 줬어.";
/** 마지막 발화 — 질문이 아니다 */
const CURRENT = "그래서 올겨울 김치 걱정은 없어. 든든하지.";

const check = (aiText: string, over: Partial<Parameters<typeof factCheckResponse>[0]> = {}) =>
  factCheckResponse({
    aiText, profile: EMPTY, recentUserText: PRIOR, memories: "", honorific: "할머니",
    companionName: "민지", currentUserText: CURRENT, ...over,
  });

/** 그 턴에 나왔을 법한 답 — 사람 이름이 하나도 없다. 괄호 안은 예전에 이름으로 잡히던 말 */
const PLAUSIBLE_REPLIES: Array<[string, string]> = [
  ["아드님이 효자시네요. 겨우내 든든하시겠어요.", "효자"],
  ["아드님이 효자이시네요. 올겨울 김치 걱정은 없으시겠어요.", "효자이"],
  ["효자 아드님을 두셨네요. 올겨울은 걱정 없으시겠어요.", "효자"],
  ["든든한 아드님 덕분에 올겨울은 김치 걱정 없으시겠어요. 수육도 한번 해 드세요.", "든든한"],
  ["듬직한 아드님이 계셔서 든든하시겠어요. 묵은지는 어떻게 드세요?", "듬직한"],
  ["다정한 아드님 덕에 걱정 없으시겠네요. 배추 스무 포기면 겨우내 넉넉하겠어요.", "다정한"],
  ["고마운 아드님이네요. 겨우내 든든하시겠어요.", "고마운"],
  ["멋진 아드님이시네요. 겨우내 든든하시겠어요.", "멋진"],
  ["그런 아드님이 있으니 얼마나 든든하세요. 묵은지 찌개도 맛있겠어요.", "그런"],
  ["일 끝나고 와주신 아드님이 참 고마우시겠어요. 올겨울은 김치 걱정 없으시겠네요.", "와주신"],
  ["아드님이 듬직하시네요. 묵은지 되면 찌개 끓여 드세요.", "듬직하"],
  ["아드님이 고생이 많으셨겠어요. 겨우내 든든하시겠어요.", "고생"],
  ["아드님이 최고세요. 배추 스무 포기면 겨우내 넉넉하겠어요.", "최고"],
  ["아드님 덕분이네요. 겨우내 든든하시겠어요.", "덕분"],
  ["아드님이 보배시네요. 겨우내 든든하시겠어요.", "보배"],
  ["아드님이 일꾼이시네요. 겨우내 든든하시겠어요.", "일꾼이"],
  ["아드님이 바쁘시죠? 김치 걱정 없으시니 다행이에요.", "바쁘"],
  ["아드님은 건강하시죠? 올겨울 든든하시겠어요.", "건강하"],
  ["아드님 내외분이 다 도와주셨군요. 겨우내 든든하시겠어요.", "내외분"],
  // 높임 '-님' 낱말 중간부터 잡던 것 — '며느님이랑'의 '느님이랑'
  ["며느님이랑 아드님이 같이 오셨군요. 겨우내 든든하시겠어요.", "느님이랑"],
  // 강조 조사 '이야'(= ~는 말할 것도 없이) — 문장이 이어지면 이름의 친근 계사가 아니다
  ["수육이야 말할 것도 없고요. 올겨울 김치는 걱정 없으시겠어요.", "수육"],
];

describe("extractNameCandidates — 일반어를 이름으로 잡지 않는다 (2026-12-11 김장 대화)", () => {
  it.each(PLAUSIBLE_REPLIES)("%s (예전 오추출: %s)", (reply) => {
    expect([...extractNameCandidates(reply)]).toEqual([]);
  });
});

describe("factCheckResponse — 그 턴의 정상 답을 건드리지 않는다", () => {
  it.each(PLAUSIBLE_REPLIES)("%s", (reply) => {
    const r = check(reply);
    expect(r.removed).toEqual([]);
    expect(r.cleaned).toBe(reply);
  });
});

describe("환각 이름 보호는 그대로 (재미·영민·준호 회귀)", () => {
  it("'큰아드님 이름은 재미예요' — 근거 없는 이름 문장은 지운다", () => {
    const r = factCheckResponse({ aiText: "큰아드님 이름은 재미예요. 정말 훌륭한 분이세요. 자랑스러우시겠어요.", profile: EMPTY, recentUserText: "", memories: "", honorific: "할머니" });
    expect(r.cleaned).not.toContain("재미");
    expect(extractNameCandidates("큰아드님 이름은 재미예요.")).toContain("재미");
  });

  it("'큰아드님은 재미시죠?' — 서술 자리의 이름도 계속 잡는다", () => {
    expect(extractNameCandidates("큰아드님은 재미시죠?")).toContain("재미");
    expect(check("큰아드님은 재미시죠? 요즘 바쁘시겠어요.").cleaned).not.toContain("재미");
  });

  it("'준호 아드님' — 호칭 앞 이름은 계속 잡는다", () => {
    expect(extractNameCandidates("준호 아드님이 효자시네요.")).toContain("준호");
  });

  it("'영민이가' — 근거 없으면 지우고, 사용자가 말한 이름이면 둔다", () => {
    const ai = "영민이가 어제 다녀갔다니 반가우셨겠어요. 김장은 잘 끝내셨어요?";
    expect(check(ai).cleaned).not.toContain("영민");
    expect(check(ai, { recentUserText: `${PRIOR} 어제 영민이가 왔어.` }).cleaned).toBe(ai);
  });
});

describe("짧아진 답의 대체 문구 — 가족을 '물었을 때'만 가족 정보 문구", () => {
  it("질문이 아니면(관찰된 흐름) 남은 문장을 그대로 낸다 — 되묻지 않는다", () => {
    const r = check("준호 아드님이 효자시네요. 겨우내 든든하시겠어요.");
    expect(r.removed).toHaveLength(1);
    expect(r.cleaned).toBe("겨우내 든든하시겠어요.");
  });

  it("질문이 아니고 남은 문장도 없으면 부드럽게 대화를 잇는다 — '가족분 정보'·'다시 한 번' 없음", () => {
    const r = check("준호 아드님이 효자시네요!");
    expect(r.cleaned).toContain("할머니");
    expect(r.cleaned).not.toContain("가족분 정보");
    expect(r.cleaned).not.toContain("다시 한 번");
  });

  it("호칭만 남은 조각('할머니!')은 답으로 내지 않는다", () => {
    const r = check("할머니! 준호 아드님이 효자시네요.");
    expect(r.cleaned).not.toBe("할머니!");
    expect(r.cleaned).not.toContain("가족분 정보");
  });

  it("가족 이름을 물었으면 가족 정보 문구 — 동반자 이름을 따른다", () => {
    const r = check("큰아드님 성함은 준호세요.", { currentUserText: "우리 큰아들 이름 기억나?", companionName: "지윤" });
    expect(r.cleaned).toContain("가족분 정보를");
    expect(r.cleaned).toContain("지윤이가");
  });

  it("'막내아들 이름이 뭐였지'(물음표 없음)도 질문으로 본다", () => {
    const r = check("준호 아드님이세요!", { currentUserText: "막내아들 이름이 뭐였지", recentUserText: "막내아들 이름이 뭐였지" });
    expect(r.cleaned).toContain("가족분 정보를 민지가");
  });

  it("가족과 무관한 질문이면 가족 정보 문구를 쓰지 않는다", () => {
    const r = check("준호 아드님이 효자시네요!", { currentUserText: "오늘 날씨 어때?" });
    expect(r.cleaned).not.toContain("가족분 정보");
  });
});
