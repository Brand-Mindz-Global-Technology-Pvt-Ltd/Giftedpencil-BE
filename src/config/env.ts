import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

let loadedForKey: string | null = null;

/**
 * Shared environment loader.
 * - When `ENV_FILE` is set, loads that exact file and fails fast if it is missing
 *   (never silently falling back to `.env`).
 * - When `ENV_FILE` is not set, preserves default `dotenv.config()` behavior.
 */
export function loadEnvironment(): string {
  const explicitEnvFile = (process.env.ENV_FILE || '').trim();
  const cacheKey = explicitEnvFile || '__DEFAULT_ENV__';

  if (loadedForKey === cacheKey) {
    return explicitEnvFile || '.env';
  }

  if (explicitEnvFile) {
    const resolvedPath = path.isAbsolute(explicitEnvFile)
      ? explicitEnvFile
      : path.resolve(process.cwd(), explicitEnvFile);

    if (!fs.existsSync(resolvedPath)) {
      throw new Error(
        `[Env Error]: Specified ENV_FILE "${explicitEnvFile}" was not found at "${resolvedPath}". Refusing to fall back to .env.`
      );
    }

    const result = dotenv.config({ path: resolvedPath });
    if (result.error) {
      throw new Error(
        `[Env Error]: Failed to load ENV_FILE "${resolvedPath}": ${result.error.message}`
      );
    }

    loadedForKey = cacheKey;
    return resolvedPath;
  }

  dotenv.config();
  loadedForKey = cacheKey;
  return '.env';
}

loadEnvironment();
