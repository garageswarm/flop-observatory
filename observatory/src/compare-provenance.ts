// A slash after one of these characters continues a path segment; @ and ~ stay boundaries before / or ~.
const segment = String.raw`\p{L}\p{N}._+%/\\-`;
const boundary = `(?:^|[^${segment}])`;
const fileUrl = new RegExp(`${boundary}file:/`, "iu");
// Require a non-empty host (IPv6 literal or reg-name) not followed by @, and allow balanced parentheses in URL paths.
const urlHost = String.raw`(?:\[[0-9a-f:.%]+\]|[a-z0-9._~-]+)(?::[0-9]+)?`;
const urlTailAtom = String.raw`(?:\([^\s<>"'()[\]{}|;,]*\)|[^\s<>"'()[\]{}|;,])`;
const remoteUrl = new RegExp(
  `${boundary}[a-z][a-z0-9+.-]+://(?:[^\\s<>"'()[\\]{}|;,/@\\\\]+@)?${urlHost}(?=$|[/?#]|[\\s<>"'()[\\]{}|;,])(?:[/?#]${urlTailAtom}*)?`,
  "giu",
);
const absolutePath = new RegExp(`${boundary}(?:/(?:\\S|$)|~[/\\\\]|[a-z]:[/\\\\]|\\\\\\\\)`, "iu");

export function hasAbsoluteLocalPath(text: string): boolean {
  if (fileUrl.test(text)) return true;
  return absolutePath.test(text.replace(remoteUrl, " "));
}
