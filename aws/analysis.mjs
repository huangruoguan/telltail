// Reject accidental invocations without inspecting the event or acknowledging jobs.
export async function handler() {
  throw new Error('Analysis is disabled.');
}
