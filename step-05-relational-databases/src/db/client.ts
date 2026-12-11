import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * Opens one Postgres connection for one piece of work and always closes it.
 *
 * Workers can't keep a connection open between requests, so each tool call connects,
 * runs its fixed queries and disconnects. Step 6 puts Hyperdrive in front of Neon to
 * pool these connections. The error listener matters: without it, a connection that
 * drops mid-request raises an unhandled 'error' event and crashes the request.
 */
export async function withDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (error) => console.error("postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** A clear, recoverable tool error instead of an opaque exception. */
export function databaseError(error: unknown) {
  console.error("database error:", error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: "The sales database could not be reached or returned an error. Try again in a moment; if it keeps failing, tell the user the sales data is unavailable right now.",
      },
    ],
  };
}
