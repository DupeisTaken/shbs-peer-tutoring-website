import { findDatabaseErrorCode } from "~/server/pg-errors";

export async function orNullOnNotFound<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
      return null;
    }
    throw error;
  }
}
