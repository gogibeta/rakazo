import type { AdapterContext, DecisionProvider } from "@rakazo/adapter-kit";

export type BrowserDecisionOperation =
  | "CLICK"
  | "TYPE_TEXT"
  | "SCROLL_DOWN"
  | "SCROLL_UP"
  | "WAIT"
  | "DONE"
  | "BLOCKED";

export interface BrowserActionDecision {
  operation: BrowserDecisionOperation;
  operationConfidence: number;
  targetRef?: string;
  targetConfidence?: number;
}

const MAX_CANDIDATE_REFS = 40;
const SNAPSHOT_LINE_REF = /\[([a-zA-Z]\w*)\]\s*$/;
const SNAPSHOT_PREFIX_REF = /^\[@(\d+)\]/;

/**
 * Extracts indexed interactive element candidates (`[e1]`, `[e2]`, ...) from an accessibility
 * snapshot for single-pass JEV / DREX action selection (inspired by `browser-use/jev-ultrafast`).
 */
export function extractSnapshotCandidates(
  snapshot: string,
  limit = MAX_CANDIDATE_REFS,
): Array<{ ref: string; line: string }> {
  const candidates: Array<{ ref: string; line: string }> = [];
  const seen = new Set<string>();
  for (const raw of snapshot.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const suffixMatch = SNAPSHOT_LINE_REF.exec(line);
    const prefixMatch = suffixMatch ? null : SNAPSHOT_PREFIX_REF.exec(line);
    const ref = suffixMatch?.[1] ?? (prefixMatch?.[1] ? `@${prefixMatch[1]}` : undefined);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    candidates.push({ ref, line: line.slice(0, 180) });
    if (candidates.length >= limit) break;
  }
  return candidates;
}

/**
 * Single-pass speculative fan-out browser action selection using JEV or DREX (`/v1/systemone`).
 * Evaluates BOTH the next browser operation (`CLICK`, `TYPE_TEXT`, `SCROLL_DOWN`, `SCROLL_UP`,
 * `WAIT`, `DONE`, `BLOCKED`) and the best candidate target element ref in one parallel call.
 */
export async function selectBrowserActionWithDecision(
  decision: DecisionProvider,
  model: string,
  input: { goal: string; url: string; snapshot: string },
  context: AdapterContext,
): Promise<BrowserActionDecision | null> {
  const candidates = extractSnapshotCandidates(input.snapshot);
  const candidateCriteria: Record<string, string> = {};
  for (const c of candidates) {
    candidateCriteria[c.ref] = c.line;
  }

  const questions: Record<
    string,
    { type: "choice"; instructions: string; criteria: Record<string, string> }
  > = {
    operation: {
      type: "choice",
      instructions: `Choose the single best next browser action to achieve the user's goal: ${input.goal}`,
      criteria: {
        CLICK: "Click a link, button, checkbox, tab, or menu item on the page.",
        TYPE_TEXT: "Type text into a textbox, search bar, or input field.",
        SCROLL_DOWN: "Scroll down to reveal more content below the fold.",
        SCROLL_UP: "Scroll up to see earlier content.",
        WAIT: "Wait briefly for loading content or a challenge to finish.",
        DONE: "The user's goal is already complete on the current page.",
        BLOCKED: "Blocked by login, captcha, paywall, or missing required input.",
      },
    },
  };

  if (candidates.length >= 2) {
    questions.target = {
      type: "choice",
      instructions: `If clicking or typing to achieve "${input.goal}", choose the exact element ref to interact with.`,
      criteria: candidateCriteria,
    };
  }

  try {
    const result = await decision.decide(
      {
        model,
        state: {
          url: input.url,
          goal: input.goal,
          elements: candidates.map((c) => c.line),
        },
        questions,
      },
      context,
    );
    const opAnswer = result.answers.operation;
    if (opAnswer?.type !== "choice") return null;
    const operation = opAnswer.choice as BrowserDecisionOperation;
    const targetAnswer = result.answers.target;
    const targetRef =
      targetAnswer?.type === "choice"
        ? targetAnswer.choice
        : candidates.length === 1 && (operation === "CLICK" || operation === "TYPE_TEXT")
          ? candidates[0]?.ref
          : undefined;
    return {
      operation,
      operationConfidence: opAnswer.confidence ?? 0,
      ...(targetRef ? { targetRef } : {}),
      ...(targetAnswer?.type === "choice" && targetAnswer.confidence !== undefined
        ? { targetConfidence: targetAnswer.confidence }
        : {}),
    };
  } catch {
    return null;
  }
}
