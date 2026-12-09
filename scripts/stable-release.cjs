const { appendFileSync } = require("node:fs");

// semantic-release calls verifyRelease in both the dry run and the real release.
exports.verifyRelease = (_config, { env, nextRelease }) => {
  const version = nextRelease.version;
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Expected a stable version, got ${version}`);
  }
  if (env.RECHROME_RELEASE_PLAN === "true") {
    appendFileSync(env.GITHUB_OUTPUT, `version=${version}\n`);
  } else if (env.PLANNED_VERSION !== version) {
    throw new Error(`Built ${env.PLANNED_VERSION || "no version"}, but semantic-release selected ${version}`);
  }
};
