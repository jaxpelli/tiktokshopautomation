import type { Env } from "./types";

export interface Push {
  title: string;
  body: string;
  /** 1 (min) to 5 (urgent) */
  priority?: number;
  tags?: string[];
}

/** Sends a push to the ntfy app on the phone. */
export async function sendPush(env: Env, p: Push) {
  const server = env.NTFY_SERVER || "https://ntfy.sh";
  const res = await fetch(`${server}/${env.NTFY_TOPIC}`, {
    method: "POST",
    headers: {
      Title: encodeHeader(p.title),
      Priority: String(p.priority ?? 3),
      ...(p.tags?.length ? { Tags: p.tags.join(",") } : {}),
    },
    body: p.body,
  });
  if (!res.ok) console.error("ntfy push failed", res.status, await res.text());
}

/** Header values must be latin-1; ntfy accepts RFC 2047 encoded words for anything else. */
function encodeHeader(s: string) {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}?=`;
}
