/** An error's message with logins and query strings cut from its addresses, since those often hold tokens. */
export function withoutSecrets(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)([^\s"'`<>]+)/gi, (_, scheme: string, rest: string) => {
      const bare = rest.replace(/^[^/?#]*@/, "");
      const end = bare.search(/[?#]/);
      return scheme + (end < 0 ? bare : `${bare.slice(0, end)}?…`);
    });
}
