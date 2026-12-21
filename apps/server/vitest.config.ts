import { defineConfig } from 'vitest/config';

// Every integration file boots a whole app (migrations, routes, an account with a scrypt-hashed password). Run in
// parallel, that start-up can pass the default 10 s hook timeout on a loaded machine: give it room.
export default defineConfig({
  test: { hookTimeout: 30_000 },
});
