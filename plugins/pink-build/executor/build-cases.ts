import type { FieldValue } from "./common.js";
import type { FinalCase } from "./finalized-cases.js";
import type { SpecialField } from "./profiles.js";

export interface BuildCase {
  finalized?: FinalCase;
  caseId: string;
  platform: string;
  title?: string;
  purpose?: "target" | "transition";
  profile?: string;
  sourceCaseIds?: string[];
  expected: Record<string, boolean | string>;
  specials: SpecialField[];
  writes: Array<{ key: string; before?: FieldValue; input?: FieldValue }>;
}
