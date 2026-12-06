/** What a review was asked for. State is keyed by this, never by resolved revisions. */
export type ReviewSpec =
  | { kind: 'worktree' }
  | { kind: 'staged' }
  | { kind: 'range'; base: string; head: string; threeDot: boolean }
  /** `base` and `head` are resolved commits: a pull request review compares exact objects. */
  | { kind: 'pr'; number: number; base: string; head: string; title?: string }
  /** One commit, read against its first parent. `sha` is full; `subject` is for the label. */
  | { kind: 'commit'; sha: string; subject?: string }
  /**
   * Code nobody changed, read in an order that answers `question`. The steps are the
   * model's answer, kept in the spec so a saved trail reopens without asking again. A tour
   * of the repository is a trail too, one whose steps are grouped into areas, and which names
   * the words the code uses in its own sense. Tours saved before terms existed have none.
   */
  | { kind: 'trail'; question: string; summary: string; steps: TrailStep[]; diagram?: string; terms?: Term[] };

/**
 * A word a codebase uses in its own sense ("hunk", "cohort"), what it means here, and the
 * line (1-based) where it is defined.
 */
export type Term = { term: string; meaning: string; path: string; line: number };

/**
 * One stop on a trail: what to read, and why. Lines are 1-based and inclusive. `focus` is
 * the line inside a span to look at first, when one line is what the stop turns on.
 */
export type TrailStep = {
  title: string;
  summary: string;
  spans: { path: string; start: number; end: number; focus?: number }[];
  /** The part of the codebase the step is in, on a tour. Steps of one area are read together. */
  area?: string;
};

export function describeSpec(spec: ReviewSpec): string {
  switch (spec.kind) {
    case 'worktree':
      return 'working tree';
    case 'staged':
      return 'staged changes';
    case 'range':
      return `${spec.base}${spec.threeDot ? '...' : '..'}${spec.head}`;
    case 'pr':
      return spec.title ? `#${spec.number} — ${spec.title}` : `pull request #${spec.number}`;
    case 'commit': {
      const short = spec.sha.slice(0, 8);
      return spec.subject ? `${short} — ${spec.subject}` : `commit ${short}`;
    }
    case 'trail':
      return spec.question;
  }
}

export type HunkKind = 'text' | 'binary' | 'rename' | 'mode' | 'empty';

export type Hunk = {
  /** sha256(path + NUL + normalised body), truncated. Content-based, never positional. */
  id: string;
  path: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Raw diff lines, including the leading +/-/space. */
  lines: string[];
  stats: { added: number; removed: number };
  kind: HunkKind;
  symbol?: string;
  /** On a trail, the line of the file (1-based) the stop turns on, inside the hunk. */
  focus?: number;
  /** Set when the classifier decided this is generator output; the reason is always shown. */
  scaffolding?: { reason: string };
  /**
   * The same verdict under `jury.scaffolding.mode: inline`: generator output, said so on its
   * row, but read in place like anything else rather than taken out of the reading order.
   */
  generated?: { reason: string };
};

export type Layer = {
  id: string;
  title: string;
  summary: string;
  hunkIds: string[];
  /** The files this layer touches. A layer routinely spans several; the title need not. */
  paths: string[];
};

export type CohortKind =
  | 'feature'
  | 'fix'
  | 'refactor'
  | 'plumbing'
  | 'test'
  | 'config'
  | 'docs'
  | 'generated'
  | 'scaffolding'
  /** The heuristic's honest default: a change whose intent no path can reveal. */
  | 'change'
  | 'unclassified';

export type Risk = 'low' | 'medium' | 'high';

export type Cohort = {
  id: string;
  title: string;
  summary: string;
  kind: CohortKind;
  risk: Risk;
  riskReason?: string;
  /**
   * Where these hunks are not what the author's description says: a change in behaviour it
   * leaves out or describes differently. Kept on the cohort so it is read with the code.
   */
  mismatch?: string;
  /**
   * What to check while reading, each from a different perspective. Questions, never
   * findings: the reviewer answers them, in a note if they like.
   */
  questions?: Question[];
  /** Array position is the reading order. */
  layers: Layer[];
  origin: 'ai' | 'heuristic';
};

/** `perspective` is who would ask it: a caller of the changed code, a tester, an operator. */
export type Question = { perspective: string; question: string };

export type Comment = {
  id: string;
  hunkId: string;
  /** Line offset within the hunk, so the note holds its place when code above it moves. */
  offset: number;
  side: 'old' | 'new';
  body: string;
  orphaned: boolean;
  moved: boolean;
  createdAt: number;
  /**
   * Set once this note has been posted to GitHub. The hash is of the body that was sent, so
   * editing a note after posting makes it new again rather than silently never being sent.
   */
  posted?: { reviewId: number; bodyHash: string; at: number };
  /** Settled, by the reviewer's say-so. Kept for the record, but not sent to GitHub. */
  resolved?: boolean;
  /** When the terminal front end sent this note to the coding agent's session, so it is sent once. */
  sentToAgent?: number;
};
