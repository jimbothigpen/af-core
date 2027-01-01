import type { AgentEvent } from './types.js';

/**
 * For one run's events, in order: text that follows a tool call starts after a
 * blank line, because a client joins the `text_delta` events into one answer.
 */
export function paragraphsAroundTools(): (event: AgentEvent) => AgentEvent {
  let sent = '';
  let toolRan = false;
  return (event) => {
    if (event.type === 'tool_call') toolRan = true;
    if (event.type !== 'text_delta' || !event.text) return event;
    let { text } = event;
    if (toolRan && sent) {
      const breaks = /\n*$/.exec(sent)![0].length + /^\n*/.exec(text)![0].length;
      text = '\n'.repeat(Math.max(0, 2 - breaks)) + text;
    }
    sent = event.text;
    toolRan = false;
    return { ...event, text };
  };
}
