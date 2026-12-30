import type {
  AgentPermissionAction,
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { MAX_TOOL_OUTPUT_CHARS } from "../../shared/voice";
import { resolveAgent, type PaseoApi } from "../paseo-tools";
import {
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  isQuestionAnswered,
  parseQuestionFormQuestions,
  questionShowsTextInput,
  shouldSubmitEmptyOnDismiss,
  type QuestionFormQuestion,
  type QuestionOtherTexts,
  type QuestionSelections,
} from "./question-form";
import { stringArg, type DuplexTool, type ToolRuntime } from "./types";

type AgentEntry = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

const RESPOND_TIMEOUT_MS = 15_000;

function clipText(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  return value.slice(0, Math.max(0, limit - 3)).trimEnd() + "...";
}

function oneLine(text: string, limit = 200): string {
  return clipText(String(text ?? "").split(/\s+/).join(" "), limit);
}

function shortId(id: string): string {
  return id.slice(0, 7);
}

function displayName(agent: AgentEntry): string {
  return oneLine(String(agent.title ?? "(untitled)"), 72);
}

function safeError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const cleaned = message.split(/\s+/).join(" ").trim();
  return cleaned ? clipText(cleaned, 300) : fallback;
}

async function refreshAgent(
  handle: AgentHandle,
  fallback: AgentEntry,
  action: string,
): Promise<AgentEntry> {
  let result: Awaited<ReturnType<AgentHandle["refresh"]>>;
  try {
    result = await handle.refresh();
  } catch (error) {
    throw new Error(
      `Could not refresh session ${displayName(fallback)} (${shortId(fallback.id)}) before ${action}: ${safeError(error, "refresh failed")}. Try again before answering.`,
    );
  }
  return result?.agent ?? handle.current() ?? fallback;
}

interface PreparedRequest {
  agent: AgentEntry;
  handle: AgentHandle;
  request: AgentPermissionRequest;
}

async function prepareRequest(
  runtime: ToolRuntime,
  target: string,
  requestId: string,
  action: string,
): Promise<PreparedRequest> {
  const id = String(requestId ?? "").trim();
  if (!id) {
    throw new Error(`requestId is empty. Call paseo_list_questions first, then ${action} with its requestId.`);
  }
  const resolved = await resolveAgent(runtime.paseo, target);
  const agent = await refreshAgent(resolved.handle, resolved.agent, action);
  const pending = agent.pendingPermissions ?? resolved.handle.pendingPermissions;
  if (!Array.isArray(pending)) {
    throw new Error(
      `Pending permissions are not available for ${displayName(agent)} (${shortId(agent.id)}), so request ${id} cannot be verified. Try again, or check the session in Paseo.`,
    );
  }
  const request = pending.find((candidate) => candidate.id === id);
  if (!request) {
    throw new Error(
      `Request ${id} is no longer pending for ${displayName(agent)} (${shortId(agent.id)}). It may already have been answered or dismissed. Call paseo_list_questions again and use a current requestId.`,
    );
  }
  return { agent, handle: resolved.handle, request };
}

async function sendResponse(
  handle: AgentHandle,
  requestId: string,
  response: AgentPermissionResponse,
  context: string,
): Promise<void> {
  try {
    await handle.respondToPermission({
      requestId,
      response,
      wait: true,
      timeoutMs: RESPOND_TIMEOUT_MS,
    });
  } catch (error) {
    throw new Error(
      `The host did not confirm ${context} for request ${requestId}: ${safeError(error, "response was rejected")}. The request may still be pending. Call paseo_list_questions before retrying, and do not retry blindly.`,
    );
  }
}

function pendingConfirmation(
  runtime: ToolRuntime,
  summary: string,
  run: () => Promise<string>,
): string {
  const pending = runtime.confirmations.request({ summary, run });
  return (
    `Pending confirmation ${pending.id}: ${pending.summary}\n` +
    `Read this summary back to the user, and call voice_confirm_action with actionId "${pending.id}" and confirmation "yes" only after the user clearly says yes. Do not act on it until then.`
  );
}

