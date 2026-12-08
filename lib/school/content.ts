/**
 * GSPS School — pilot program content.
 *
 * Per `docs/GSPS_SCHOOL.md`, this repo has no approved curriculum
 * specification, learner audience, or subject list beyond one concrete,
 * already-coded need: `live_trading_restrictions.school_completed_at`
 * (`lib/risk/live-trade-loss.ts`) has existed since migration 0052 as a
 * policy hook with no writer — a restricted account had no path to lift a
 * 50%-loss-event restriction. (That 50% force-close was retired 2026-10-16,
 * Q11; restrictions recorded before then are still lifted here.) This module is the one pilot program in
 * scope: re-certifying a restricted member on the GSPS rules that produced
 * the restriction, using only rules this codebase already implements and
 * enforces elsewhere. It is not a stand-in for the broader GSPS School
 * product described in the curriculum handoff — see that doc's "Not yet
 * verified" table for everything this pilot deliberately doesn't answer.
 *
 * Content lives as versioned code rather than database rows, matching this
 * repo's existing precedent (`lib/education/patterns.ts`) for plain-
 * language explanatory content — a CMS/admin authoring pipeline is future
 * scope the curriculum handoff itself sequences after a pilot module, not
 * before it.
 */

export interface QuizQuestion {
  question: string;
  choices: readonly string[];
  correctIndex: number;
}

export interface SchoolLesson {
  id: string;
  title: string;
  /** 1-3 observable learning objectives, in learner language. */
  objectives: readonly string[];
  /** Required prior lesson ids. */
  prerequisites: readonly string[];
  /** Core explanation — short paragraphs, plain language. */
  instruction: readonly string[];
  /** The practice/decision exercise the learner works through. */
  application: string;
  /** Mastery check — every question must be answered correctly to pass. */
  quiz: readonly QuizQuestion[];
  reviewMeta: {
    author: string;
    lastReviewedAt: string;
    status: "draft" | "in_review" | "approved" | "published" | "archived";
  };
}

export const LIVE_TRADING_RECERTIFICATION_PROGRAM_ID = "live-trading-recertification";

