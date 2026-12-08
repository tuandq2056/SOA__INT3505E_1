export interface UsernameParts {
  name: string;
  tag: string | null;
}

const TAGGED_USERNAME_RE = /^([a-z0-9_]{2,})_(\d{4})$/i;

/** Split an internal `name_1234` handle into display base name and 4-digit tag. */
export function splitUsernameTag(username: string): UsernameParts {
  const match = TAGGED_USERNAME_RE.exec(username);
  if (!match) {
    return { name: username, tag: null };
  }
  return { name: match[1], tag: match[2] };
}

/** Normalize `@name#1234` or `name#1234` lookup input into the backend `name_1234` handle. */
export function normalizeLookupUsername(raw: string): string {
  const trimmed = raw.trim().replace(/^@/, '');
  const hashMatch = /^([A-Za-z0-9_]{2,})#(\d{4})$/.exec(trimmed);
  if (hashMatch) {
    return `${hashMatch[1]}_${hashMatch[2]}`;
  }
  return trimmed;
}

/** Match a user against either raw `name_1234` or display `name#1234` filter queries. */
export function matchesUserQuery(username: string, query: string): boolean {
  const q = query.trim().replace(/^@/, '').toLocaleLowerCase('vi');
  if (!q) return true;
  const { name, tag } = splitUsernameTag(username);
  const formatted = tag ? `${name}#${tag}` : name;
  return (
    username.toLocaleLowerCase('vi').includes(q)
    || formatted.toLocaleLowerCase('vi').includes(q)
  );
}

/** Render `name` with an optional `#1234` tag badge while keeping untagged usernames identical. */
export function UserNameTag({ username }: { username: string }) {
  const { name, tag } = splitUsernameTag(username);
  if (!tag) {
    return <>{name}</>;
  }
  return (
    <span className="user-name-tag">
      <span>{name}</span>
      <span className="user-tag">#{tag}</span>
    </span>
  );
}