function describeDetail(request: AgentPermissionRequest): string | undefined {
  const detail = request.detail;
  if (!detail || typeof detail !== "object") return undefined;
  switch (detail.type) {
    case "shell":
      return `shell command: ${oneLine(detail.command, 400)}${detail.cwd ? ` (cwd ${detail.cwd})` : ""}`;
    case "read":
      return `read ${detail.filePath}`;
    case "write":
      return `write ${detail.filePath}`;
    case "edit":
      return `edit ${detail.filePath}`;
    case "search":
      return `search: ${oneLine(detail.query, 300)}`;
    case "fetch":
      return `fetch ${detail.url}`;
    case "plan":
      return `plan: ${oneLine(detail.text, 800)}`;
    case "plain_text":
      return detail.text ? oneLine(detail.text, 400) : detail.label;
    case "sub_agent":
      return `sub-agent${detail.description ? `: ${oneLine(detail.description, 300)}` : ""}`;
    case "worktree_setup":
      return `worktree ${detail.worktreePath} on branch ${detail.branchName}`;
    case "unknown":
      return clipText(JSON.stringify(detail.input ?? detail.output ?? {}), 400);
    default:
      return undefined;
  }
}

function describeInput(request: AgentPermissionRequest): string | undefined {
  if (!request.input || typeof request.input !== "object") return undefined;
  return clipText(JSON.stringify(request.input), 500);
}

function summarizeRequest(request: AgentPermissionRequest): string {
  if (request.kind === "question") {
    const questions = parseQuestionFormQuestions(request.input);
    if (questions) {
      return `${questions.length} question(s): ${oneLine(questions.map((q) => q.header).join(", "), 120)}`;
    }
  }
  return (
    describeDetail(request) ??
    (request.description ? oneLine(request.description, 140) : undefined) ??
    (request.input ? clipText(JSON.stringify(request.input), 140) : "no detail available")
  );
}

function formatActions(request: AgentPermissionRequest): string[] {
  const actions = request.actions ?? [];
  if (actions.length === 0) {
    return ["Actions: none available. Use paseo_read_question to check, or paseo_dismiss_question to drop this card."];
  }
  const lines = ["Actions:"];
  for (const action of actions) {
    const intent = action.intent ? `, intent=${action.intent}` : "";
    lines.push(`- ${action.id}: ${action.label} (${action.behavior}${intent})`);
  }
  return lines;
}

function formatQuestionRequest(request: AgentPermissionRequest): string[] {
  const questions = parseQuestionFormQuestions(request.input);
  if (!questions) {
    return [
      "Questions: could not parse this question card. Do not answer it by voice.",
      ...(describeInput(request) ? [`Input: ${describeInput(request)}`] : []),
    ];
  }
  const lines: string[] = [];
  questions.forEach((question, index) => {
    lines.push(`Question ${index + 1} [${question.header}]: ${question.question}`);
    if (question.options.length === 0) {
      lines.push("  Options: none. This is a free-text question.");
    } else {
      question.options.forEach((option, optionIndex) => {
        const description = option.description ? ` - ${option.description}` : "";
        lines.push(`  ${optionIndex + 1}. ${option.label}${description}`);
      });
    }
    const flags = [
      `multiSelect=${question.multiSelect ? "yes" : "no"}`,
      `allowOther=${question.allowOther ? "yes" : "no"}`,
      `allowEmpty=${question.allowEmpty ? "yes" : "no"}`,
      `freeText=${questionShowsTextInput(question) ? "yes" : "no"}`,
    ];
    if (question.placeholder) flags.push(`placeholder=${question.placeholder}`);
    lines.push(`  ${flags.join(", ")}`);
  });
  return lines;
}

