export function getHookErrorFirstLine(message: string): string {
  return message.split(/\r\n|\n|\r/, 1)[0] || "Unknown error";
}
