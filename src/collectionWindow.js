import { coverageEndForQuery, lastRunAtForTopic } from "./state.js";

function validStartTime(value, generatedAt) {
  if (!value) return undefined;

  const start = new Date(value);
  if (Number.isNaN(start.getTime()) || start >= generatedAt) return undefined;
  return start.toISOString();
}

export function queryStartTime({ explicitStartTime, state, topicId, cursorKey, generatedAt }) {
  if (explicitStartTime) return explicitStartTime;

  return validStartTime(
    // Legacy updatedAt is a write timestamp, not the end of a collected window.
    coverageEndForQuery(state, cursorKey) || lastRunAtForTopic(state, topicId),
    generatedAt,
  );
}