function formatRequest(agent: AgentEntry, request: AgentPermissionRequest): string {
  const lines = [
    `Session: ${displayName(agent)} (${shortId(agent.id)})`,
    `Request: ${request.id}`,
    `Kind: ${request.kind}`,
    `Tool: ${request.name}${request.provider ? ` (provider ${request.provider})` : ""}`,
  ];
  if (request.title) lines.push(`Title: ${request.title}`);
  if (request.description) lines.push(`Description: ${oneLine(request.description, 600)}`);
  if (request.mcp) lines.push(`MCP: ${request.mcp.server}/${request.mcp.tool}`);
  const detail = describeDetail(request);
  if (detail) lines.push(`Detail: ${detail}`);
  if (request.kind !== "question") {
    const input = describeInput(request);
    if (input) lines.push(`Input: ${input}`);
  }
  lines.push(`Suggestions: ${request.suggestions?.length ?? 0}`);
  if (request.kind === "question") {
    lines.push(...formatQuestionRequest(request));
    lines.push(...formatActions(request));
  } else {
    lines.push(...formatActions(request));
  }
  return clipText(lines.join("\n"));
}

const DESTRUCTIVE_LEAF_NAMES = new Set([
  "bash",
  "shell",
  "sh",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "exec",
  "run_command",
  "terminal",
  "write",
  "edit",
  "delete",
  "remove",
  "rm",
  "unlink",
  "delete_file",
  "write_file",
  "edit_file",
  "create_file",
]);

const READ_ONLY_LEAF_NAMES = new Set([
  "read",
  "grep",
  "glob",
  "search",
  "fetch",
  "web_search",
  "ls",
  "list",
  "view",
]);

const DESTRUCTIVE_INPUT_PATTERNS: RegExp[] = [
  /\bgit\s+(push|reset|clean)\b/,
  /(^|[\s"'])(rm|rmdir)\s+/,
  /\bsudo\b/,
  /\bdrop\s+table\b/,
  /\btruncate\b/,
  /\bdelete\s+from\b/,
  /\bmkfs\b/,
  /\bdd\s+if=/,
  /\|\s*(sudo\s+)?(sh|bash)\b/,
  /\b(chmod|chown)\s+-[a-z]*r/,
  /\bkill\s+-\d/,
  /\b(pkill|killall)\b/,
  /\b(shutdown|reboot)\b/,
];

function leafToolName(request: AgentPermissionRequest): string {
  const raw = request.mcp?.tool ?? request.name ?? "";
  const parts = raw.split(/[^A-Za-z0-9]+/).filter(Boolean);
  return (parts[parts.length - 1] ?? raw).toLowerCase();
}

export function isDestructiveToolRequest(request: AgentPermissionRequest): boolean {
  const leaf = leafToolName(request);
  if (request.detail?.type === "shell") return true;
  if (READ_ONLY_LEAF_NAMES.has(leaf)) return false;
  if (DESTRUCTIVE_LEAF_NAMES.has(leaf)) return true;
  const haystacks: string[] = [];
  if (request.input && typeof request.input === "object") {
    haystacks.push(JSON.stringify(request.input).toLowerCase());
  }
  if (request.detail && typeof request.detail === "object" && "command" in request.detail) {
    haystacks.push(String((request.detail as { command?: unknown }).command ?? "").toLowerCase());
  }
  if (request.title) haystacks.push(request.title.toLowerCase());
  if (request.description) haystacks.push(request.description.toLowerCase());
  return haystacks.some((haystack) =>
    DESTRUCTIVE_INPUT_PATTERNS.some((pattern) => pattern.test(haystack)),
  );
}

interface NormalizedAnswer {
  questionIndex: number;
  optionIndexes: number[];
  otherText?: string;
}

function parseAnswerEntries(args: Record<string, unknown>): NormalizedAnswer[] {
  let raw: unknown = args.answers;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("answers must be a JSON array of question answers. Call paseo_read_question first, then answer every question in one call.");
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("answers is required and must be a non-empty array with one entry per question.");
  }
  return raw.map((item, position) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`answers[${position}] must be an object with questionIndex.`);
    }
    const record = item as Record<string, unknown>;
    const questionIndex = record.questionIndex ?? record.index ?? record.question_index;
    if (typeof questionIndex !== "number" || !Number.isInteger(questionIndex)) {
      throw new Error(`answers[${position}].questionIndex must be an integer, using the 0-based question number from paseo_read_question.`);
    }
    let optionIndexes: unknown = record.optionIndexes ?? record.option_indexes ?? record.options;
    if (optionIndexes === undefined && record.optionIndex !== undefined) {
      optionIndexes = [record.optionIndex];
    }
    if (optionIndexes === undefined) optionIndexes = [];
    if (
      !Array.isArray(optionIndexes) ||
      optionIndexes.some((value) => typeof value !== "number" || !Number.isInteger(value))
    ) {
      throw new Error(`answers[${position}].optionIndexes must be an array of integer option indexes.`);
    }
    const otherText = record.otherText ?? record.other_text ?? record.text;
    if (otherText !== undefined && typeof otherText !== "string") {
      throw new Error(`answers[${position}].otherText must be a string.`);
    }
    return {
      questionIndex,
      optionIndexes: optionIndexes as number[],
      ...(typeof otherText === "string" ? { otherText } : {}),
    };
  });
}

