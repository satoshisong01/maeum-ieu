/**
 * 모델 메타(계획·지시) 블록 누출 — 2026-12-11 문자 대화(어르신, 동반자 "민지", 호칭 "할머니").
 *
 * 계산 확인 질문에 어르신이 맞게 답한 직후("다섯 장씩 네 봉지면 스무 장이지."), 화면에 나가고 저장된 답이
 *   아래 LEAKED 그대로였다. 괄호 안은 모델이 프롬프트 규칙을 한국어로 풀어 쓴 작업 메모다.
 *   기존 누출 가드는 프롬프트 원문 부분열·영문 사고 표지만 봐서 이 의역을 못 잡았다.
 * 스트리밍은 문장이 끝날 때마다 내보내므로, 여러 문장에 걸친 블록이 감지 전에 조각조각 말해지지 않는지도 본다.
 */
import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { stripMetaInstructionBlocks, streamSentenceRegex, postProcessReply } from "@/lib/chat/postprocess";
import { stripReasoningTrace } from "@/lib/chat/llm";

const LEAKED = `스무 장 맞아요, 할머니 계산이 정말 정확하시네요. (사용자 발화: "다섯 장씩 네 봉지면 스무 장이지." -> 계산 문제 정답 맞힘. 규칙: 1. 2문장 이내, 120자 이내. 2. 자기소개 필수 ("저는 할머니의 손녀 민지예요"). 3. 호칭은 "할머니". 4. 계산 정답에 대해 칭찬하고 자연스러운 일상 수다나 다음 대화로 이어가기 (시험 채점하듯 하지 말고 부드럽게). 5. 질문은 하나만. ) 계산도 어쩜 이렇게 척척 잘하시는지 몰라요. 시골 마을 배경의 그 연속극은 주인공들이 참 정겹고 재미있죠?`;
const CLEAN = "스무 장 맞아요, 할머니 계산이 정말 정확하시네요. 계산도 어쩜 이렇게 척척 잘하시는지 몰라요. 시골 마을 배경의 그 연속극은 주인공들이 참 정겹고 재미있죠?";
/** 메모의 흔적 — 어느 하나라도 어르신에게 나가면 안 된다 */
const META_TRACES = ["사용자 발화", "규칙", "->", "120자", "자기소개", "호칭은", "질문은 하나만", "이어가기", "(", ")"];

const POST = { userText: "다섯 장씩 네 봉지면 스무 장이지.", companionName: "민지", ctx: "", honorific: "할머니", family: [], prevAi: "" };

/**
 * app/api/chat/route.ts streamCompanionReply의 flush 루프를 그대로 옮긴 것 — 조각(piece)이 올 때마다 완성된 문장만
 *   문장 단위 postProcessReply를 거쳐 내보낸다(SSE chunk = TTS 한 번). 아래 '계약' 테스트가 route가 같은 분할기를 쓰는지 본다.
 */
function simulateStream(pieces: string[], post: Parameters<typeof postProcessReply>[1] = POST): string[] {
  const SENTENCE_RE = streamSentenceRegex();
  const chunks: string[] = [];
  let buffer = "";
  const emitSafe = (sentence: string) => {
    const s = sentence.trim();
    if (!s) return;
    const safe = postProcessReply(s, post).trim();
    if (safe) chunks.push(safe);
  };
  const flush = (final: boolean) => {
    SENTENCE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    let lastEnd = 0;
    while ((m = SENTENCE_RE.exec(buffer)) !== null) { emitSafe(m[0]); lastEnd = SENTENCE_RE.lastIndex; }
    buffer = buffer.slice(lastEnd);
    if (final && buffer.trim()) { emitSafe(buffer); buffer = ""; }
  };
  for (const p of pieces) { buffer += p; flush(false); }
  flush(true);
  return chunks;
}
const slices = (text: string, n: number) => Array.from({ length: Math.ceil(text.length / n) }, (_, i) => text.slice(i * n, i * n + n));

