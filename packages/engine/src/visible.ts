/** Text from a request, a recording, a config or a description can't move the cursor of a terminal or make lines of its own. */
export const visible = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
