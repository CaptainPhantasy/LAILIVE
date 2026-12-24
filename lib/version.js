import pkg from '../package.json' with { type: 'json' };

// The one place the website's version comes from: package.json's "version". Every edit
// bumps it (the pull request check in scripts/check-version-bump.mjs enforces that), so
// the version names exactly what is running: live, on a preview, or on a laptop.
// Imported, so the bundler ships package.json with every function.
export const PLATFORM_VERSION = typeof pkg?.version === 'string' ? pkg.version : '0.0.0';

// What is running here: the version, the commit Vercel built (local when none), and where.
export function versionInfo(env = process.env, version = PLATFORM_VERSION) {
  const sha = String(env.VERCEL_GIT_COMMIT_SHA || '').trim();
  return {
    platform: 'Legacy AI website',
    version,
    commit: /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : 'local',
    environment: ['production', 'preview', 'development'].includes(env.VERCEL_ENV) ? env.VERCEL_ENV : 'local',
  };
}

// One line a person can read: "Legacy AI website 2.0.0 (abc1234, production)".
export const versionLabel = (env = process.env, version = PLATFORM_VERSION) => {
  const info = versionInfo(env, version);
  return `${info.platform} ${info.version} (${info.commit}, ${info.environment})`;
};