function validateAndBuildAnswers(
  questions: QuestionFormQuestion[],
  entries: NormalizedAnswer[],
): {
  selections: QuestionSelections;
  otherTexts: QuestionOtherTexts;
  answers: Record<string, string>;
  needsConfirmation: boolean;
} {
  const selections: QuestionSelections = {};
  const otherTexts: QuestionOtherTexts = {};
  for (const entry of entries) {
    const question = questions[entry.questionIndex];
    if (!question) {
      throw new Error(
        `questionIndex ${entry.questionIndex} is out of range. This card has ${questions.length} question(s), numbered 0 to ${questions.length - 1}. Call paseo_read_question again.`,
      );
    }
    const distinctIndexes = [...new Set(entry.optionIndexes)];
    for (const optionIndex of distinctIndexes) {
      if (optionIndex < 0 || optionIndex >= question.options.length) {
        throw new Error(
          `Option ${optionIndex + 1} does not exist for question ${entry.questionIndex + 1} (${question.header}). It has ${question.options.length} option(s). Call paseo_read_question again.`,
        );
      }
    }
    if (!question.multiSelect && distinctIndexes.length > 1) {
      throw new Error(
        `Question ${entry.questionIndex + 1} (${question.header}) allows only one option. Pick one option, or use otherText if free text is allowed.`,
      );
    }
    if (entry.otherText !== undefined && entry.otherText.trim() && !questionShowsTextInput(question)) {
      throw new Error(
        `Question ${entry.questionIndex + 1} (${question.header}) does not accept free text. Pick one of its options.`,
      );
    }
    if (distinctIndexes.length > 0) {
      selections[entry.questionIndex] = new Set([
        ...(selections[entry.questionIndex] ?? []),
        ...distinctIndexes,
      ]);
    }
    if (entry.otherText !== undefined) {
      otherTexts[entry.questionIndex] = entry.otherText;
    }
  }
  if (!areQuestionsAnswered(questions, selections, otherTexts)) {
    const missing = questions
      .map((question, index) => ({ question, index }))
      .filter(({ question, index }) => !isQuestionAnswered(question, index, selections, otherTexts))
      .map(({ question, index }) => `${index + 1}. ${question.header}: ${question.question}`);
    throw new Error(
      `Incomplete answers. Answer every question in one call, or use paseo_dismiss_question to drop the card. Missing:\n${missing.join("\n")}`,
    );
  }
  const answers = buildQuestionFormAnswers(questions, selections, otherTexts);
  const needsConfirmation = entries.some(
    (entry) =>
      (entry.otherText !== undefined && entry.otherText.trim().length > 0) ||
      questions[entry.questionIndex]?.multiSelect === true,
  );
  return { selections, otherTexts, answers, needsConfirmation };
}

interface PreparedAnswer extends PreparedRequest {
  questions: QuestionFormQuestion[];
  answers: Record<string, string>;
  needsConfirmation: boolean;
  answerSummary: string;
}

