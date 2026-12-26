import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma";
import { utcDatabaseUrl } from "../src/server/database-url";
import { assertDemoDatabase } from "./demo-support";

/**
 * Create a PrismaClient guarded for disposable demo/test databases with UTC
 * session timezone normalization. Keep `dotenv/config` at script entrypoints.
 */
export function createDemoPrismaClient(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): PrismaClient {
  assertDemoDatabase(connectionString, env);
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: utcDatabaseUrl(connectionString),
    }),
  });
}