export const LIVE_TRADING_RECERTIFICATION_LESSONS: readonly SchoolLesson[] = [
  {
    id: "why-you-are-here",
    title: "Why this account was restricted",
    objectives: [
      "State what restricted this account, and what now protects every live trade instead.",
      "Explain why the restriction applies only to live trading, not paper.",
    ],
    prerequisites: [],
    instruction: [
      "Until October 16, 2026, a live position that reached a 50% loss of the funds allocated to it was closed automatically and the account was restricted from opening new live trades. That rule has been retired. What protects every live trade now is the stop it must carry from the moment it opens: no new position is accepted without one.",
      "A restriction recorded under the old rule still stands until this program is completed. It is live-only. Nothing about it touches paper trading, because paper trading exists so mistakes cost nothing.",
      "Completing this program is how a restricted account demonstrates it understands why the restriction fired, and resumes live trading with that understanding refreshed — not as a formality.",
      "Mr. Bull's view: a restriction is a pause, not an ending. Traders who come back with the rules refreshed get to keep trading the moves worth having.",
      "Mrs. Bear's view: the restriction is a record of a loss that grew too large. This program is where you look at how it grew, so it doesn't grow that way again.",
    ],
    application:
      "Before continuing, locate the position that triggered your restriction in your trade history and note its allocated risk and exit price.",
    quiz: [
      {
        question: "What limits the loss on a live trade today?",
        choices: ["A 50% automatic close", "The stop the trade carries from the moment it opens", "A notification at 30%", "Nothing"],
        correctIndex: 1,
      },
      {
        question: "Does the same restriction ever apply to a paper account?",
        choices: ["Yes, identically", "No — it is live-only", "Only above Wall Street tier", "Only for options"],
        correctIndex: 1,
      },
    ],
    reviewMeta: { author: "GSPS", lastReviewedAt: "2026-09-01", status: "published" },
  },
  {
    id: "the-loss-cascade",
    title: "The full loss-notification cascade",
    objectives: [
      "List the loss-notification thresholds.",
      "Explain what happens differently at 30% versus the earlier thresholds.",
    ],
    prerequisites: ["why-you-are-here"],
    instruction: [
      "Every live position is monitored against the same allocated-funds loss percentage. At 6%, 9%, and 15%, GSPS sends one notification per threshold, per trade — never repeated once you've been notified for that threshold on that trade.",
      "At 30%, the same notification fires but is treated as a hard warning rather than a routine one, regardless of your membership tier.",
      "None of these thresholds pause or close anything. The trade's stop is what ends a loss; the notifications exist so a loss is never a surprise.",
      "Mr. Bull's use for the notices: a quiet trade is one you can leave alone to work.",
      "Mrs. Bear's use: each notice is a moment to check the stop is still where the plan put it. A notice never closes a trade; the stop does.",
    ],
    application:
      "If a live trade were losing money, name the first dollar-percentage point at which you would expect to hear from GSPS about it.",
    quiz: [
      {
        question: "How many separate loss-notification thresholds are there?",
        choices: ["One", "Two", "Four", "None"],
        correctIndex: 2,
      },
      {
        question: "What is different about the 30% threshold compared to 6%/9%/15%?",
        choices: [
          "It closes the position automatically",
          "It's treated as a hard warning, though nothing is closed yet",
          "It only applies to Wall Street tier",
          "It pauses automation but not the position",
        ],
        correctIndex: 1,
      },
    ],
    reviewMeta: { author: "GSPS", lastReviewedAt: "2026-09-01", status: "published" },
  },
  {
    id: "stop-discipline",
    title: "A live stop only moves in the trade's favour",
    objectives: [
      "State the one direction a live stop may move.",
      "Explain why a stop is never widened or removed.",
    ],
    prerequisites: ["why-you-are-here"],
    instruction: [
      "Once a live trade is open, its stop-loss only moves in the trade's favour: up for a long, down for a short, and only once the trade is showing a profit. It is never moved further away and never removed. There is no setting or override that does either.",
      "A stop moved further away, or taken off, is one of the most common ways a manageable loss becomes an unmanageable one. The decision to widen a stop is almost always made while the position is already moving against you, which is the worst moment to make it.",
      "If the market reaches your stop, the trade was wrong at that level. Take the small loss, and wait for the next setup with its own stop.",
      "Mr. Bull's side of the stop rule: moving the stop up as the trade works locks in what the market has already paid you.",
      "Mrs. Bear's side: a stop moved further away turns a planned loss into an unplanned one. She never moves it back, and neither should you.",
    ],
    application: "Recall a time you wanted to move a stop further away while a trade was losing. What did the trade do next?",
    quiz: [
      {
        question: "Which way may a live stop-loss move?",
        choices: [
          "Further away, if you confirm it",
          "Only in the trade's favour, once it is in profit",
          "Anywhere, at any time",
          "It can be removed after a warning",
        ],
        correctIndex: 1,
      },
      {
        question: "Price reaches your stop. What does that tell you?",
        choices: ["Move the stop and wait", "The trade was wrong at that level; take the small loss", "Add to the position", "Remove the stop"],
        correctIndex: 1,
      },
    ],
    reviewMeta: { author: "GSPS", lastReviewedAt: "2026-09-01", status: "published" },
  },
  {
    id: "resuming-live-trading",
    title: "What changes when you resume",
    objectives: [
      "State what this program's completion does, and does not, do to your account.",
    ],
    prerequisites: ["the-loss-cascade", "stop-discipline"],
    instruction: [
      "Completing every lesson and quiz in this program lifts the live-trading restriction on your account. It does not change the rules above: the same 6/9/15/30% notifications and the same stop rule apply to your next live trade.",
      "Every new live position needs its stop before it is placed, and the stop only moves in the trade's favour.",
      "Mr. Bull and Mrs. Bear both come back with you: his case for each trade, her stop before the order goes in. Neither one trades alone.",
    ],
    application: "Before resuming, decide one concrete change to your position sizing or stop placement that would keep a future loss small.",
    quiz: [
      {
        question: "Does completing this program change the loss-cascade thresholds for your account?",
        choices: ["Yes, they reset to zero", "No — the same thresholds apply to every future live trade", "Only the 30% threshold changes", "It lets you widen a stop"],
        correctIndex: 1,
      },
    ],
    reviewMeta: { author: "GSPS", lastReviewedAt: "2026-09-01", status: "published" },
  },
];

export interface LessonValidationResult {
  publishable: boolean;
  errors: readonly string[];
}

/** Blocks publication when a lesson is missing any required content standard. */
export function validateLessonPublishable(lesson: SchoolLesson): LessonValidationResult {
  const errors: string[] = [];
  if (lesson.objectives.length < 1 || lesson.objectives.length > 3) {
    errors.push("objectives: must have 1-3 learning objectives");
  }
  if (lesson.instruction.length === 0) {
    errors.push("instruction: must not be empty");
  }
  if (!lesson.application.trim()) {
    errors.push("application: must not be empty");
  }
  if (lesson.quiz.length === 0) {
    errors.push("quiz: at least one mastery-check question is required");
  }
  for (const q of lesson.quiz) {
    if (q.correctIndex < 0 || q.correctIndex >= q.choices.length) {
      errors.push(`quiz: "${q.question}" has an out-of-range correctIndex`);
    }
  }
  if (!lesson.reviewMeta.author || !lesson.reviewMeta.lastReviewedAt) {
    errors.push("reviewMeta: author and lastReviewedAt are required");
  }
  if (lesson.reviewMeta.status !== "published") {
    errors.push(`reviewMeta.status: "${lesson.reviewMeta.status}" is not publishable`);
  }
  return { publishable: errors.length === 0, errors };
}

export function getPublishedLessons(): readonly SchoolLesson[] {
  return LIVE_TRADING_RECERTIFICATION_LESSONS.filter((l) => validateLessonPublishable(l).publishable);
}

export function getLesson(lessonId: string): SchoolLesson | undefined {
  return LIVE_TRADING_RECERTIFICATION_LESSONS.find((l) => l.id === lessonId);
}