async function prepareAnswer(
  runtime: ToolRuntime,
  target: string,
  requestId: string,
  entries: NormalizedAnswer[],
): Promise<PreparedAnswer> {
  const prepared = await prepareRequest(runtime, target, requestId, "answering a question");
  if (prepared.request.kind !== "question") {
    throw new Error(
      `Request ${requestId} is kind ${prepared.request.kind}, not a question. Use paseo_read_question, then paseo_decide_permission with one of its actions.`,
    );
  }
  const questions = parseQuestionFormQuestions(prepared.request.input);
  if (!questions) {
    throw new Error(
      `Request ${requestId} is a question card with no parseable questions. Do not answer it by voice; use paseo_read_question to inspect it.`,
    );
  }
  const built = validateAndBuildAnswers(questions, entries);
  const answerSummary = questions
    .map((question) => `${question.header}: ${built.answers[question.question] ?? ""}`)
    .join("; ");
  return { ...prepared, questions, answers: built.answers, needsConfirmation: built.needsConfirmation, answerSummary };
}

async function sendPreparedAnswer(prepared: PreparedAnswer): Promise<string> {
  await sendResponse(
    prepared.handle,
    prepared.request.id,
    {
      behavior: "allow",
      updatedInput: { ...(prepared.request.input ?? {}), answers: prepared.answers },
    },
    "answer",
  );
  return `Answered request ${prepared.request.id} for ${displayName(prepared.agent)} (${shortId(prepared.agent.id)}): ${prepared.answerSummary}. Confirmed by host.`;
}

interface PreparedDecision extends PreparedRequest {
  action: AgentPermissionAction;
  needsConfirmation: boolean;
}

async function prepareDecision(
  runtime: ToolRuntime,
  target: string,
  requestId: string,
  actionId: string,
): Promise<PreparedDecision> {
  const id = String(actionId ?? "").trim();
  if (!id) {
    throw new Error("actionId is empty. Call paseo_read_question first and use one of its action ids.");
  }
  const prepared = await prepareRequest(runtime, target, requestId, "deciding a permission");
  const actions = prepared.request.actions ?? [];
  if (actions.length === 0) {
    throw new Error(
      `Request ${requestId} has no actions. Question cards use paseo_answer_question; other cards with no actions cannot be decided by voice.`,
    );
  }
  const action = actions.find((candidate) => candidate.id === id);
  if (!action) {
    const available = actions
      .map((candidate) => `${candidate.id} (${candidate.label}, ${candidate.behavior})`)
      .join("; ");
    throw new Error(
      `Action '${id}' was not found for request ${requestId}. Available actions: ${available}. Ask which action the user wants, then use its exact id.`,
    );
  }
  const needsConfirmation =
    (prepared.request.kind === "plan" &&
      (action.intent === "implement" || action.intent === "implement_resume")) ||
    (prepared.request.kind === "tool" &&
      action.behavior === "allow" &&
      isDestructiveToolRequest(prepared.request));
  return { ...prepared, action, needsConfirmation };
}

async function sendPreparedDecision(prepared: PreparedDecision): Promise<string> {
  await sendResponse(
    prepared.handle,
    prepared.request.id,
    { behavior: prepared.action.behavior, selectedActionId: prepared.action.id },
    `decision ${prepared.action.id}`,
  );
  return `Decided request ${prepared.request.id} for ${displayName(prepared.agent)} (${shortId(prepared.agent.id)}): chose "${prepared.action.label}" (${prepared.action.id}, ${prepared.action.behavior}). Confirmed by host.`;
}

