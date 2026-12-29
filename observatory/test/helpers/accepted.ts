import { assert } from "vitest";

/** A refusal in a success case must fail an assertion before the value is checked. */
export function accepted<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    return assert.fail("Expected a value, received " + String(error));
  }
}
