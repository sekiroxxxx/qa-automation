export { waitFor, WaitTimeoutError } from "../connectors/wait.js";
import type { ConnectionOptions } from "../connectors/session.js";

export interface Options extends ConnectionOptions {
  timeoutMs: number;
  queueTimeoutMs: number;
  configurationTimeoutMs: number;
  resultsRoot: string;
}

export type FieldValue = boolean | string | number;

export interface TaskObservation {
  firstSeenAt: number;
  waitingAt?: number;
  processingAt?: number;
  terminalAt?: number;
}

export interface Task {
  caseOptions?: Record<string, unknown>;
  id: string;
  platform: string;
  state: string;
  progress: number;
  outputName?: string;
  createdAt?: number;
  groupId?: string;
  groupCreatedAt?: number;
  completedAt?: number;
  message?: string;
  displayName?: string;
  options?: Record<string, unknown>;
  parentTaskId?: string;
  childTaskIds?: string[];
  specialOptions?: Record<string, { present: boolean; value?: FieldValue }>;
  observation?: TaskObservation;
}

export interface TaskSnapshot {
  at: number;
  requestSequence?: number;
  tasks: Task[];
}

export interface Configuration {
  name: string;
  buildPath: string;
  outputName: string;
  startScene: string;
  startSceneId: string;
  debug: boolean;
  selectedScenes: string[];
  fields: Record<string, boolean | string>;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