export function questionTools(runtime: ToolRuntime): DuplexTool[] {
  return [
    {
      name: "paseo_list_questions",
      description:
        "List pending permission and question cards. Omit target to list across all active sessions; pass target (session short ID or name) for one session. Each result includes the target, requestId, kind, tool name and title. Read-only; refreshes sessions before listing.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Optional session short ID or name. Omit for all active sessions." },
        },
      },
      execute: async (args) => {
        const target = stringArg(args, "target").trim();
        if (target) {
          const resolved = await resolveAgent(runtime.paseo, target);
          const agent = await refreshAgent(resolved.handle, resolved.agent, "listing questions");
          const pending = agent.pendingPermissions ?? resolved.handle.pendingPermissions;
          if (!Array.isArray(pending)) {
            throw new Error(
              `Pending permissions are not available for ${displayName(agent)} (${shortId(agent.id)}). Try again, or check the session in Paseo.`,
            );
          }
          if (pending.length === 0) {
            return `No pending questions or permissions for ${displayName(agent)} (${shortId(agent.id)}).`;
          }
          const lines = [`${pending.length} pending for ${displayName(agent)} (${shortId(agent.id)}):`];
          for (const request of pending) {
            lines.push(
              `- ${shortId(agent.id)} ${displayName(agent)} | request=${request.id} | kind=${request.kind} | name=${request.name} | title=${request.title ?? "(no title)"} | ${summarizeRequest(request)}`,
            );
          }
          return clipText(lines.join("\n"));
        }
        const listed = await runtime.paseo.agents.list();
        const agents = listed.entries
          .map((entry) => entry.agent)
          .filter((agent) => !agent.archivedAt && !agent.background)
          .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
        const rows: Array<{ agent: AgentEntry; request: AgentPermissionRequest }> = [];
        let unknownCount = 0;
        for (const agent of agents.slice(0, 20)) {
          const handle = runtime.paseo.agents.ref(agent);
          let pending: AgentPermissionRequest[] | undefined;
          try {
            const refreshed = await refreshAgent(handle, agent, "listing questions");
            pending = refreshed.pendingPermissions ?? handle.pendingPermissions;
          } catch {
            pending = undefined;
          }
          if (!Array.isArray(pending)) {
            pending = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions : undefined;
          }
          if (!Array.isArray(pending)) {
            unknownCount += 1;
            continue;
          }
          for (const request of pending) rows.push({ agent, request });
        }
        if (rows.length === 0) {
          return unknownCount > 0
            ? `No pending questions or permissions could be confirmed. Pending status was unknown for ${unknownCount} session(s); try again or check Paseo.`
            : "No pending questions or permissions.";
        }
        const lines = [`${rows.length} pending question(s) and permission(s):`];
        for (const { agent, request } of rows) {
          lines.push(
            `- ${shortId(agent.id)} ${displayName(agent)} | request=${request.id} | kind=${request.kind} | name=${request.name} | title=${request.title ?? "(no title)"} | ${summarizeRequest(request)}`,
          );
        }
        if (unknownCount > 0) {
          lines.push(`Pending status was unknown for ${unknownCount} session(s) and was not counted.`);
        }
        return clipText(lines.join("\n"));
      },
    },
    {
      name: "paseo_read_question",
      description:
        "Refresh a session and read one pending question or permission card aloud. Renders question cards with header, question text, numbered options with descriptions, and multiSelect, allowOther and allowEmpty flags. For plan, tool, mode and other cards it renders actions with ids, labels and behavior, plus input, MCP identity and suggestion count. Read-only.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          requestId: { type: "string", description: "Request ID from paseo_list_questions." },
        },
        required: ["target", "requestId"],
      },
      execute: async (args) => {
        const prepared = await prepareRequest(
          runtime,
          stringArg(args, "target"),
          stringArg(args, "requestId"),
          "reading a question",
        );
        return formatRequest(prepared.agent, prepared.request);
      },
    },
    {
      name: "paseo_answer_question",
      description:
        "Answer a pending question card. Refreshes the session, verifies the request is still pending and is kind question, and sends all answers in one call with host confirmation. answers is one entry per question: questionIndex is the 0-based question number from paseo_read_question, optionIndexes are 0-based option numbers, and otherText is free text only when the question allows it. Incomplete answers are rejected. Answers with free text or multi-select return a pending confirmation: read it back and call voice_confirm_action only after the user says yes.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          requestId: { type: "string", description: "Request ID from paseo_list_questions." },
          answers: {
            type: "array",
            description: "One entry per question, in question order is not required. Use 0-based questionIndex and optionIndexes.",
            items: {
              type: "object",
              properties: {
                questionIndex: { type: "integer", description: "0-based question number from paseo_read_question." },
                optionIndexes: { type: "array", items: { type: "integer" }, description: "0-based option numbers for this question." },
                otherText: { type: "string", description: "Free text, only when the question allows other answers." },
              },
              required: ["questionIndex"],
            },
          },
        },
        required: ["target", "requestId", "answers"],
      },
      execute: async (args) => {
        const target = stringArg(args, "target");
        const requestId = stringArg(args, "requestId");
        const entries = parseAnswerEntries(args);
        const prepared = await prepareAnswer(runtime, target, requestId, entries);
        if (prepared.needsConfirmation) {
          return pendingConfirmation(
            runtime,
            `Answer question request ${requestId} for ${displayName(prepared.agent)} (${shortId(prepared.agent.id)}): ${prepared.answerSummary}`,
            async () => {
              const fresh = await prepareAnswer(runtime, target, requestId, entries);
              return sendPreparedAnswer(fresh);
            },
          );
        }
        return sendPreparedAnswer(prepared);
      },
    },
    {
      name: "paseo_decide_permission",
      description:
        "Choose one action for a pending plan, tool, mode or other permission card. Refreshes the session, verifies the request is still pending, and looks up actionId in the request's actions. Plan actions with intent implement or implement_resume, and tool allows that look destructive (Bash, shell, Write, Edit, Delete, git push, reset, rm, and similar), return a pending confirmation: read it back and call voice_confirm_action only after the user says yes. Denies and safe allows send directly.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          requestId: { type: "string", description: "Request ID from paseo_list_questions." },
          actionId: { type: "string", description: "Exact action id from paseo_read_question." },
        },
        required: ["target", "requestId", "actionId"],
      },
      execute: async (args) => {
        const target = stringArg(args, "target");
        const requestId = stringArg(args, "requestId");
        const actionId = stringArg(args, "actionId");
        const prepared = await prepareDecision(runtime, target, requestId, actionId);
        if (prepared.needsConfirmation) {
          const detail = summarizeRequest(prepared.request);
          return pendingConfirmation(
            runtime,
            `Decide ${prepared.request.kind} request ${requestId} for ${displayName(prepared.agent)} (${shortId(prepared.agent.id)}): choose "${prepared.action.label}" (${prepared.action.id}, ${prepared.action.behavior}) for ${prepared.request.name}${prepared.request.title ? `, ${prepared.request.title}` : ""}. ${detail}`,
            async () => {
              const fresh = await prepareDecision(runtime, target, requestId, actionId);
              return sendPreparedDecision(fresh);
            },
          );
        }
        return sendPreparedDecision(prepared);
      },
    },
    {
      name: "paseo_dismiss_question",
      description:
        "Dismiss a pending question or permission card without answering it. Refreshes the session and verifies the request is still pending. Mirrors the Paseo card: when every question is allowEmpty with no options it submits empty answers, otherwise it denies with message 'Dismissed by user'.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Session short ID or name." },
          requestId: { type: "string", description: "Request ID from paseo_list_questions." },
        },
        required: ["target", "requestId"],
      },
      execute: async (args) => {
        const prepared = await prepareRequest(
          runtime,
          stringArg(args, "target"),
          stringArg(args, "requestId"),
          "dismissing a question",
        );
        if (prepared.request.kind === "question") {
          const questions = parseQuestionFormQuestions(prepared.request.input);
          if (questions && shouldSubmitEmptyOnDismiss(questions)) {
            await sendResponse(
              prepared.handle,
              prepared.request.id,
              {
                behavior: "allow",
                updatedInput: {
                  ...(prepared.request.input ?? {}),
                  answers: buildQuestionFormAnswers(questions, {}, {}),
                },
              },
              "dismissal",
            );
            return `Dismissed request ${prepared.request.id} for ${displayName(prepared.agent)} (${shortId(prepared.agent.id)}): submitted empty answers. Confirmed by host.`;
          }
        }
        await sendResponse(
          prepared.handle,
          prepared.request.id,
          { behavior: "deny", message: "Dismissed by user" },
          "dismissal",
        );
        return `Dismissed request ${prepared.request.id} for ${displayName(prepared.agent)} (${shortId(prepared.agent.id)}) by denying it. Confirmed by host.`;
      },
    },
  ];
}
