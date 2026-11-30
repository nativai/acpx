/**
 * Read a byte stream to its end and decode it as UTF-8 ONCE (brick 6ea6485d).
 *
 * ⚠️ DO NOT "SIMPLIFY" THIS BACK TO `data += String(chunk)`. That decodes every read on its own, so a
 * multi-byte character cut by a read boundary (a pipe is read 64 KiB at a time) becomes U+FFFD — silently,
 * exit 0, for any prompt, brief or batch over 64 KiB with non-ASCII text. The bytes are joined first and
 * decoded after, so a character that arrives in two reads is whole. Every stdin reader goes through here;
 * `test/stdin-utf8-boundary.test.ts` (the built `dist/cli.js`, a real pipe) goes red if one stops.
 *
 * It lives under `pod/` because the control pod's light graph (`test/pod-command-classes.test.ts`) lets the
 * CLI entry reach nothing outside `pod/` but a short list: a reader the pod branches import must sit there.
 */
export async function readStreamText(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
