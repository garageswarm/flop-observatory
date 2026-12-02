import { feedText } from "./feed.js";
import { REQUESTS_SCHEMA, type RequestCall } from "./requests.js";
export { readRequests } from "./requests.js";
export type { RequestCall, RequestList } from "./requests.js";
export { readAnsweredRecording } from "./recording.js";
export type { AnsweredCall, AnsweredRecording, RecordRun } from "./recording.js";

/** Only requests accepted by readRequests round-trip. */
export function requestListText(calls: readonly RequestCall[]): string {
  return feedText({ schema: REQUESTS_SCHEMA, calls });
}
