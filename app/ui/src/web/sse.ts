// Server-sent events from a fetch body (EventSource can't send the token).

export type Frame = { event: string; data: string };

/** Feed it text as it comes; it returns the events that are complete. */
export function sseParser(): (text: string) => Frame[] {
  let pending = '';
  return (text) => {
    pending += text;
    const frames: Frame[] = [];
    for (let end; (end = pending.indexOf('\n\n')) >= 0; pending = pending.slice(end + 2)) {
      let event = '';
      const data: string[] = [];
      for (const line of pending.slice(0, end).split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (event) frames.push({ event, data: data.join('\n') });
    }
    return frames;
  };
}
