import { describe, expect, it } from "vitest";
import {
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  parseQuestionFormQuestions,
  questionShowsTextInput,
  shouldSubmitEmptyOnDismiss,
} from "./question-form";

describe("question-form", () => {
  it("keeps checked options and appends other text for multi-select", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Which fruits do you like?",
          header: "Fruits",
          options: [{ label: "Apple" }, { label: "Banana" }, { label: "Cherry" }],
          multiSelect: true,
          allowOther: true,
        },
      ],
    });
    expect(questions).not.toBeNull();
    if (!questions) return;
    expect(
      buildQuestionFormAnswers(questions, { 0: new Set([0, 2]) }, { 0: " durian " }),
    ).toEqual({
      Fruits: "Apple, Cherry, durian",
      "Which fruits do you like?": "Apple, Cherry, durian",
    });
  });

  it("replaces the selected option with other text for single-select", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Which provider?",
          header: "Provider",
          options: [{ label: "Claude Code" }, { label: "Codex" }],
          multiSelect: false,
          allowOther: true,
        },
      ],
    });
    expect(questions).not.toBeNull();
    if (!questions) return;
    expect(buildQuestionFormAnswers(questions, { 0: new Set([1]) }, { 0: "OpenCode" })).toEqual({
      Provider: "OpenCode",
      "Which provider?": "OpenCode",
    });
  });

  it("keeps both keys when questions share a header", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Did the check pass?",
          header: "Check",
          options: [{ label: "Passed" }, { label: "Failed" }],
          multiSelect: false,
        },
        {
          question: "Roll it out?",
          header: "Check",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
        },
      ],
    });
    expect(questions).not.toBeNull();
    if (!questions) return;
    const answers = buildQuestionFormAnswers(questions, { 0: new Set([0]), 1: new Set([1]) }, {});
    expect(answers["Did the check pass?"]).toBe("Passed");
    expect(answers["Roll it out?"]).toBe("No");
    // The header key is overwritten by the later question, as in the app card.
    expect(answers.Check).toBe("No");
  });

  it("treats allowEmpty questions with no options as empty answers", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Optional comment?",
          header: "Response",
          options: [],
          multiSelect: false,
          allowEmpty: true,
        },
      ],
    });
    expect(questions).not.toBeNull();
    if (!questions) return;
    expect(areQuestionsAnswered(questions, {}, {})).toBe(true);
    expect(buildQuestionFormAnswers(questions, {}, {})).toEqual({
      Response: "",
      "Optional comment?": "",
    });
    expect(shouldSubmitEmptyOnDismiss(questions)).toBe(true);
  });

  it("requires a selection for option-only questions and honours isOther", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Pick one",
          header: "Response",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
        },
        {
          question: "Pick or type",
          header: "Other",
          options: [{ label: "A" }],
          isOther: true,
          multiSelect: false,
        },
      ],
    });
    expect(questions).not.toBeNull();
    if (!questions) return;
    expect(questionShowsTextInput(questions[0])).toBe(false);
    expect(questionShowsTextInput(questions[1])).toBe(true);
    expect(areQuestionsAnswered(questions, {}, { 0: "freeform", 1: "custom" })).toBe(false);
    expect(areQuestionsAnswered(questions, { 0: new Set([1]) }, { 1: "custom" })).toBe(true);
  });

  it("returns null for malformed question input", () => {
    expect(parseQuestionFormQuestions(null)).toBeNull();
    expect(parseQuestionFormQuestions({})).toBeNull();
    expect(parseQuestionFormQuestions({ questions: [] })).toBeNull();
    expect(
      parseQuestionFormQuestions({ questions: [{ question: "Q?", options: [] }] }),
    ).toBeNull();
  });
});
