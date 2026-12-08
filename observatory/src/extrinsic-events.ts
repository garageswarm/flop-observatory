// Visit every decoded event in tape order. Only ApplyExtrinsic carries an index.
import { own } from "./own.js";

export function* eventsInBlock<T extends { phase: unknown }>(
  events: readonly T[], block: number | string, callCount?: number,
) {
  for (const event of events) {
    const phase = event.phase;
    if (!phase || typeof phase !== "object" || Array.isArray(phase) || own(phase, "variant") !== "ApplyExtrinsic") {
      yield { event, index: null };
      continue;
    }
    const index = own(phase, "fields");
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
        (callCount !== undefined && index >= callCount)) {
      const shown = index === undefined ? "<missing>" : typeof index === "number" ? String(index) : JSON.stringify(index);
      throw Error(`block ${block}: invalid ApplyExtrinsic index ${shown}`);
    }
    yield { event, index };
  }
}

// Filter after validation, preserving the first occurrence of each selected index.
export function groupEventsByExtrinsic<T extends { phase: unknown }>(
  events: readonly T[], block: number | string, select?: (event: T) => boolean, callCount?: number,
) {
  const groups = new Map<number, T[]>();
  for (const { event, index } of eventsInBlock(events, block, callCount)) {
    if (index === null || (select && !select(event))) continue;
    const group = groups.get(index);
    if (group) group.push(event);
    else groups.set(index, [event]);
  }
  return groups;
}
