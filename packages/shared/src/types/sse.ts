import type { TransparencyMetadata } from './transparency.js';

export interface SseTextEvent {
  text: string;
}

export interface SseDoneEvent {
  usage: { inputTokens: number; outputTokens: number } | null;
  reason?: string;
  metadata?: TransparencyMetadata;
  // Whether the summary was kept, not what the validator decided: a timeout leaves nothing cached
  // either, so both paths set it and the card has one rule. Absent means say nothing, which is what
  // the free-tier preview wants since `upgrade_required` is already that reader's message.
  summarySaved?: boolean;
}

export interface SseErrorEvent {
  code: string;
  message: string;
  retryable: boolean;
}

export interface SsePartialEvent {
  text: string;
  metadata?: TransparencyMetadata;
}

export interface SseUpgradeRequiredEvent {
  wordCount: number;
}
