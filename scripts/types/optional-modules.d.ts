/**
 * Presence declarations for the three store candidates the bench installs on demand.
 *
 * They are not dependencies: LanceDB alone is ~962 MB, which is not a cost every clone should pay for
 * a comparison that is already decided (`docs/SPEC.md` §9, #85). So `tsc` cannot resolve them, and
 * `npm run typecheck` reported `TS2307` for each bench that names one.
 *
 * A shorthand declaration asserts only that the module exists and leaves its surface `any`. It does
 * not describe an API, so it cannot make the gate agree with a fiction — the reason PR #127 kept these
 * files out of the program rather than writing shims. What it buys is the rest of both files: the
 * benches' own logic, and every field they read through `readHit`/`readId`, which narrow at runtime
 * because the driver is the one thing whose shape is unknown here.
 */
declare module "@lancedb/lancedb";
declare module "@libsql/client";
declare module "@tursodatabase/database";
