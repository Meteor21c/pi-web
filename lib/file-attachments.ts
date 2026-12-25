const FILE_ATTACHMENT_PARAGRAPH = /(?:^|\r?\n\r?\n)<meteoragent-file-attachments>([^\r\n]*)<\/meteoragent-file-attachments>(?=$|\r?\n\r?\n)/g;
const ABSOLUTE_PATH = /^(?:\/|[a-z]:[\\/]|\\\\)/i;

export const IMAGE_HINT_SUFFIX = /(^|\r?\n\r?\n)(\[Image[^\r\n]*\](?:\r?\n\[Image[^\r\n]*\])*)$/;
const ATTACHMENT_PARAGRAPH = /(?:^|\r?\n\r?\n)([^\r\n]+)$/;
// Accept both legacy `@path` paragraphs and pi 1.11+ plain-path paragraphs.
const FILE_MENTION = /@?(?:"([^"]+)"|([^\s"]+))/g;
const SAVED_IMAGE_PATH = /[\\/]meteoragent-attachments[\\/]image-[a-z\d]{6,}[\\/][^\\/]+$/i;

function isAttachmentPath(path: unknown): path is string {
  return typeof path === "string" && ABSOLUTE_PATH.test(path) && !path.includes("\0");
}

export function appendFileAttachmentPaths(message: string, filePaths?: readonly string[]): string {
  const paths = [...new Set(filePaths?.filter(isAttachmentPath))];
  if (paths.length === 0) return message;
  // Keep delimiters and line breaks in file names inside the JSON data.
  const json = JSON.stringify(paths).replaceAll("<", "\\u003c");
  const attachment = `<meteoragent-file-attachments>${json}</meteoragent-file-attachments>`;
  return message ? `${message}\n\n${attachment}` : attachment;
}

export function readSavedImageAttachmentParagraph(text: string): { index: number; paths: string[] } | null {
  const paragraph = ATTACHMENT_PARAGRAPH.exec(text);
  if (!paragraph) return null;
  const mentions = [...paragraph[1].matchAll(FILE_MENTION)];
  const paths = mentions.map((match) => match[1] ?? match[2]);
  return paths.length > 0
    && mentions.map((match) => match[0]).join(" ") === paragraph[1]
    && paths.every((path) => isAttachmentPath(path) && SAVED_IMAGE_PATH.test(path))
    ? { index: paragraph.index, paths }
    : null;
}

/** Remove only a complete attachment paragraph at the prompt metadata boundary. */
export function splitFileAttachmentPaths(message: string): { text: string; filePaths: string[] } {
  let paragraph: RegExpMatchArray | undefined;
  for (const match of message.matchAll(FILE_ATTACHMENT_PARAGRAPH)) paragraph = match;
  if (paragraph?.index === undefined) return { text: message, filePaths: [] };

  const suffix = message.slice(paragraph.index + paragraph[0].length);
  const imageHints = IMAGE_HINT_SUFFIX.exec(suffix);
  const beforeHints = imageHints ? suffix.slice(0, imageHints.index) : suffix;
  if (beforeHints && readSavedImageAttachmentParagraph(beforeHints)?.index !== 0) {
    return { text: message, filePaths: [] };
  }

  try {
    const paths: unknown = JSON.parse(paragraph[1]);
    if (Array.isArray(paths) && paths.length > 0 && paths.every(isAttachmentPath)) {
      return { text: message.slice(0, paragraph.index) + suffix, filePaths: [...new Set(paths)] };
    }
  } catch {
    // A manually typed or malformed paragraph remains regular message text.
  }
  return { text: message, filePaths: [] };
}