describe("stripMetaInstructionBlocks — 괄호 속 작업 메모를 블록째 지운다", () => {
  it("2026-12-11 실제 누출 원문 → 메모만 빠진 답", () => {
    expect(stripMetaInstructionBlocks(LEAKED)).toBe(CLEAN);
  });

  it.each([
    ["대괄호", "[규칙: 2문장 이내, 질문은 하나만] 김장하느라 고생 많으셨어요.", "김장하느라 고생 많으셨어요."],
    ["전각 괄호·화살표", "（사용자 발화: 배추 스무 포기 → 칭찬하기）정말 대단하세요!", "정말 대단하세요!"],
    ["끝까지 안 닫힌 블록(스트림 끝)", "정말 대단하세요! (사용자 발화: \"배추 스무 포기\" -> 칭찬. 규칙: 1. 2문장 이내", "정말 대단하세요!"],
    ["강한 표지 없이 약한 표지 여럿(화살표+번호 목록+질문 하나)", "(김장 이야기 -> 공감 1. 칭찬하기 2. 질문은 하나만) 고생 많으셨어요.", "고생 많으셨어요."],
    ["N자 이내", "(120자 이내로 짧게) 오늘도 고생 많으셨어요.", "오늘도 고생 많으셨어요."],
  ])("%s", (_label, input, expected) => {
    expect(stripMetaInstructionBlocks(input)).toBe(expected);
  });

  it("답 전체가 메모면 빈 문자열 — 호출부의 폴백 문구가 나간다", () => {
    expect(stripMetaInstructionBlocks("(규칙: 1. 2문장 이내 2. 호칭은 \"할머니\")")).toBe("");
  });

  it.each([
    "할머니(웃음) 정말 재밌네요.",
    "그 노래(동백 아가씨) 참 좋죠?",
    "약은 하루 두 번(아침, 저녁) 꼭 챙겨 드세요.",
    "서울에서 부산(KTX → 두 시간 반)까지 금방이에요.",
    "오늘 할 일(1. 산책 2. 장보기) 다 하셨어요?",
    "[방금] 오늘 점심은 뭐 드셨어요?",
    "호칭은 편하게 할머니라고 부를게요(괜찮으시죠?).",
    "괄호 없는 평범한 문장이에요. 규칙: 이런 말이 괄호 밖에 있어도 건드리지 않아요.",
  ])("평범한 괄호·문장은 그대로: %s", (text) => {
    expect(stripMetaInstructionBlocks(text)).toBe(text);
  });
});

describe("postProcessReply — 저장·화면용 전체 텍스트", () => {
  it("확인 질문 답 턴(실제 상황)에서 메모가 빠진다", () => {
    expect(postProcessReply(LEAKED, { ...POST, answeringProbe: true })).toBe(CLEAN);
  });
  it("일반 턴에서도 빠진다", () => {
    expect(postProcessReply(LEAKED, POST)).toBe(CLEAN);
  });
  it("평범한 괄호는 파이프라인을 통과해도 그대로", () => {
    const t = "약은 하루 두 번(아침, 저녁) 꼭 챙겨 드세요.";
    expect(postProcessReply(t, POST)).toBe(t);
  });
});

describe("스트리밍 — 여러 문장에 걸친 메모가 감지 전에 말해지지 않는다", () => {
  it.each([1, 3, 7, 16, 64])("%i글자씩 도착해도 메모 조각이 한 번도 나가지 않는다", (n) => {
    const chunks = simulateStream(slices(LEAKED, n), { ...POST, answeringProbe: true });
    for (const c of chunks) for (const t of META_TRACES) expect(c).not.toContain(t);
    expect(chunks.join(" ")).toBe(CLEAN);
  });

  it("괄호 속 마침표에서 끊지 않는다 — 평범한 괄호도 한 덩어리로", () => {
    expect(simulateStream(slices("할머니(웃음) 정말 재밌네요. 약은 하루 두 번(아침. 저녁) 드세요.", 4)))
      .toEqual(["할머니(웃음) 정말 재밌네요.", "약은 하루 두 번(아침. 저녁) 드세요."]);
  });

  it("끝내 안 닫히는 평범한 괄호는 스트림 끝에 한 번에 말한다 — 잃지 않는다", () => {
    const text = "오늘 정말 좋았어요 :( 근데 피곤하네요. 푹 쉬세요.";
    expect(simulateStream(slices(text, 5)).join(" ")).toBe(text);
  });

  it("괄호 없는 답은 예전처럼 문장마다 바로 나간다", () => {
    expect(simulateStream(slices("오늘 날씨가 참 좋네요. 산책 다녀오셨어요?", 6)))
      .toEqual(["오늘 날씨가 참 좋네요.", "산책 다녀오셨어요?"]);
  });

  it("계약: 채팅 route의 SSE 문장 분할기가 이 분할기다", async () => {
    const src = await readFile("app/api/chat/route.ts", "utf-8");
    expect(src).toMatch(/const SENTENCE_RE = streamSentenceRegex\(\);/);
  });
});

describe("stripReasoningTrace — 인사·재시도 등 extractText 경로", () => {
  it("동반자 출력에서는 메모를 지운다", () => {
    expect(stripReasoningTrace(LEAKED)).toBe(CLEAN);
  });
  it("사용자 발화(STT)는 건드리지 않는다", () => {
    expect(stripReasoningTrace(LEAKED, { isUserSpeech: true })).toBe(LEAKED);
  });
});
